/* A performance map makes the unwarped recording the clock. Older aligned mixes remain supported. */
((root) => {
  'use strict';
  const ID = 'reference:original';
  const timing = sequence => Object.fromEntries(['division','endTick','measures','tempos'].map(key=>[key,sequence[key]]));
  function performanceClock(source,sequence) {
    const m=source.performanceMap;
    if(!m)return null;
    const p=m.points;
    if(!Number.isFinite(source.seconds)||!/^[0-9a-f]{64}$/.test(m.id)||!Array.isArray(p)||p.length<2||p.length>100000||
       p[0]?.[0]!==0||p[0]?.[1]!==0||p.at(-1)?.[0]!==sequence.endTick||
       !p.every((v,i)=>Array.isArray(v)&&v.length===2&&Number.isFinite(v[0])&&Number.isFinite(v[1])&&
         (!i||(v[0]>p[i-1][0]&&v[1]>p[i-1][1])))||Math.abs(p.at(-1)[1]-source.seconds)>.001)
      throw Error('Invalid performance tempo map');
    const segments=p.slice(0,-1).map(([tick,seconds],i)=>({tick,seconds,
      bpm:60*(p[i+1][0]-tick)/(sequence.division*(p[i+1][1]-seconds))}));
    return {id:m.id,segments,duration:p.at(-1)[1]};
  }
  function valid(source, sequence) {
    return Boolean(source?.data && source?.timing && Object.entries(timing(sequence))
      .every(([key,value])=>JSON.stringify(source.timing[key])===JSON.stringify(value)));
  }
  // Optional deployment-local catalog. Portable files and unlisted hosts never fetch it.
  async function readCatalog(config, sequence, base) {
    if (!config?.url || !base) return [];
    const page=new URL(base);
    if (!['http:','https:'].includes(page.protocol) || (config.origins && !config.origins.includes(page.origin))) return [];
    const url=new URL(config.url,page);
    if(url.origin!==page.origin) throw Error('Backing catalog must be on the player origin');
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(2500)});
    if(response.status===404)return [];
    if(!response.ok)throw Error('Rehearsal catalog unavailable');
    const catalog=await response.json(), keys=new Set(['original','midi']), ids=new Set();
    if(catalog.version!==1 || !Array.isArray(catalog.sources) || catalog.sources.length>32)throw Error('Invalid rehearsal catalog');
    return catalog.sources.map(entry=>{
      const media=new URL(entry.file,url);
      const s={...entry,timing:catalog.timing,data:{rehearsalUrl:media.href},kind:'rehearsal'};
      if(media.origin!==page.origin || !entry.file || !/^[a-z0-9-]+$/.test(s.key) || keys.has(s.key) ||
        !s.label || !/^[a-f0-9]{64}$/.test(s.audioSha256) || !valid(s,sequence) ||
        !(s.audioOffset>=0 && s.audioSeconds>0 && s.seconds+s.audioOffset<=s.audioSeconds+.15))throw Error('Rehearsal audio does not match this score');
      const clock=performanceClock(s,sequence);
      if(!clock || ids.has(clock.id))throw Error('Invalid rehearsal clock');
      keys.add(s.key);ids.add(clock.id);return s;
    });
  }
  function create(source, sequence, adapter, alternatives=[]) {
    if (!valid(source,sequence)) throw Error('Reference recording timing does not match this score; rebuild its alignment.');
    const sources=new Map([['original',{...source,key:'original',name:source.name || 'Original performance'}],
      ...alternatives.map(s=>[s.key,s])]);
    const clocks=new Map([...sources].map(([key,s])=>[key,performanceClock(s,sequence)]));
    const years=new Set(alternatives.map(s=>s.date?.slice(0,4)).filter(Boolean));
    const optionLabel=s=>s.key==='original'?s.name:!/^\d{4}-\d{2}-\d{2}$/.test(s.date)?s.label:
      [years.size===1?s.date.slice(5):s.date,s.formationLabel || s.formation].filter(Boolean).join(' ');
    let key='original', state={enabled:false,volume:100,pan:0}, pending=null;
    const decoded=new Map();
    let active=!(root.frameElement?.hasAttribute('data-melete-collection-player')&&root.frameElement.getAttribute('aria-hidden')==='true');
    let hear, volume, pan, level, balance, select;
    const paced=s=>'MIDI at rehearsal tempo ('+[s.date || s.label,s.formation].filter(Boolean).join(' / ')+')';
    const choice=()=>state.enabled?key:sources.get(key).kind==='rehearsal'?'clock:'+key:'midi';
    function paint() {
      const selected=optionLabel(sources.get(key));
      if (hear) { hear.classList.toggle('is-active', state.enabled); hear.setAttribute('aria-pressed',String(state.enabled)); hear.setAttribute('aria-busy',String(Boolean(pending))); hear.title='Hear '+selected; }
      if(select) {
        select.value=key;
        select.title='Practice backing: '+selected;
      }
      level?.setValue(state.volume,false); balance?.setValue(state.pan,false);
      if(pan && sources.get(key).kind==='rehearsal'){
        pan.title='Rehearsal stereo balance: favor the recorded left or right channel';
        pan.setAttribute('aria-label','Rehearsal stereo balance');pan.dataset.help=pan.title;
      } else if(pan) {pan.title='Reference recording pan';pan.setAttribute('aria-label',pan.title);}
    }
    async function decode(s,engine,clock) {
      let data;
      if (s.data.rehearsalUrl) {
        const r=await fetch(s.data.rehearsalUrl,{redirect:'error'});
        if(!r.ok)throw Error('Rehearsal recording unavailable; choose MIDI or Original.');
        data=new Uint8Array(await r.arrayBuffer());
        const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),v=>v.toString(16).padStart(2,'0')).join('');
        if(sha!==s.audioSha256)throw Error('Rehearsal recording has changed; rebuild its timing map.');
      } else data=typeof s.data==='string' ? Uint8Array.from(atob(s.data),ch=>ch.charCodeAt(0))
        : await (root.MeleteHostedMedia || root.parent.MeleteHostedMedia).read(s.data);
      const blob=new Blob([data],{type:s.mime || 'audio/mpeg'});
      const buffer=await engine.context.decodeAudioData(await blob.arrayBuffer());
      if(Math.abs(buffer.duration-(s.audioSeconds??clock?.duration??engine.duration))>.15)throw Error('Reference recording duration does not match its timing map.');
      if(s.kind==='rehearsal' && buffer.numberOfChannels!==2)throw Error('Rehearsal backing needs the stereo mix.');
      return {buffer,blob};
    }
    function sync() {
      const engine = adapter.engine();
      if (!engine) return;
      let layer = engine.referenceLayers.get(ID);
      const s=sources.get(key),clock=clocks.get(key);
      if(layer && layer.backingKey!==key){engine.removeTakeLayer(ID);layer=null;}
      if (!state.enabled || !active) {
        pending=null;
        if (layer) engine.removeTakeLayer(ID);
        // A muted rehearsal still sets the timeline for MIDI, the playhead and scoring.
        const mutedClock=s.kind==='rehearsal'?clock:null;
        if (active && (engine.performanceId??null)!==(mutedClock?.id??null)) engine.setPerformanceClock(mutedClock);
        paint();
        return;
      }
      if (layer) {
        const p=state.pan/100,g=state.volume/100,changed=p!==layer.pan||g!==layer.playbackGain;
        layer.playbackGain=g;layer.pan=p;
        layer.gain.gain.setTargetAtTime(g,engine.context.currentTime,.015);
        if(layer.balance)layer.balance.set(p);else layer.panner.pan.setTargetAtTime(p,engine.context.currentTime,.015);
        if(changed)engine.native?.refreshLayers();
        return;
      }
      if (pending?.key===key) return pending.job;
      engine.ensureAudio();
      const request=pending={key};
      for(const previous of decoded.keys())if(previous!==key)decoded.delete(previous);
      if(!decoded.has(key)){
        const job=decode(s,engine,clock).catch(error=>{if(decoded.get(s.key)===job)decoded.delete(s.key);throw error;});
        decoded.set(key,job);
      }
      request.job=decoded.get(key).then(audio=>{
        if(pending!==request)return;
        if(clock || engine.performanceId)engine.setPerformanceClock(clock);
        const offset=s.audioOffset || 0;
        engine.addTakeLayer({id:ID,backingKey:key,reference:true,...audio,playbackGain:state.volume/100,
          stereoBalance:s.kind==='rehearsal',pan:state.pan/100,start:-offset,end:(s.audioSeconds??engine.duration)-offset,rate:1,latency:0});
      }).catch(error=>{
        if(pending!==request)return;
        engine.pauseTransport?.();state.enabled=false;
        sync();adapter.changed();adapter.error(error.message);
      }).finally(()=>{if(pending===request)pending=null;paint();});
      paint();return request.job;
    }
    function setSelection(k, audible) {
      if(!sources.has(k))return false;
      if(adapter.clockLocked?.()){paint();adapter.error('Stop recording before changing the backing.');return false;}
      key=k;state.enabled=audible;
      paint();adapter.changed();void sync();return true;
    }
    function choose(value) {
      if(typeof value!=='string')return false;
      if(value==='midi')return setSelection('original',false);
      const k=value.replace(/^(guide|clock):/,'');
      if(value.startsWith('clock:') && sources.get(k)?.kind!=='rehearsal')return false;
      return setSelection(k,!value.startsWith('clock:'));
    }
    function restore(value) {
      const available=sources.has(value?.source || 'original');
      const locked=adapter.clockLocked?.();
      if(!locked)key=available?(value?.source || 'original'):'original';
      state={enabled:locked?state.enabled:(available&&value?.enabled===true&&value?.clockOnly!==true),volume:Math.max(0,Math.min(200,Number(value?.volume??100)||0)),
        pan:Math.max(-100,Math.min(100,Number(value?.pan)||0))};
      paint();void sync();
    }
    function mount(row, parent) {
      if(row==='See') {
        const label=document.createElement('span'); label.className='reference-heading'; label.textContent='Ref';
        label.title=source.label || 'Aligned reference recording'; parent.append(label);
        if(alternatives.length) {
          label.classList.add('has-backing-select');select=document.createElement('select');
          select.setAttribute('aria-label','Practice backing');
          for(const [k,s] of sources)select.add(new Option(optionLabel(s),k));
          select.onchange=()=>setSelection(select.value,state.enabled);label.append(select);
        }
      } else if(row==='Hear') {
        hear=document.createElement('button'); hear.type='button'; hear.className='matrix-cell reference-hear';
        hear.setAttribute('aria-label','Hear reference recording'); hear.title=source.label || 'Hear aligned reference recording';
        hear.onclick=()=>setSelection(key,!state.enabled);parent.append(hear);
      } else if(row==='Vol') {
        volume=document.createElement('button'); volume.type='button'; volume.className='drag-number reference-volume';
        volume.dataset.value=String(state.volume); volume.title='Reference recording volume'; parent.append(volume);
        level=adapter.drag(volume,{values:Array.from({length:201},(_,i)=>i),clickStep:10,defaultValue:()=>100,
          format:v=>`${v}%`,aria:v=>`Reference volume ${v} percent`,pixelsPerStep:4});
        volume.addEventListener('input',()=>{state.volume=level.value();adapter.changed();void sync();});
      } else if(row==='Pan') {
        pan=document.createElement('button');pan.type='button';pan.className='pan-ring reference-pan';pan.dataset.value=String(state.pan);
        pan.innerHTML='<span class="pan-arc" aria-hidden="true"><span class="pan-cap"><span class="pan-indicator"></span></span></span>';
        pan.title='Reference recording pan';parent.append(pan);
        balance=adapter.pan(pan,{name:'Reference recording',defaultValue:()=>0});
        pan.addEventListener('input',()=>{state.pan=balance.value();adapter.changed();void sync();});
      }
      paint();
    }
    function otherClock(current,recorded) {
      const choices=[{id:null,value:'midi',label:'Show MIDI-timed takes (Ref off)'},
        ...[...sources].filter(([k])=>clocks.get(k)).map(([k,s])=>({id:clocks.get(k).id,value:k==='original'?'guide:original':k,
          label:k==='original'?'Show reference-timed takes (Ref on)':'Show '+s.label+' takes'}))];
      const i=choices.findIndex(c=>c.id===current);
      return [...choices.slice(i+1),...choices.slice(0,Math.max(0,i))].find(c=>recorded.has(c.id));
    }
    return {mount,restore,choose,otherClock,hasAlternatives:alternatives.length>0,clockFor:id=>[...clocks.values()].find(c=>c && c.id===id),
      get choice(){return choice();},
      get backing(){const s=sources.get(key);return !state.enabled?{label:s.kind==='rehearsal'?paced(s):'MIDI'}:
        {label:s.name || s.label,guide:Boolean(adapter.hasMidi?.()),balance:state.pan};},
      get state(){return {...state,...(key!=='original'?{source:key}:{})};},
      get preparing(){return state.enabled&&pending?.job;},sync,activate(value){active=value;if(!active)decoded.clear();void sync();}};
  }
  function chooseDownload(event,hasRecordings,save) {
    event.preventDefault();
    const button=event.currentTarget;
    if(!hasRecordings){void save(button,false);return;}
    const box=button.ownerDocument.getElementById('portableDownloadDialog'),check=box.querySelector('input');
    check.checked=false;
    box.querySelector('[value=cancel]').onclick=()=>box.close();
    box.querySelector('form').onsubmit=e=>{
      e.preventDefault();const include=check.checked;box.close();void save(button,include);
    };
    box.showModal();
  }
  const api={create,valid,timing,performanceClock,readCatalog,chooseDownload};
  if(typeof module==='object' && module.exports) module.exports=api; else root.MeleteReferenceAudio=api;
})(globalThis);
