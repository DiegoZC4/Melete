/* Opt-in ensemble workspace for both standalone scores and collections. */
window.MeleteEnsembleView = (() => {
  "use strict";
  const E = window.MeleteEnsemble;
  const colors = ["#df6464","#d18038","#b09a24","#70a44c","#2baf91","#39a5bc",
    "#698ad9","#9c77c6","#d569a5","#a99262","#638c82","#a882a0"];
  const demoNotes = [76,72,69,65,62,57,52,48,79,59,44,40];
  const pitchName = n => ["C","C#","D","Eb","E","F","F#","G","Ab","A","Bb","B"][((n%12)+12)%12]+(Math.floor(n/12)-1);
  const clock = ms => Math.floor(ms/60000)+":"+String(Math.floor(ms/1000)%60).padStart(2,"0");
  const option=(label,value)=>new Option(label,String(value));
  function mount({count,song,parts,pitchy}) {
    const panel=document.getElementById("ensemblePanel");
    document.documentElement.classList.add("ensemble-mode");
    panel.hidden=false;
    panel.innerHTML='<header class="ens-toolbar"><h2>Ensemble</h2><select data-e="source" aria-label="Ensemble input"></select>'+
      '<button type="button" data-e="find" title="Grant input access and list audio interfaces">Find inputs</button>'+
      '<button type="button" data-e="record">Record</button><output data-e="time">0:00</output>'+
      '<select data-e="library" aria-label="Ensemble sessions"></select><button type="button" data-e="export" disabled>Export contours</button></header>'+
      '<div class="ens-space"><table><thead><tr><th>Input</th><th>Singer</th><th>Part</th><th>Level</th><th>Pitch</th></tr></thead><tbody></tbody></table>'+
      '<div class="ens-plot"><canvas aria-label="Simultaneous singer pitch contours"></canvas><input data-e="scroll" type="range" min="0" value="0" step="100" aria-label="Contour review time" hidden></div></div>'+
      '<p data-e="status" role="status"></p>';
    const $=key=>panel.querySelector('[data-e="'+key+'"]');
    const source=$("source"), record=$("record"), library=$("library"), status=$("status"), scroll=$("scroll");
    const canvas=panel.querySelector("canvas"), ctx=canvas.getContext("2d");
    const media=window.MeleteMicrophoneCheck.mediaDevicesFor(window);
    const rememberKey="melete:ensemble-map:"+JSON.stringify([song,count]);
    let pref={}; try{pref=JSON.parse(localStorage.getItem(rememberKey)) || {};}catch{}
    const named=parts.length ? [...parts].sort((a,b)=>MeleteTakePitch.compareParts(a.short,b.short)) : [{short:"Voice"}];
    const usual=named.filter(p=>!/solo/i.test(p.name+" "+p.short)), defaults=usual.length ? usual : named;
    const initial=Array.from({length:count},(_,i)=>({input:i+1,singer:"Singer "+(i+1),part:defaults[i%defaults.length].short}));
    let mapping=initial.map((m,i)=>({...m,...pref.mapping?.[i]}));
    if(mapping.some(r=>!named.some(p=>p.short===r.part)))mapping=initial;
    let device=pref.device || "", db, run=null, current=null, frames=[], revision=0, finding=false;
    let levels=[], lastPoints=[], visualDirty=false, sessions=[];
    const laneUI=[];
    const persistMap=()=>{try{if(device!=="demo")pref.device=device;
      localStorage.setItem(rememberKey,JSON.stringify({device:pref.device==="demo"?"":pref.device,mapping}));}catch{}};
    const mark=message=>{status.textContent=message;};
    function setupInputs(devices=[]) {
      source.replaceChildren(option("Default audio input",""));
      for(const d of devices.filter(d=>d.kind==="audioinput" && d.deviceId && d.deviceId!=="default"))
        source.add(option(d.label || "Audio input "+source.length,d.deviceId));
      if(device && device!=="demo" && !Array.from(source.options).some(o=>o.value===device)) source.add(option("Saved audio interface",device));
      source.add(option("Test signals (no mic)","demo")); source.value=device;
    }
    function rememberEdit() {
      if(run) return;
      const leavingReview=!!current;
      if(leavingReview){current=null;frames=[];levels=[];lastPoints=[];library.value="";revision++;}
      mapping=laneUI.map(row=>({input:Number(row.input.value),singer:row.singer.value.trim(),part:row.part.value}));
      persistMap();if(leavingReview){updateUI();schedule();}
    }
    const body=panel.querySelector("tbody");
    for(let i=0;i<count;i++){
      const tr=body.insertRow(), input=document.createElement("select"), singer=document.createElement("input"), part=document.createElement("select");
      input.setAttribute("aria-label","Microphone channel for lane "+(i+1));
      for(let n=1;n<=32;n++)input.add(option(n,n));
      singer.setAttribute("aria-label","Singer on lane "+(i+1));singer.maxLength=80;singer.setAttribute("list","takeSingerOptions");
      part.setAttribute("aria-label","Voice part on lane "+(i+1));named.forEach(p=>part.add(option(p.short,p.short)));
      for(const el of [input,singer,part]){tr.insertCell().append(el);el.addEventListener("change",rememberEdit);}
      const meter=document.createElement("meter");meter.min=-72;meter.max=0;meter.value=-72;meter.setAttribute("aria-label","Input level");
      tr.insertCell().append(meter);const note=tr.insertCell();
      tr.style.setProperty("--lane",colors[i]);laneUI.push({tr,input,singer,part,meter,note});
    }
    function displayMap(map) { laneUI.forEach((r,i)=>{r.input.value=map[i]?.input;r.singer.value=map[i]?.singer || "";r.part.value=map[i]?.part || "";}); }
    function updateUI() {
      const busy=!!run;
      panel.dataset.state=run?.state || "idle";
      // A name commits on blur, between pointerdown and click. Replacing
      // the button's text node at that point cancels a real click in WebKit.
      const label=busy ? (run.state==="stopping" ? "Saving" : "Stop") : "Record";
      if(record.textContent!==label)record.textContent=label;
      record.disabled=!db || finding || run?.state==="stopping";
      source.disabled=library.disabled=$("find").disabled=busy || finding;
      for (const r of laneUI)r.input.disabled=r.part.disabled=r.singer.disabled=busy;
      $("export").disabled=busy || !current || !frames.length;
      scroll.hidden=busy || (current?.durationMs || 0)<=12000;
      scroll.max=String(Math.max(0,(current?.durationMs || 0)-12000));
    }
    function schedule(){ if(!visualDirty){visualDirty=true;requestAnimationFrame(()=>{visualDirty=false;paint();});} }
    function paint(){
      const rect=canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const pixel=Math.min(devicePixelRatio || 1,2), w=rect.width,h=rect.height;
      if(canvas.width!==Math.round(w*pixel)||canvas.height!==Math.round(h*pixel)){
        canvas.width=Math.round(w*pixel);canvas.height=Math.round(h*pixel);
      }
      ctx.setTransform(pixel,0,0,pixel,0,0);ctx.clearRect(0,0,w,h);
      const duration=current?.durationMs || 0, start=run ? Math.max(0,duration-12000) : Number(scroll.value)||0;
      let a=0,b=frames.length;while(a<b){const m=(a+b)>>1;if(frames[m][0]<start)a=m+1;else b=m;}
      const begin=Math.max(0,a-1);let low=34,high=86;
      for(let j=begin;j<frames.length && frames[j][0]<=start+12000;j++)
        for(let n=1;n<frames[j].length;n++)if(frames[j][n]!=null){low=Math.min(low,Math.floor(frames[j][n]/100)-1);high=Math.max(high,Math.ceil(frames[j][n]/100)+1);}
      const css=getComputedStyle(panel), left=36,bottom=18, pw=Math.max(1,w-left-4),ph=h-bottom-6;
      const x=t=>left+(t-start)*pw/12000, y=m=>3+(high-m)*ph/(high-low);
      ctx.font="11px system-ui";ctx.textAlign="right";
      for(let n=Math.ceil(low/3)*3;n<=high;n+=3){
        ctx.strokeStyle=css.getPropertyValue("--line");ctx.beginPath();ctx.moveTo(left,y(n));ctx.lineTo(w,y(n));ctx.stroke();
        if(n%6===0){ctx.fillStyle=css.getPropertyValue("--muted");ctx.fillText(pitchName(n),left-5,y(n)+4);}
      }
      ctx.textAlign="left";for(let t=Math.ceil(start/2000)*2000;t<start+11900;t+=2000){
        ctx.fillText(clock(t),x(t)+2,h-2);
      }
      ctx.save();ctx.beginPath();ctx.rect(left,0,pw,h-bottom);ctx.clip();
      for(let n=0;n<count;n++){ctx.strokeStyle=colors[n];ctx.lineWidth=2;ctx.beginPath();let down=false;
        for(let j=begin;j<frames.length;j++){const f=frames[j];if(f[0]>start+12000)break;
          if(f[n+1]==null){down=false;continue;}const px=x(f[0]),py=y(f[n+1]/100);
          if(down)ctx.lineTo(px,py);else ctx.moveTo(px,py);down=true;
        }ctx.stroke();
      }ctx.restore();
      const latest=run ? lastPoints : null;
      laneUI.forEach((row,i)=>{row.meter.value=run ? levels[i]??-72 : -72;row.note.textContent=latest?.[i]!=null ? pitchName(Math.round(latest[i]/100)) : "·";});
      $("time").textContent=clock(duration);
    }
    function checkpoint(r, final=false) {
      if(r.persistError || !r.session || !r.buffer.length && !final) return;
      if(!r.session.frameCount)return;
      const chunk=r.buffer.length ? {index:r.index++,frames:r.buffer.splice(0)} : null;
      const meta={...r.session, complete:final && !r.interrupted};
      // Submit in order: IndexedDB serializes these writes, including the final header.
      const write=E.commit(db,meta,chunk).catch(error=>{
        r.persistError=error; r.reason="Local save failed. Export contours now; earlier checkpoints are still on this device.";
        if(run===r)void stop(r,true);
      });
      r.writes.push(write);
      void write.then(()=>{const i=r.writes.indexOf(write);if(i>=0)r.writes.splice(i,1);});
    }
    async function refreshLibrary(selected=""){
      const ticket=revision;
      const all=await E.list(db,song);if(ticket!==revision)return;
      sessions=all.filter(s=>s.mapping.length===count).sort((a,b)=>b.started-a.started);
      library.replaceChildren(option("New session",""));
      for(const s of sessions)library.add(option((s.demo?"Test · ":"")+new Date(s.started).toLocaleString()+" · "+clock(s.durationMs)+(s.complete?"":" · partial"),s.id));
      library.value=selected;
    }
    async function stop(r,interrupted=false){
      if(!r || r!==run || r.state==="stopping")return;
      r.interrupted=interrupted;r.state="stopping";updateUI();
      if(r.connected && r.worker){
        const done=new Promise(resolve=>r.onDone=resolve);
        r.worker.postMessage("stop"); // The port owner sends stop after all preceding analysis work.
        let timeout;const drained=await Promise.race([done.then(()=>true),new Promise(resolve=>{timeout=setTimeout(()=>resolve(false),1200);})]);clearTimeout(timeout);
        if(!drained){r.interrupted=true;r.reason ||= "Input stopped before the last audio block. Earlier contours were kept.";}
      }
      clearTimeout(r.timeout);clearTimeout(r.muteTimer);r.stream?.getTracks().forEach(t=>t.stop());
      for(const node of r.nodes)try{node.disconnect();}catch{}
      r.worker?.terminate();
      if (r.ctx && r.ctx.state!=="closed")await r.ctx.close().catch(()=>{});
      for(const url of r.urls)URL.revokeObjectURL(url);
      if(r.session)r.session.complete=!r.interrupted;
      checkpoint(r,true);await Promise.all(r.writes);
      run=null;
      if(!r.session?.frameCount){current=r.previous;frames=r.previousFrames;}
      scroll.value="0";revision++;updateUI();schedule();
      if(db)try{await refreshLibrary(current?.id);}catch{}
      mark(r.reason || (r.session?.frameCount ? "Contours saved on this device." : "No contours recorded."));
    }
    function fail(r,message){if(r!==run || r.state==="stopping")return;r.reason=message;mark(message);void stop(r,true);}
    async function start(){
      let needed;
      mapping=laneUI.map(r=>({input:Number(r.input.value),singer:r.singer.value.trim(),part:r.part.value}));
      try{needed=E.validate(mapping);}catch(e){mark(e.message);return;}
      persistMap();
      const r={state:"starting",previous:current,previousFrames:frames,buffer:[],writes:[],index:0,nodes:[],urls:[],sequence:0};
      run=r;revision++;updateUI();mark(device==="demo"?"Starting test signals…":"Opening multichannel input…");
      const active=()=>r===run && r.state!=="stopping";
      try{
        const Audio=window.AudioContext || window.webkitAudioContext;
        let src,readable,resume;
        const openContext=()=>{r.ctx=new Audio({latencyHint:"interactive"});resume=r.ctx.resume();resume.catch(()=>{});};
        if(device==="demo" || !window.MediaStreamTrackProcessor)openContext();
        if(device==="demo"){
          src=r.ctx.createChannelMerger(needed);r.nodes.push(src);
          for(let i=0;i<needed;i++){
            const osc=r.ctx.createOscillator(),gain=r.ctx.createGain(), t=r.ctx.currentTime;
            osc.frequency.value=440*Math.pow(2,(demoNotes[i%demoNotes.length]-69)/12);
            gain.gain.value=.12;
            if(i===1){gain.gain.setValueAtTime(0,t+1);gain.gain.setValueAtTime(.12,t+2);}
            osc.connect(gain).connect(src,0,i);osc.start();r.nodes.push(osc,gain);
          }
        }else{
          if(!media?.getUserMedia)throw Error("Microphone capture needs HTTPS or localhost and a browser with audio input access.");
          const stream=await media.getUserMedia(E.constraints(device,needed));
          if(!active()){stream.getTracks().forEach(t=>t.stop());return;}
          r.stream=stream;
          const track=stream.getAudioTracks()[0];if(!track)throw Error("The interface supplied no audio track.");
          const settings=track.getSettings();
          r.advertised=settings.channelCount ?? null;
          if(settings.echoCancellation===true || settings.noiseSuppression===true || settings.autoGainControl===true)
            throw Error("This input is applying voice processing. Turn audio enhancements off or choose the raw interface input.");
          track.addEventListener("ended",()=>fail(r,"Interface disconnected. Available contours were kept."));
          track.addEventListener("mute",()=>{
            clearTimeout(r.muteTimer);
            r.muteTimer=setTimeout(()=>{if(track.muted)fail(r,"Interface stopped sending audio. Available contours were kept.");},2000);
          });
          track.addEventListener("unmute",()=>clearTimeout(r.muteTimer));
          // Blink's Web Audio MediaStream source can deliver stereo even for a
          // wider underlying track. Inspect the actual AudioData planes first.
          if(window.MediaStreamTrackProcessor)try{
            readable=new MediaStreamTrackProcessor({track,maxBufferSize:32}).readable;
          }catch{} // Some implementations accept video tracks only.
          if(!readable){if(!r.ctx)openContext();src=r.ctx.createMediaStreamSource(stream);r.nodes.push(src);}
        }
        const objectURL=js=>{const u=URL.createObjectURL(new Blob([js],{type:"text/javascript"}));r.urls.push(u);return u;};
        const workerJS=E.workerSource(pitchy(),MeleteVocalPitch.source(),MeleteLivePitch.candidate);
        r.worker=new Worker(objectURL(workerJS));
        r.worker.onerror=e=>fail(r,"Pitch analysis stopped: "+e.message);
        let duplicateRun=0;
        r.worker.onmessage=({data:d})=>{
          if(r!==run)return;
          if(d.done){r.onDone?.();return;}
          if(d.error || d.inputEnded){fail(r,d.error || "Interface stopped sending frames. Available contours were kept.");return;}
          if("badWidth" in d){fail(r,E.widthError(d.badWidth,needed));return;}
          if(d.width){
            if(!active())return;
            clearTimeout(r.timeout);r.state="recording";
            r.session={id:crypto.randomUUID(),version:1,song,started:Date.now(),mapping:mapping.map(m=>({...m})),
              device:device==="demo"?"Test signals":r.stream.getAudioTracks()[0].label, demo:device==="demo",
              capturePath:r.path,channelsReported:r.advertised ?? null,channelsDelivered:d.width,inputRate:d.inputRate,analysisRate:d.rate,frameCount:0,durationMs:0,complete:false};
            current=r.session;frames=[];levels=[];lastPoints=[];scroll.value="0";library.value="";
            updateUI();schedule();mark((current.demo?"Test signals":"Recording")+" · "+d.width+" input channels");return;
          }
          if(!r.session || !Array.isArray(d.points))return;
          if(d.seq!==r.sequence++){fail(r,"Pitch analysis lost a block. Available contours were kept.");return;}
          const row=[d.t,...d.points];frames.push(row);r.buffer.push(row);r.session.frameCount++;r.session.durationMs=d.endMs;
          if(d.gap){(r.session.gaps ||= []).push(d.gap);mark("Input dropped audio. The gap was preserved on every contour.");}
          if(d.resetMs!=null)(r.session.clockResets ||= []).push({atMs:d.t,shiftMs:d.resetMs});
          levels=d.levels;lastPoints=d.points;
          duplicateRun=d.duplicates.length ? duplicateRun+1 : 0;
          if(duplicateRun===24){const [a,b]=d.duplicates[0];mark("Inputs "+mapping[a].input+" and "+mapping[b].input+" are identical. Check the recorder’s USB routing.");}
          if(r.buffer.length>=40)checkpoint(r);
          if(r.writes.length>8)fail(r,"Local storage could not keep up. Capture stopped to protect your contours.");
          schedule();
        };
        const inputs=mapping.map(m=>m.input);
        if(readable){
          r.path="track-planes";r.worker.postMessage({readable,mapping:inputs},[readable]);
        }else{
          await resume;if(!active())return;
          if(!r.ctx.audioWorklet)throw Error("This browser does not support multichannel AudioWorklet capture.");
          // A local-file collection has an opaque origin; blob:null modules
          // are rejected there. This import-free worklet is self-contained.
          await r.ctx.audioWorklet.addModule("data:text/javascript;charset=utf-8,"+encodeURIComponent(E.workletSource));if(!active())return;
          const node=new AudioWorkletNode(r.ctx,"melete-ensemble-input",{numberOfInputs:1,numberOfOutputs:1,
            outputChannelCount:[1],channelCountMode:"max",channelInterpretation:"discrete",processorOptions:{mapping:inputs}});
          r.nodes.push(node);node.onprocessorerror=()=>fail(r,"Audio capture stopped unexpectedly.");
          r.path="discrete-worklet";r.worker.postMessage({port:node.port},[node.port]);src.connect(node);node.connect(r.ctx.destination);
        }
        r.connected=true;
        r.timeout=setTimeout(()=>fail(r,"No multichannel samples arrived. Check the USB interface and its input mode."),4000);
      }catch(e){
        if(active())fail(r,e.name==="OverconstrainedError" ? "This input cannot supply "+needed+" separate channels. Select the multitrack USB interface." : e.message || String(e));
      }
    }
    setupInputs();displayMap(mapping);
    void media?.enumerateDevices().then(ds=>{if(!run&&!finding)setupInputs(ds);}).catch(()=>{});
    source.onchange=()=>{device=source.value;persistMap();};
    $("find").onclick=async()=>{
      finding=true;updateUI();let stream;
      try{
        stream=await media.getUserMedia({audio:true});
        setupInputs(await media.enumerateDevices());mark("Choose the recorder’s USB audio input.");
      }catch(e){mark("Could not list inputs: "+e.message);}
      finally{stream?.getTracks().forEach(t=>t.stop());finding=false;updateUI();}
    };
    record.onclick=()=>run ? void stop(run) : void start();
    library.onchange=async()=>{
      const ticket=++revision, s=sessions.find(s=>s.id===library.value);
      try{const loaded=s?await E.history(db,s.id):[];if(ticket!==revision||run)return;
        current=s || null;frames=loaded;displayMap(s?.mapping || mapping);scroll.value="0";updateUI();schedule();
        mark(s ? s.frameCount+" frames per singer · "+(s.demo?"Test signals":s.device) : "");
      }catch(e){mark("Could not open contours: "+e.message);}
    };
    $("export").onclick=()=>{
      if(!current || run)return;
      const data={...current, units:{time:"ms since input started (window center)",pitch:"absolute MIDI cents; A4 = 6900; null = unvoiced"},
        columns:["timeMs",...current.mapping.map(m=>m.singer)],frames};
      const url=URL.createObjectURL(new Blob([JSON.stringify(data)],{type:"application/json"}));
      const a=document.createElement("a");a.href=url;a.download=song+"-ensemble-"+new Date(current.started).toISOString().replace(/[:.]/g,"-")+".json";a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
    };
    scroll.oninput=schedule;new ResizeObserver(schedule).observe(canvas);
    const leave=()=>{if(run){checkpoint(run);void stop(run,true);}};
    document.addEventListener("melete:deactivate",leave);
    document.addEventListener("visibilitychange",()=>{if(document.hidden)leave();});
    window.addEventListener("pagehide",leave);
    updateUI();schedule();
    void Promise.resolve().then(()=>E.openStore(window.indexedDB)).then(async conn=>{
      db=conn;await refreshLibrary();updateUI();
    }).catch(e=>mark("Local contour storage unavailable: "+e.message));
  }
  return {mount};
})();
