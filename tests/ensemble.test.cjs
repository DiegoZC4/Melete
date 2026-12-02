const test=require('node:test'), assert=require('node:assert/strict'), vm=require('node:vm');
const E=require('../template/ensemble.js');
test('ensemble is opt-in, integer only, and accepts a twelve-input recorder',()=>{
  for(const value of ['','?tracks=0','?tracks=1','?tracks=2.5','?tracks=8foo','?tracks=13','?tracks=-8']) assert.equal(E.requested(value),0);
  for(const n of [2,8,12]) assert.equal(E.requested('?song=the-seed&tracks='+n),n);
});
test('separate lanes may share a part, not a physical input',()=>{
  const rows=[{input:2,singer:'One',part:'B2'},{input:9,singer:'Two',part:'B2'}];
  assert.equal(E.validate(rows),9);
  assert.deepEqual(E.constraints('interface',9),{audio:{deviceId:{exact:'interface'},channelCount:{min:9,ideal:9},
    echoCancellation:false,noiseSuppression:false,autoGainControl:false},video:false});
  assert.throws(()=>E.validate([rows[0],rows[0]]),/twice/);
  assert.throws(()=>E.validate([rows[0],{...rows[1],singer:' '}]),/Name/);
});
function processor(mapping){
  let Type;const messages=[];
  vm.runInNewContext(E.workletSource,{sampleRate:48000,AudioWorkletProcessor:class{constructor(){this.port={postMessage:m=>messages.push(m)};}},
    registerProcessor:(name,type)=>{Type=type;}});
  return {node:new Type({processorOptions:{mapping}}),messages};
}
test('wire order survives decimation; a narrow or lost input is never padded',()=>{
  const {node,messages}=processor([8,1]);
  const channels=Array.from({length:8},(_,i)=>new Float32Array(128).fill(i+1));
  for(let i=0;i<9;i++)node.process([channels]);
  assert.equal(messages[0].width,8);assert.equal(messages[0].rate,12000);
  assert.deepEqual(Array.from(messages[1].arrays,v=>v[0]),[8,1]);
  node.process([channels.slice(0,2)]);
  assert.deepEqual(Array.from(messages[2].arrays,v=>v.length),[32,32]);
  assert.equal(messages[3].badWidth,2);assert.ok(messages[4].done);
  const initial=processor([1,8]);for(let i=0;i<94;i++)initial.node.process([channels.slice(0,1)]);
  assert.equal(initial.messages[0].badWidth,1);
});
test('a dropped packet leaves a timestamped gap in every raw lane and detection resumes',async()=>{
  const messages=[];let finish;
  const done=new Promise(resolve=>finish=resolve);
  const self={postMessage:m=>{messages.push(m);if(m.done)finish();}};
  const source=E.workerSource("const Pitchy={};","const MeleteVocalPitch={createDetector:()=>({})};",function(){return [220,1];});
  vm.runInNewContext(source,{self,performance});
  const readable=new ReadableStream({start(c){
    for(const t of [0,80000,400000,480000,0,80000])c.enqueue({timestamp:t,numberOfFrames:960,sampleRate:12000,numberOfChannels:2,
      copyTo:a=>a.fill(.1),close(){}});
    c.close();
  }});
  self.onmessage({data:{readable,mapping:[2,1]}});await done;
  const gap=messages.find(m=>m.gap);assert.deepEqual(Array.from(gap.gap),[160,400]);
  assert.deepEqual(Array.from(gap.points),[null,null]);
  assert.ok(messages.some(m=>m.t>=400&&m.points?.every(Number.isFinite)));
  const reset=messages.find(m=>m.resetMs!=null);
  assert.equal(reset.t,560);assert.equal(reset.resetMs,-560);
  assert.ok(messages.some(m=>m.t>reset.t&&m.points?.every(Number.isFinite)));
  const frames=messages.filter(m=>'t' in m);
  assert.ok(frames.every((m,i)=>!i||m.t>=frames[i-1].t));
});
