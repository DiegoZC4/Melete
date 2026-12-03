const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {wavBytes}=require('../template/loop_recorder.js');
const {timing}=require('../template/reference_audio.js');
const {expandSettingsFixture}=require('./browser-settings-sections.cjs');

async function checkRehearsalBacking(browser,tmp) {
  const dir=path.join(tmp,'player'),s=JSON.parse(await fs.readFile(path.join(dir,'assets/playback.json')));
  const origin='http://localhost:8809',base=origin+'/choir/player/',rate=8000,duration=6,offset=.5;
  const wav=Buffer.from(wavBytes(new Int16Array((duration+offset)*rate*2).fill(4000),rate));
  wav.writeUInt16LE(2,22);wav.writeUInt32LE(rate*4,28);wav.writeUInt16LE(4,32);
  const sha=createHash('sha256').update(wav).digest('hex'),points=[[0,0],[s.endTick/2,2],[s.endTick,duration]];
  const shared={seconds:duration,audioSeconds:duration+offset,performanceMap:{id:'b'.repeat(64),points}};
  const entry={...shared,key:'choir-nov',date:'2026-11-29',formation:'Concert order',formationLabel:'Ordered',label:'Choir rehearsal Nov 29 (Concert order)',file:'mix.wav',audioSha256:sha,audioOffset:offset};
  const alternate={...entry,key:'choir-mixed',formation:'Jumbled',formationLabel:'Mixed',label:'Choir rehearsal Nov 29 (Jumbled)',performanceMap:{id:'c'.repeat(64),points:[[0,0],[s.endTick/2,3],[s.endTick,duration]]}};
  const catalog={version:1,timing:timing(s),sources:[alternate,entry]};
  const html=(await fs.readFile(path.join(dir,'dist/index.html'),'utf8'))
    .replace(/(<script id="trainer-config" type="application\/json">)([^<]*)(<\/script>)/,
      (_,open,val,close)=>open+JSON.stringify({...JSON.parse(val),
        referenceAudio:{...shared,name:'Example Choir',timing:timing(s),data:wav.toString('base64'),mime:'audio/wav',
          performanceMap:{id:'a'.repeat(64),points:[[0,0],[s.endTick,duration]]}},
        rehearsalBackingCatalog:{url:'rehearsal/catalog.json'}})+close)
    .replace('engine = new GuideEngine(sequence);','engine = new GuideEngine(sequence);window.q={e:engine,p:referencePlayer,'+
      'ref:()=>takePitchReference({start:0,end:sequence.endTick,rate:1},0,null),mix:()=>currentPreferenceState().audible};');
  const ctx=await browser.newContext();let release,seen=0;
  const gate=new Promise(resolve=>{release=resolve;});
  try{
    await expandSettingsFixture(ctx);
    await ctx.route(origin+'/**',async route=>{
      const url=new URL(route.request().url());
      if(url.href===base+'rehearsal/mix.wav'){seen++;await gate;return route.fulfill({body:wav,contentType:'audio/wav'});}
      if(url.href===base+'rehearsal/catalog.json')return route.fulfill({json:catalog});
      return route.fulfill({body:html,contentType:'text/html'});
    });
    const page=await ctx.newPage();await page.goto(base);
    await page.waitForSelector('#playPause:not(:disabled)');
    if(await page.locator('#partChooser').isVisible())await page.locator('#partChooserDismiss').click();
    const select=page.getByLabel('Practice backing',{exact:true});
    const hear=page.locator('.reference-hear'),midi=page.locator('[data-audio-index]');
    assert.deepEqual(await select.locator('option').allTextContents(),['Example Choir','11-29 Mixed','11-29 Ordered']);
    assert.equal(await select.locator('optgroup').count(),0);
    assert.equal(await select.inputValue(),'original');assert.equal(seen,0,'no speculative choir audio download');
    const initial=await page.evaluate(()=>({mix:q.mix(),pitches:q.ref().notes.map(n=>n[2])}));
    await select.selectOption('choir-mixed');
    assert.equal(await page.evaluate(()=>q.p.backing.label),'MIDI at rehearsal tempo (2026-11-29 / Jumbled)');
    assert.equal(await hear.getAttribute('aria-pressed'),'false','picking a source must not unmute it');
    await select.selectOption('choir-nov');
    assert.equal(await page.evaluate(()=>q.p.backing.label),'MIDI at rehearsal tempo (2026-11-29 / Concert order)');
    assert.deepEqual(await page.evaluate(()=>[q.e.performanceId,q.e.referenceLayers.size,q.ref().notes.map(n=>n[2])]),['b'.repeat(64),0,initial.pitches]);
    assert.equal(seen,0,'tempo-matched MIDI does not load choir audio');
    const matchedNotes=await page.evaluate(()=>q.ref().notes);
    const loading=page.waitForRequest(base+'rehearsal/mix.wav');
    await hear.click();await loading;
    await select.selectOption('original');
    await page.waitForFunction(()=>q.e.performanceId==='a'.repeat(64));
    release();await page.waitForFunction(()=>!q.p.preparing);
    assert.equal(await page.evaluate(()=>q.e.referenceLayers.get('reference:original').backingKey),'original');
    await select.selectOption('choir-nov');await page.waitForFunction(()=>q.e.performanceId==='b'.repeat(64));
    const choir=await page.evaluate(()=>{
      const e=q.e,l=e.referenceLayers.get('reference:original'),ref=q.ref();e.seek(2);
      return {channels:l.buffer.numberOfChannels,offset:e.takeReviewWindow(0,l)?.from,start:l.start,
        mid:e.secondsAtTick(ref.end/2),clock:ref.scoreClock,pitches:ref.notes.map(n=>n[2]),
        mix:q.mix(),heard:e.trackStrips.map(strip=>strip.audible),backing:q.p.backing};
    });
    assert.equal(choir.channels,2);assert.equal(choir.start,-offset);assert.equal(choir.mid,2);
    assert.ok(Math.abs(choir.offset-2-offset)<.01,'the offset is applied exactly once when seeking');
    assert.equal(choir.clock,'b'.repeat(64));assert.deepEqual(choir.pitches,initial.pitches);
    assert.deepEqual(await page.evaluate(()=>q.ref().notes),matchedNotes,'both onset times and pitches are identical for matched MIDI and choir');
    await hear.click();assert.equal(await select.inputValue(),'choir-nov');
    assert.deepEqual(await page.evaluate(()=>[q.e.referenceLayers.size,q.e.performanceId]),[0,'b'.repeat(64)]);
    await hear.click();await page.waitForFunction(()=>q.e.referenceLayers.size===1);
    assert.deepEqual(choir.mix,initial.mix);assert.deepEqual(choir.heard,initial.mix);
    assert.equal(choir.backing.guide,true);
    const renders=await page.evaluate(async()=>{
      const result=[];
      for(const pan of [-1,0,1]) {
        const c=new OfflineAudioContext(2,256,8000),buf=c.createBuffer(2,256,8000);
        buf.getChannelData(0).fill(.25);buf.getChannelData(1).fill(-.5);
        const src=c.createBufferSource();src.buffer=buf;MeleteTakeMix.stereoBalance(c,src,c.destination,pan);
        src.start();const out=await c.startRendering();result.push([0,1].map(i=>out.getChannelData(i)[128]+0));
      }return result;
    });
    assert.deepEqual(renders,[[.25,0],[.25,-.5],[0,-.5]],'true channel balance does not crossfeed');
    for(const button of await midi.all())if(await button.getAttribute('aria-pressed')==='true')await button.click();
    assert.deepEqual(await page.evaluate(()=>[q.p.backing.guide,q.e.referenceLayers.size,q.e.trackStrips.some(strip=>strip.audible)]),[false,1,false]);
    await select.selectOption('choir-mixed');await page.waitForFunction(()=>q.e.performanceId==='c'.repeat(64));
    assert.equal(await hear.getAttribute('aria-pressed'),'true');
    assert.ok(await page.evaluate(()=>q.e.trackStrips.every(strip=>!strip.audible)),'changing recording cannot enable muted MIDI');
    await midi.first().click();
    const partial=await page.evaluate(()=>q.mix());assert.equal(partial.filter(Boolean).length,1);
    await select.selectOption('choir-nov');await page.waitForFunction(()=>q.e.performanceId==='b'.repeat(64));
    assert.equal(await page.evaluate(()=>q.p.backing.guide),true);
    assert.deepEqual(await page.evaluate(()=>q.e.trackStrips.map(strip=>strip.audible)),partial);
    await page.locator('.reference-pan').press('ArrowRight');const b=await page.evaluate(()=>q.p.backing.balance);assert.ok(b>0);
    await page.reload();await page.waitForFunction(()=>window.q?.e.performanceId==='b'.repeat(64));
    assert.equal(await select.inputValue(),'choir-nov');assert.equal(await page.evaluate(()=>q.p.backing.balance),b);
    assert.deepEqual(await page.evaluate(()=>q.mix()),partial);
    await hear.click();await page.reload();await page.waitForFunction(()=>window.q?.e.performanceId==='b'.repeat(64));
    assert.equal(await select.inputValue(),'choir-nov');assert.equal(await hear.getAttribute('aria-pressed'),'false');
    await select.selectOption('original');await page.waitForFunction(()=>!q.e.performanceId&&!q.e.referenceLayers.size);
    assert.deepEqual(await page.evaluate(()=>q.mix()),partial);
    return {gradeTargetsUnchanged:true,threeClocks:true,stereoEndpoints:renders,restoredMix:true};
  }finally{release();await ctx.close();}
}
module.exports={checkRehearsalBacking};
