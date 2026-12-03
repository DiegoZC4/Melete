const {test}=require('node:test');
const assert=require('node:assert/strict');
const reference=require('../template/reference_audio.js');

test('reference alignment is invariant to metadata key order and corrected pitches, not changed timing',()=>{
  const sequence={division:960,endTick:3840,tempos:[[0,80]],measures:[[0,3840,4,4]],notes:[[0,0,960,60]]};
  const source={data:'YWJj',timing:{tempos:sequence.tempos,measures:sequence.measures,endTick:3840,division:960}};
  assert.equal(reference.valid(source,sequence),true);
  assert.equal(reference.valid(source,{...sequence,notes:[[0,0,960,61]]}),true);
  for(const edit of [{division:480},{endTick:7680},{tempos:[[0,84]]},{measures:[[0,2880,3,4]]}]) {
    assert.equal(reference.valid(source,{...sequence,...edit}),false);
  }
  assert.equal(reference.valid({},sequence),false);
});

test('rehearsal catalogs stay on their configured deployment and reject wrong clocks and origins',async t=>{
  const sequence={division:4,endTick:8,tempos:[[0,60]],measures:[[0,8,2,4]]};
  const config={url:'rehearsal/catalog.json',origins:['http://localhost:8809']},base='http://localhost:8809/player';
  let calls=0;
  const item={key:'practice',label:'Choir',file:'sample.mp3',audioSha256:'a'.repeat(64),seconds:2,
    audioOffset:1,audioSeconds:3,performanceMap:{id:'b'.repeat(64),points:[[0,0],[8,2]]}};
  let entry=item, timing=reference.timing(sequence);
  t.mock.method(globalThis,'fetch',async()=>{calls++;return Response.json({version:1,timing,sources:[entry]});});
  for(const page of ['https://example.com/player','file:///Music/player.html'])assert.deepEqual(await reference.readCatalog(config,sequence,page),[]);
  assert.equal(calls,0);
  const [s]=await reference.readCatalog(config,sequence,base);assert.equal(s.data.rehearsalUrl,'http://localhost:8809/rehearsal/sample.mp3');
  for(const bad of [{file:'https://example.com/track.mp3'},{audioOffset:2},{audioSha256:'oops'},{performanceMap:null}]){
    entry={...item,...bad};await assert.rejects(reference.readCatalog(config,sequence,base));
  }
  entry=item;timing={...timing,endTick:9};await assert.rejects(reference.readCatalog(config,sequence,base));
});

test('comparisons use the backing actually captured by each source, not the active mixer',()=>{
  const station=require('../template/station.js'),args={song:'s',part:'B2',bars:'1-3',score:null,dates:{},
    state:{descriptor:{reference:{rate:1}},processed:[],segments:[{takeId:'a'},{takeId:'b'}]}};
  const sources=new Map([['a',{backing:{label:'MIDI'}}],['b',{backing:{label:'Choir rehearsal Nov 8',guide:false,balance:-40}}]]);
  assert.equal(station.summary({...args,sources}).practice_backing,'MIDI | Choir rehearsal Nov 8 / 40% L');
  assert.equal(station.summary({...args,sources:new Map()}).practice_backing,'','unlabeled old takes are not guessed');
});

test('legacy backing modes restore the source and its clock, never override the MIDI Hear row',()=>{
  const sequence={division:4,endTick:8,tempos:[[0,60]],measures:[[0,8,2,4]]};
  const original={data:'YWJj',timing:reference.timing(sequence)},key='sunday';
  const rehearsal={...original,key,kind:'rehearsal',date:'2026-11-29',label:'Sunday',seconds:2,
    performanceMap:{id:'a'.repeat(64),points:[[0,0],[8,2]]}};
  let midi=true;
  const p=reference.create(original,sequence,{engine:()=>null,changed:()=>{},hasMidi:()=>midi},[rehearsal]);
  p.restore({source:key,enabled:true,solo:true});
  assert.equal(p.choice,key);assert.equal(p.backing.guide,true);
  midi=false;assert.equal(p.backing.guide,false);
  p.restore({source:key,enabled:true,clockOnly:true});assert.equal(p.choice,'clock:'+key);
  const saved=p.state;assert.equal(saved.enabled,false);p.restore(saved);assert.equal(p.choice,'clock:'+key);
  assert.ok(p.choose('guide:'+key));assert.equal(p.choice,key);assert.equal(p.backing.guide,false);
  assert.ok(p.choose('midi'));assert.equal(p.choice,'midi');assert.equal(p.state.source,undefined);
  assert.equal(p.choose('clock:original'),false);assert.equal(p.choose('missing'),false);
});

test('a five-minute score with a slower ensemble performance can be recorded from its downbeat',()=>{
  const {TakeBuffer,MAX_LOOP_SECONDS,scoreableCheckpoint}=require('../template/loop_recorder.js');
  const b=new TakeBuffer(100,303.7),t=b.begin(0);
  b.append(0,new Float32Array(30370).fill(.1));b.finish(30370,true);
  assert.equal(b.info(t).length,30370);assert.ok(b.info(t).complete);
  assert.throws(()=>new TakeBuffer(100,MAX_LOOP_SECONDS+1));
  assert.ok(scoreableCheckpoint({frames:5,updatedAt:0},300000),'crash recovery still uses its old timeout');
  const pitch=require('../template/take_pitch.js'),sampleRate=8000,frames=30370*80;
  const ref=pitch.reference({spans:[{start:0,end:303.7,pitches:[60]}],secondsAtTick:t=>t,
    start:0,end:303.7,rate:1,part:0,line:null,fingerprint:'long rehearsal'});
  const take={frames,sampleRate,pitchReference:ref};
  const f=Array.from({length:30370},(_,i)=>({start:i*80/sampleRate,end:(i+1)*80/sampleRate,cents:6000}));
  for(const pack of [pitch.packContour,pitch.packLiveContour]){
    const reopened=pitch.readContour({...take,pitchContour:pack(f,take)});
    assert.equal(reopened.at(-1).end,303.7);
    assert.equal(pitch.scoreFrames(reopened,ref,303.7).meanAbsCents,0);
  }
});
