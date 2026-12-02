const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const target='[data-e=record]';
async function view(page){
  await page.waitForFunction(()=>!document.getElementById('loading') || document.getElementById('loading').hidden);
  await page.waitForFunction(()=>document.querySelector('#ensemblePanel:not([hidden])') ||
    [...document.querySelectorAll('iframe:not([inert])')].some(f=>f.contentDocument?.querySelector('#ensemblePanel:not([hidden])')));
  const frame=page.frames().find(f=>!f.parentFrame() && page.frames().length===1) ||
    (await Promise.all(page.frames().filter(f=>f.parentFrame()).map(async f=>
      await f.evaluate(()=>!window.frameElement.inert && !!document.getElementById('ensemblePanel')) ? f : null))).find(Boolean);
  await frame.waitForFunction(()=>!document.querySelector('[data-e=record]').disabled);
  return frame;
}
async function checkPage(page,address){
  await page.goto(address);let f=await view(page);
  const panel=f.locator('#ensemblePanel'),button=panel.locator(target), status=panel.locator('[role=status]');
  assert.equal(await panel.locator('tbody tr').count(),8);
  assert.equal(await f.locator('#pitchCapture').isVisible(),false);
  await panel.locator('[data-e=source]').selectOption('demo');
  await panel.locator('input[aria-label="Singer on lane 1"]').fill('First test singer');
  await panel.locator('tbody tr:nth-child(1) select').first().selectOption('2');
  await button.click();await status.filter({hasText:'assigned twice'}).waitFor();
  await panel.locator('tbody tr:nth-child(2) select').first().selectOption('1');
  await button.click();
  await f.waitForFunction(()=>document.querySelector('#ensemblePanel').dataset.state==='recording'
    || document.querySelector('[data-e=status]').textContent.match(/failed|stopped|unavailable|could not|not defined/i),null,{timeout:10000});
  assert.equal(await panel.getAttribute('data-state'),'recording',await status.textContent());
  await f.waitForFunction(()=>[...document.querySelectorAll('#ensemblePanel tbody tr')].every(r=>r.lastChild.textContent!=='·'));
  assert.equal(await panel.locator('tbody tr').first().locator('td').last().textContent(),'C5');
  const pixels=await panel.locator('canvas').evaluate(c=>{
    const p=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let colored=0;
    for(let i=0;i<p.length;i+=4)if(p[i+3]&&Math.max(p[i],p[i+1],p[i+2])-Math.min(p[i],p[i+1],p[i+2])>40)colored++;
    return colored;
  });assert.ok(pixels>0,'no plotted contour pixels');
  await f.waitForFunction(()=>document.querySelector('[data-e=time]').textContent==='0:03',null,{timeout:9000});
  await button.click();await status.filter({hasText:'saved on this device'}).waitFor();
  const savedId=await panel.locator('[data-e=library]').inputValue();assert.ok(savedId);
  await page.reload();f=await view(page);
  await f.locator('[data-e=library]').selectOption(savedId);
  const download=page.waitForEvent('download');
  await f.locator('[data-e=export]').click();
  const result=JSON.parse(await fs.readFile(await (await download).path(),'utf8'));
  assert.equal(result.mapping[0].input,2);assert.equal(result.mapping[0].singer,'First test singer');
  assert.deepEqual(result.mapping.map(m=>m.input),[2,1,3,4,5,6,7,8]);
  assert.ok(result.complete);assert.equal(result.channelsDelivered,8);
  assert.equal(result.frameCount,result.frames.length);
  const voiced=result.frames.filter(r=>r[0]>250 && r[0]<700);
  assert.ok(voiced.length>=10);
  const expected=[72,76,69,65,62,57,52,48];
  for(const r of voiced)expected.forEach((n,i)=>assert.ok(r[i+1]!=null && Math.abs(r[i+1]-100*n)<12,JSON.stringify(r)));
  const quiet=result.frames.filter(r=>r[0]>1200&&r[0]<1650);
  assert.ok(quiet.length>=10);
  for(const r of quiet){assert.equal(r[1],null);assert.ok(r.slice(2).every(Number.isFinite));}
  assert.ok(result.frames.every((r,i,all)=>r.length===9&&(!i||r[0]>=all[i-1][0])));
  return {id:savedId,frames:result.frameCount,parts:result.mapping.map(m=>m.part),durationMs:result.durationMs};
}
async function checkEnsembleInput(newContext,origin){
  const context=await newContext(false);
  try{
    const p=await context.newPage();
    const good=await checkPage(p,origin+'?tracks=8');
    const f=await view(p);
    // Return a real mono MediaStream while deliberately omitting channel-count metadata.
    // Only the AudioWorklet's observed width can protect this path.
    await f.evaluate(()=>{
      const media=MeleteMicrophoneCheck.mediaDevicesFor(window);
      Object.defineProperty(media,'getUserMedia',{configurable:true,value:async function(c){
        window.__ensembleConstraints=c;
        const ac=new AudioContext(),dest=new MediaStreamAudioDestinationNode(ac,{channelCount:1,channelCountMode:'explicit'});
        const sig=ac.createOscillator();sig.connect(dest);sig.start();await ac.resume();window.__ensembleMockAC=ac;
        const track=dest.stream.getAudioTracks()[0];track.getSettings=()=>({});
        return dest.stream;
      }});
    });
    await f.locator('[data-e=source]').selectOption('');
    await f.locator(target).click();
    await f.waitForFunction(()=>document.querySelector('#ensemblePanel').dataset.state==='idle'
      && /delivered [12] USB audio channels?/.test(document.querySelector('[data-e=status]').textContent),null,{timeout:12000});
    assert.equal(await f.locator('[data-e=library] option').count(),2,'a rejected source created another session');
    assert.equal(await f.evaluate(()=>__ensembleConstraints.audio.channelCount.min),8);
    await f.evaluate(()=>__ensembleMockAC.close());
    // Eight oscillators enter a real discrete MediaStreamDestination. The
    // audio rendering clock keeps going independently of the runner's JS
    // timers. Blink's MediaStream *source* can downmix this track; its raw
    // AudioData still contains eight independent channel planes.
    await f.evaluate(()=>{
      const media=MeleteMicrophoneCheck.mediaDevicesFor(window);
      Object.defineProperty(media,'getUserMedia',{configurable:true,value:async()=>{
        const ac=new AudioContext(),dest=new MediaStreamAudioDestinationNode(ac,
          {channelCount:8,channelCountMode:'explicit',channelInterpretation:'discrete'}),merger=ac.createChannelMerger(8);
        merger.connect(dest);
        for(const [i,note] of [76,72,69,65,62,57,52,48].entries()){
          const osc=ac.createOscillator(),amp=ac.createGain();amp.gain.value=.14;
          osc.frequency.value=440*2**((note-69)/12);osc.connect(amp).connect(merger,0,i);osc.start();
        }
        window.__ensembleMockAC=ac;await ac.resume();return dest.stream;
      }});
    });
    await f.locator(target).click();
    await f.waitForFunction(()=>document.querySelector('#ensemblePanel').dataset.state==='idle' ||
      [...document.querySelectorAll('#ensemblePanel tbody tr')].map(r=>r.lastChild.textContent).join(',')==='C5,E5,A4,F4,D4,A3,E3,C3');
    assert.equal(await f.locator('#ensemblePanel').getAttribute('data-state'),'recording',await f.locator('[data-e=status]').textContent());
    await f.locator(target).click();await f.locator('[data-e=status]').filter({hasText:'saved on this device'}).waitFor();
    const received=p.waitForEvent('download');await f.locator('[data-e=export]').click();
    const raw=JSON.parse(await fs.readFile(await (await received).path(),'utf8'));
    assert.equal(raw.capturePath,'track-planes');assert.equal(raw.demo,false);assert.equal(raw.channelsDelivered,8);
    assert.ok(raw.complete && raw.frames.some(row=>row.slice(1).every(Number.isFinite)));
    await f.evaluate(()=>__ensembleMockAC.close());
    await p.goto(origin);assert.ok(await p.locator('#ensemblePanel').isHidden());
    return {...good,rawMediaTrackChannels:raw.channelsDelivered,rawCapturePath:raw.capturePath,rejectedNarrowInput:true};
  }finally{await context.close();}
}
module.exports={checkPage,checkEnsembleInput,view};
