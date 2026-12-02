/* Multi-input pitch capture. No microphone audio is routed to the speakers or stored. */
((root, factory) => {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.MeleteEnsemble = api;
})(globalThis, function ensembleTools() {
  "use strict";
  const MAX_TRACKS = 12;
  function requested(search) {
    const value = new URLSearchParams(search).get("tracks");
    return /^(?:[2-9]|1[0-2])$/.test(value || "") ? Number(value) : 0;
  }
  function validate(rows) {
    if (!Array.isArray(rows) || rows.length < 2 || rows.length > MAX_TRACKS) throw Error("Choose 2 to 12 tracks.");
    const seen = new Set();
    for (const {input, singer, part} of rows) {
      if (!Number.isInteger(input) || input < 1 || input > 32) throw Error("Choose an input from 1 to 32.");
      if (seen.has(input)) throw Error("Each singer needs a separate input. Input " + input + " is assigned twice.");
      if (!singer?.trim() || !part?.trim()) throw Error("Name each singer and choose their part.");
      seen.add(input);
    }
    return Math.max(...seen);
  }
  function constraints(device, width) {
    return {audio:{...(device ? {deviceId:{exact:device}} : {}), channelCount:{min:width,ideal:width},
      echoCancellation:false, noiseSuppression:false, autoGainControl:false}, video:false};
  }
  function widthError(actual, needed) {
    return "This input delivered " + actual + " USB audio channel" + (actual === 1 ? "" : "s") +
      "; the mapping needs input " + needed + ". Choose the multitrack interface or enable its multitrack USB mode.";
  }
  function packetizer(count, rate, post) {
    const factor=Math.max(1,Math.floor(rate/12000));
    const sums=new Float64Array(count);
    let block=Array.from(sums,()=>new Float32Array(256)),sub=0,pos=0;
    function flush(){
      if(!pos)return;
      const arrays=block.map(a=>pos===a.length?a:a.slice(0,pos));
      post({arrays},arrays.map(a=>a.buffer));block=Array.from(sums,()=>new Float32Array(256));pos=0;
    }
    return {rate:rate/factor,flush,push(planes){
      for(let i=0;i<planes[0].length;i++){
        for(let n=0;n<count;n++)sums[n]+=planes[n][i];
        if(++sub!==factor)continue;
        for(let n=0;n<count;n++){block[n][pos]=sums[n]/factor;sums[n]=0;}
        sub=0;if(++pos===256)flush();
      }
    }};
  }
  function workletCode(packetizer) {
    class Capture extends AudioWorkletProcessor {
      constructor(options) {
        super();
        const {mapping} = options.processorOptions;
        this.indices = mapping.map(n => n - 1);
        this.required = Math.max(...mapping);
        this.packets=packetizer(mapping.length,sampleRate,(...args)=>this.port.postMessage(...args));
        this.narrowFrames=0;
        this.port.onmessage = ({data}) => { if (data === "stop") this.finish(); };
      }
      finish() {
        if (this.ended) return;
        this.ended = true; this.packets.flush(); this.port.postMessage({done:true});
      }
      process(inputs) {
        if (this.ended) return false;
        const channels = inputs[0];
        if (!channels.length && !this.started) return true;
        if (channels.length < this.required) {
          // Some drivers negotiate their channel layout over the first few quanta.
          this.narrowFrames+=channels[0]?.length || 128;
          if(!this.started && this.narrowFrames<sampleRate*.25)return true;
          this.packets.flush(); this.port.postMessage({badWidth:channels.length}); this.finish(); return false;
        }
        if (!this.started) {
          this.started = true;
          this.port.postMessage({width:channels.length, rate:this.packets.rate, inputRate:sampleRate});
        }
        this.packets.push(this.indices.map(n=>channels[n]));
        return true;
      }
    }
    registerProcessor("melete-ensemble-input", Capture);
  }
  function analyser(pitchy, vocal, live) {
    const size = 1024;
    let lanes, seen = 0, contiguous = 0, floor = 0, rate, nextSequence = 0;
    return data => {
      if(data.gapSeconds!=null){
        const start=Math.round(seen*1000/rate);seen+=Math.round(data.gapSeconds*rate);
        floor=Math.round(seen*1000/rate);contiguous=0;lanes=null;
        self.postMessage({seq:nextSequence++,t:start,endMs:floor,...(data.resetMs!=null?{resetMs:data.resetMs}:{gap:[start,floor]}),
          points:Array(data.count).fill(null),levels:Array(data.count).fill(-100),duplicates:[]});
        return;
      }
      if (!data.arrays) { if (data.rate) rate = data.rate; self.postMessage(data); return; }
      const block = data.arrays, count = block[0].length;
      if (!lanes) lanes = block.map(() => ({window:new Float32Array(size), previous:null,
        detector:vocal.createDetector(pitchy.PitchDetector,size)}));
      seen += count;contiguous += count;
      const points=[], levels=[];
      for (let i=0; i<lanes.length; i++) {
        const lane = lanes[i], samples = block[i], win = lane.window;
        win.copyWithin(0,count); win.set(samples,size-count);
        let energy=0;
        for (const x of samples) energy += x*x;
        const db = Math.round(10 * Math.log10(Math.max(1e-10,energy/count)));
        let cents=null;
        if (contiguous >= size && db >= -62) {
          const [hz, clarity] = live.candidate(lane.detector,win,rate,lane.previous,55,1200);
          if (hz >= 55 && hz <= 1200 && clarity >= .85) cents = Math.round(100*(69+12*Math.log2(hz/440)));
        }
        lane.previous=cents; points.push(cents); levels.push(db);
      }
      const duplicates=[];
      for(let a=0; a<block.length; a++) for(let b=a+1; b<block.length; b++)
        if(levels[a]>-58 && levels[b]>-58 && block[a].every((x,k)=>x===block[b][k])) duplicates.push([a,b]);
      self.postMessage({seq:nextSequence++, t:Math.max(floor,Math.round((seen-size/2)*1000/rate)),
        endMs:Math.round(seen*1000/rate), points, levels, duplicates});
    };
  }
  function rawTrack(readable,mapping,post,packetizer) {
    const reader=readable.getReader(), required=Math.max(...mapping);
    let stopping=false, packets, inputRate, narrow=0, expectedTime=null,lastArrival=0;
    void (async()=>{
      try{
        while(!stopping){
          const {done,value:frame}=await reader.read();if(done)break;
          try{
            if(frame.numberOfChannels<required){
              narrow+=frame.numberOfFrames/frame.sampleRate;
              if(!packets && narrow<.25)continue;
              post({badWidth:frame.numberOfChannels});break;
            }
            if(!packets){
              inputRate=frame.sampleRate;packets=packetizer(mapping.length,inputRate,d=>post(d));
              post({width:frame.numberOfChannels,rate:packets.rate,inputRate});
            }
            if(frame.sampleRate!==inputRate)throw Error("Interface sample rate changed. Available contours were kept.");
            const arrival=performance.now();
            if(expectedTime!=null){
              const delta=frame.timestamp-expectedTime;
              // Some Chromium sources rebase timestamps after their first
              // packets. PCM delivery stays ordered. Never rewind the take
              // or synthesize hours of silence from a changed clock origin.
              const reset=delta < -100000 || delta>Math.max(1000000,(arrival-lastArrival+250)*1000);
              if(reset || delta>30000){
                packets.flush();post({count:mapping.length,gapSeconds:reset?0:delta/1000000,
                  ...(reset?{resetMs:Math.round(delta/1000)}:{})});
              }
            }
            lastArrival=arrival;
            expectedTime=frame.timestamp+frame.numberOfFrames*1000000/inputRate;
            const planes=mapping.map(channel=>{
              const a=new Float32Array(frame.numberOfFrames);frame.copyTo(a,{planeIndex:channel-1,format:"f32-planar"});return a;
            });
            packets.push(planes);
          }finally{frame.close();}
        }
        if(!stopping && packets)post({inputEnded:true});
      }catch(e){post({error:e.message || String(e)});}
      finally{packets?.flush();await reader.cancel().catch(()=>{});reader.releaseLock();post({done:true});}
    })();
    return ()=>{stopping=true;void reader.cancel().catch(()=>{});};
  }
  function workerSource(pitchy, vocalSource, candidate) {
    return "self.window=self;\n"+pitchy+"\n"+vocalSource+"\nlet closeInput;self.onmessage=({data:d})=>{"+
      "if(d==='stop'){closeInput?.();return;}const accept=("+analyser.toString()+
      ")(Pitchy,MeleteVocalPitch,{candidate:"+candidate.toString()+"});"+
      "if(d.readable){closeInput=("+rawTrack.toString()+")(d.readable,d.mapping,accept,"+packetizer.toString()+");return;}"+
      "d.port.onmessage=e=>accept(e.data);d.port.start();closeInput=()=>d.port.postMessage('stop');};";
  }
  function openStore(idb) {
    return new Promise((resolve,reject)=>{
      const req=idb.open("melete-ensemble-v1",1);
      req.onupgradeneeded=()=>{
        req.result.createObjectStore("sessions",{keyPath:"id"}).createIndex("song","song");
        req.result.createObjectStore("chunks",{keyPath:["id","index"]});
      };
      req.onsuccess=()=>resolve(req.result); req.onerror=()=>reject(req.error);
    });
  }
  function commit(db, session, chunk) {
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(chunk ? ["sessions","chunks"] : ["sessions"],"readwrite");
      tx.objectStore("sessions").put(session);
      if (chunk) tx.objectStore("chunks").add({id:session.id,...chunk});
      tx.oncomplete=resolve; tx.onabort=()=>reject(tx.error || Error("Local save interrupted."));
    });
  }
  function read(req) { return new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);}); }
  function list(db,song) { return read(db.transaction("sessions").objectStore("sessions").index("song").getAll(song)); }
  async function history(db,id) {
    const range=IDBKeyRange.bound([id,0],[id,Number.MAX_SAFE_INTEGER]);
    return (await read(db.transaction("chunks").objectStore("chunks").getAll(range))).flatMap(item=>item.frames);
  }
  return {requested, validate, constraints, widthError, openStore, commit, list, history,
    workletSource:"("+workletCode.toString()+")("+packetizer.toString()+");", workerSource};
});
