const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../template/app.js'), 'utf8');
function source(name) {
  const start = app.search(new RegExp(`  (?:async )?function ${name}\\(`));
  assert.ok(start >= 0, name);
  return app.slice(start, app.indexOf('\n  }', start) + 4);
}
function fixture() {
  let requests = 0, resolveRequest;
  const constraints = [], notices = [], stops = [], listeners = new Map(), stored = new Map();
  const track = {enabled: false, readyState: 'live', label: 'Test USB mic',
    addEventListener(name, handler) { listeners.set(name, handler); }, stop() { this.readyState = 'ended'; }};
  const stream = {getAudioTracks: () => [track]};
  const audio = {state: 'suspended', addEventListener() {},
    async resume() { this.state = 'running'; }, async suspend() { this.state = 'suspended'; },
    createAnalyser: () => ({}), createMediaStreamSource: () => ({connect() {}, disconnect() {}})};
  const c = vm.createContext({ensembleTracks:0,
    ready:true, conductorMode: false, rehearsalReview:null, stationReview:null, reviewMix:null, pitchCaptureState: 'off', takeState: 'off', microphoneRequest: null,
    singEnabled:false,singArmGeneration:0,compPanel:null,practicePartIndex:0,mixerParts:[{}],takeNotice:'',recordingLoopSpec:()=>null,loadTakeLibrary:async()=>{},
    retainRecordingInput:false, preparingCapture:null, pitchCapturePageActive: true, micSessionActive:true, micOpenedHere:false, micOwnershipEpoch:0, DOMException, setTimeout, pitchCaptureNotice: '',
    microphoneDeviceId: '', microphoneStreamDeviceId: '', microphoneCheck: null, latestDeviceRefresh:null,lastMicFailure:null,
    timingDevices:[],
    pitchCaptureContext: null, pitchCaptureStream: null, pitchCaptureSource: null,
    pitchCaptureAnalyser: null, pitchCaptureWorker: null, pitchCaptureBuffer: null, playing: false,
    PITCH_CAPTURE_BUFFER_SIZE: 4096, Float32Array, console,
    navigator: {mediaDevices: {getUserMedia(options) {
      requests++; constraints.push(options); return new Promise(resolve => { resolveRequest = resolve; });
    }}}, document: {hidden: false}, localStorage: {getItem: key => stored.get(key) || null},
    elements: {takeMicrophone: {}},
    engine: {playing: false, context: {async resume() {}, addEventListener() {}}, ensureAudio() {}},
    window: {AudioContext: function() { return audio; }},
    savePreferences() { stored.set('sing', c.singEnabled); }, updatePitchCaptureAppearance() {},
    showToast(message) { notices.push(message); }, stopPitchSampling() {}, noteAudioEvent(){},
    breakRecordingChain(){ c.chainInterrupted=true; },
    ensurePitchWorker(){},startPitchSampling(){},beginPitchCapturePass(){},
    startTakeRecording() { stops.push('start'); c.takeState = 'requesting'; return Promise.resolve(); },
    stopTakeRecording(message) { stops.push(message); c.takeState = 'off'; return Promise.resolve(); },
  });
  c.window.navigator = c.navigator;
  c.window.MeleteMicrophoneCheck = require('../template/microphone_check.js');
  for (const name of ['wantsPitchCapture', 'nativeInputNeedsRetry','readMicrophoneChoice', 'refreshMicrophoneChoices', 'updateMicrophoneChoices', 'releaseMicrophoneInput',
    'microphoneFailureMessage','reportMicrophoneFailure','microphoneChoiceLocked','syncMicSelectorLock','displayInputRoute', 'syncMicrophoneActivity', 'ensureMicrophoneInput', 'disablePitchCapture',
    'restorePitchCapture', 'armMicrophone','activateCachedPitchCapture','togglePitchCapture']) vm.runInContext(source(name), c);
  return {c, track, audio, constraints, notices, stops, stored, listeners,
    requests: () => requests, permit: (input = stream) => resolveRequest(input)};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('return after foreground changes waits for a previous save and retries a busy mic without starting transport', async () => {
  const f=fixture(),c=f.c;c.singEnabled=c.micOpenedHere=true;
  c.navigator.permissions={query:async()=>{throw Error('unsupported');}};
  let finish, streams=0; c.takeState='stopping'; c.takeStopPromise=new Promise(ok=>finish=ok);
  c.navigator.mediaDevices.getUserMedia=async()=>{
    if(++streams===1)throw new DOMException('Device still releasing','NotReadableError');
    return {getAudioTracks:()=>[f.track]};
  };
  const back=c.restorePitchCapture();await tick();assert.equal(streams,0);
  c.takeState='off';finish();await back;
  assert.equal(streams,2);assert.equal(c.pitchCaptureState,'armed');assert.equal(c.engine.playing,false);
  assert.deepEqual(f.stops,[]);
  c.disablePitchCapture(false);await c.restorePitchCapture();assert.equal(streams,2,'explicit Off wins');
});

test('a late grant from the previous tab visit is stopped even if visible again', async () => {
  const f=fixture(),c=f.c;c.singEnabled=true;
  const pending=c.ensureMicrophoneInput({waitForAudio:false});await tick();
  c.micOwnershipEpoch++;f.permit();await assert.rejects(pending,{name:'AbortError'});
  assert.equal(f.track.readyState,'ended');assert.equal(c.pitchCaptureStream,null);
});

test('revocation wins over a prior successful session: no passive permission prompts', async () => {
  const f=fixture(),c=f.c;c.singEnabled=c.micOpenedHere=true;
  for(const state of ['denied','prompt']){c.navigator.permissions={query:async()=>({state})};await c.restorePitchCapture();}
  assert.equal(f.requests(),0);
});

test('the input selector unlocks when playback stops with Sing still armed', () => {
  const {c}=fixture(), select=c.elements.takeMicrophone;
  c.pitchCaptureState='armed';c.singEnabled=true;
  for(const phase of ['preparing','playing']) {
    c.engine[phase]=true;c.syncMicSelectorLock();assert.equal(select.disabled,true);
    c.engine[phase]=false;c.syncMicSelectorLock();assert.equal(select.disabled,false);
  }
  c.takeState='stopping';c.syncMicSelectorLock();assert.equal(select.disabled,true);
  c.takeState='off';c.syncMicSelectorLock();assert.equal(select.disabled,false);
});

test('Rec can reuse a disabled granted input while listening and releases it when the song is hidden', async () => {
  const f = fixture(), c = f.c;
  c.singEnabled = true;
  const first = c.armMicrophone();
  await tick();f.permit(); await first;
  assert.equal(f.track.enabled,true);
  c.disablePitchCapture(false);
  assert.equal(f.track.enabled,false);
  assert.equal(f.track.readyState,'live');
  assert.equal(c.singEnabled,false);
  c.singEnabled = true; await c.armMicrophone();
  assert.equal(f.requests(),1);
  assert.equal(f.track.enabled,true);
  c.document.hidden = true; c.syncMicrophoneActivity();
  assert.equal(f.track.readyState,'ended');
});

test('Sing meters input while paused without recording or requiring Google login', async () => {
  const f = fixture(); f.c.togglePitchCapture();
  assert.equal(f.stored.get('sing'), true);await tick();assert.equal(f.requests(), 1);
  f.permit();await tick();
  assert.equal(f.c.takeState, 'off'); f.c.restorePitchCapture();
  assert.equal(f.requests(), 1, 'restoration reuses the live input');
  f.c.togglePitchCapture(); assert.equal(f.stored.get('sing'), false);
});
test('enabling Sing during playback punches in; disabling finalizes without stopping the guide', async () => {
  const f = fixture(); f.c.engine.playing = true; f.c.togglePitchCapture();
  await tick();assert.deepEqual(f.stops, ['start']);
  const pending = f.c.ensureMicrophoneInput(); await tick(); f.permit(); await pending;
  assert.equal(f.track.enabled, true);
  f.c.pitchCaptureState = 'recording'; f.c.takeState = 'recording'; f.c.togglePitchCapture();
  assert.equal(f.stops.length, 2); assert.equal(f.track.enabled,false);assert.equal(f.c.engine.playing,true);
  assert.equal(f.stored.get('sing'), false);
});
test('mic check and capture share one raw selected input request', async () => {
  const f = fixture(); f.stored.set('choir-practice:microphone:v1', 'chosen-device');
  f.c.takeState = 'requesting';
  const a = f.c.ensureMicrophoneInput(), b = f.c.ensureMicrophoneInput();
  await tick(); assert.equal(f.requests(), 1); f.permit(); await a; await b;
  assert.equal(f.constraints[0].audio.deviceId.exact, 'chosen-device');
  for (const key of ['echoCancellation','noiseSuppression','autoGainControl']) assert.equal(f.constraints[0].audio[key].exact, false);
  assert.notEqual(f.c.pitchCaptureContext, f.c.engine.context); assert.equal(f.track.enabled, true);
});
test('the installed iPad keeps the operating system category, retries the exact mic only once, and stops any substituted USB input',async()=>{
  for(const recovers of [true,false]){
    const f=fixture(),c=f.c, nav=c.navigator,states=[],tracks=[];
    const devices=[{kind:'audioinput',label:'iPad Microphone',deviceId:'tablet'},
      {kind:'audioinput',label:'USB Audio',deviceId:'adapter'},{kind:'audiooutput',deviceId:'default',label:'Default - USB Audio'}];
    nav.standalone=true;nav.audioSession={type:'auto'};c.takeState='requesting';
    f.stored.set('choir-practice:microphone:v1','tablet');
    nav.mediaDevices.enumerateDevices=c.refreshMicrophoneChoices=async()=>devices;
    nav.mediaDevices.getUserMedia=async opts=>{
      assert.equal(opts.audio.deviceId.exact,'tablet');
      const device=devices[states.length && recovers?0:1];
      states.push(nav.audioSession.type);
      const track={...f.track,label:device.label,getSettings:()=>({deviceId:device.deviceId})};
      tracks.push(track);return {getAudioTracks:()=>[track]};
    };
    if(recovers){await c.ensureMicrophoneInput();assert.equal(c.pitchCaptureStream.getAudioTracks()[0],tracks[1]);c.releaseMicrophoneInput();}
    else{await assert.rejects(c.ensureMicrophoneInput(),{name:'InputRouteMismatchError'});assert.equal(c.pitchCaptureStream,null);}
    assert.deepEqual(states,['auto','auto']);
    assert.ok(tracks.every(t=>t.readyState==='ended'));assert.equal(nav.audioSession.type,'auto');
  }
});
test('Sing retries an unavailable native input with one press',async()=>{
  const f=fixture(), c=f.c;
  c.engine.native={};c.singEnabled=true;c.pitchCaptureNotice='Device unavailable';
  let attempts=0;c.armMicrophone=async()=>{attempts++;};
  await c.togglePitchCapture();
  assert.equal(c.singEnabled,true);assert.equal(attempts,1);assert.equal(c.pitchCaptureNotice,'');
});
test('native punch-in starts its writer at the verified input frame during playback',()=>{
  const c=fixture().c, frames=[];
  c.engine.native={startFrame:48000};c.engine.rate=1;
  vm.runInContext(source('beginRecordingPass'),c);
  c.beginRecordingPass({begin:frame=>frames.push(frame)},3.5,{latency:.01},168000);
  c.beginRecordingPass({begin:frame=>frames.push(frame)},0,{latency:.01});
  assert.deepEqual(frames,[168000,48000]);
});
test('Sing re-enabled during a save punches in after the flush unless canceled', async () => {
  for (const cancel of [false, true]) {
    const f = fixture(); let finish;
    f.c.engine.playing = true; f.c.takeState = 'stopping';
    f.c.takeStopPromise = new Promise(resolve => { finish = resolve; });
    f.c.togglePitchCapture();
    assert.deepEqual(f.stops, [], 'wait for the previous segment to finish saving');
    if (cancel) f.c.togglePitchCapture();
    f.c.takeState = 'off'; finish(); await tick();
    assert.deepEqual(f.stops, cancel ? [] : ['start']);
  }
});
test('late input after cancellation is released rather than silently listening', async () => {
  const f = fixture(); f.c.takeState = 'requesting';
  const pending = f.c.ensureMicrophoneInput(); await tick();
  f.c.disablePitchCapture(false); f.permit(); await pending;
  assert.equal(f.c.pitchCaptureStream, null); assert.equal(f.track.readyState, 'ended');
});
test('canceling Play during station preparation cannot start an old pass after a singer rearms', async () => {
  for(const cancel of ['space','handoff']) {
    let finish, pauses=0;
    const c=vm.createContext({preparingCapture:null,stationReview:null,takeState:'off',singEnabled:true,wantsPitchCapture:()=>true,
      pitchCapturePageActive:true,document:{hidden:false},engine:{playing:false,transportRequest:0,pauseTransport(){pauses++;}},
      compPanel:{prepareStation:()=>new Promise(ok=>finish=ok)},updatePitchCaptureAppearance(){}});
    for(const name of ['startTakeRecording','stopTakeRecording','togglePracticePlayback']) vm.runInContext(source(name),c);
    const started=c.startTakeRecording();assert.ok(c.preparingCapture);
    if(cancel==='space'){c.togglePracticePlayback();assert.equal(pauses,1);assert.equal(c.singEnabled,true);}
    else {await c.stopTakeRecording('',true);c.singEnabled=false;c.singEnabled=true;}
    finish();await started;assert.equal(c.preparingCapture,null);assert.equal(c.takeState,'off');
  }
});
test('a failed new draft cannot start a punch on the previous recording target',async()=>{
  let rejectSave;
  const notices=[],c=vm.createContext({preparingCapture:null,stationReview:null,takeState:'off',wantsPitchCapture:()=>true,
    pitchCapturePageActive:true,document:{hidden:false},engine:{playing:true,transportRequest:1},
    compPanel:{pendingDraft:new Promise((_,reject)=>{rejectSave=reject;})},showToast:message=>notices.push(message)});
  vm.runInContext(source('startTakeRecording'),c);
  const punch=c.startTakeRecording({joinOnly:true});
  assert.ok(c.preparingCapture);assert.equal(c.takeState,'off');
  rejectSave(new Error('Draft could not be saved'));await punch;
  assert.deepEqual(notices,['Draft could not be saved']);assert.equal(c.preparingCapture,null);assert.equal(c.takeState,'off');
});
test('a hidden collection frame stays off the microphone until it is shown with a remembered grant', async () => {
  const f = fixture(), frame = {inert: true, hasAttribute: () => false}, page = {};
  f.c.navigator.permissions = {query: async () => ({state:'granted'})};
  f.c.singEnabled = true; f.c.referencePlayer = null; f.c.window.frameElement = frame;
  f.c.window.addEventListener = (name, handler) => { page[name] = handler; };
  const listener = app.indexOf('  window.addEventListener("pageshow"');
  vm.runInContext(app.slice(listener, app.indexOf('\n  });', listener) + 6), f.c);
  const initial = app.match(/let pitchCapturePageActive = (.+);/)[1];
  f.c.pitchCapturePageActive = vm.runInContext(initial, f.c);
  assert.equal(f.c.pitchCapturePageActive, false, 'a preloaded frame starts inactive');
  f.c.restorePitchCapture(); // What returning to the tab does.
  page.pageshow(); // Also fires inside the frame, once its score is ready.
  assert.equal(f.c.pitchCapturePageActive, false);
  assert.equal(f.requests(), 0);
  frame.inert = false; page.pageshow(); await tick();
  assert.equal(f.c.pitchCapturePageActive, true);
  assert.equal(f.requests(), 1, 'the shown song still restores Sing');
  f.permit();await tick();
  f.c.window.frameElement = null;
  assert.equal(vm.runInContext(initial, f.c), true, 'a standalone page starts active');
});
test('reload never prompts for the mic; explicit Rec can still request it', async () => {
  const f=fixture(); f.c.singEnabled=true;
  f.c.navigator.permissions={query:async()=>({state:'prompt'})};
  await f.c.restorePitchCapture(); await tick(); assert.equal(f.requests(),0);
  const request=f.c.armMicrophone();
  assert.equal(f.requests(),1); f.permit(); await request;
});
test('closing a mic check cannot stop the active combined capture', async () => {
  const f = fixture(); f.c.microphoneCheck = {active: true, syncSelector() {}};
  const pending = f.c.ensureMicrophoneInput(); await tick(); f.permit(); await pending;
  f.c.microphoneCheck.active = false; f.c.takeState = 'recording'; f.c.syncMicrophoneActivity();
  assert.equal(f.track.enabled, true); assert.equal(f.track.readyState, 'live');
  f.c.takeState = 'off'; f.c.syncMicrophoneActivity();
  assert.equal(f.track.readyState, 'ended'); assert.equal(f.audio.state, 'suspended');
});
test('device disconnection names the input, stops capture and preserves opt-in', async () => {
  const f = fixture(); f.c.singEnabled = true; f.c.takeState = 'requesting';
  const pending = f.c.ensureMicrophoneInput(); await tick(); f.permit(); await pending;
  f.c.takeState = 'recording'; f.c.pitchCaptureState = 'recording'; f.listeners.get('ended')();
  assert.equal(f.c.chainInterrupted,true);
  assert.match(f.notices.at(-1), /Test USB mic/);
  assert.equal(f.c.pitchCaptureStream, null); assert.equal(f.c.takeState, 'off');
  assert.equal(f.stored.get('sing'), true);
});
test('input errors distinguish permissions, missing hardware and missing audio', () => {
  const {c} = fixture();
  assert.match(c.microphoneFailureMessage({name:'NotAllowedError'}), /Allow access in browser settings/);
  assert.match(c.microphoneFailureMessage({name:'NotFoundError'}), /Choose another input/);
  assert.match(c.microphoneFailureMessage({message:'No microphone samples arrived'}), /No microphone audio/);
});
test('voice processing cannot sneak into a new or reused microphone stream', async () => {
  for (const key of ['echoCancellation', 'noiseSuppression', 'autoGainControl']) {
    const f = fixture(); f.c.singEnabled = true;
    f.track.getSettings = () => ({[key]: true});
    const request = f.c.ensureMicrophoneInput(); await tick(); f.permit();
    await assert.rejects(request, {name: 'RawAudioUnavailableError'});
    assert.equal(f.track.readyState, 'ended');
    assert.equal(f.requests(), 1, 'never fall back to processed input');
    const reuse = fixture(); reuse.c.singEnabled = true; reuse.c.takeState = 'requesting';
    const first = reuse.c.ensureMicrophoneInput(); await tick(); reuse.permit(); await first;
    reuse.track.getSettings = () => ({[key]: true});
    await assert.rejects(reuse.c.ensureMicrophoneInput(), {name: 'RawAudioUnavailableError'});
    assert.equal(reuse.track.readyState, 'ended');
  }
});
test('capture provenance distinguishes false from unsupported/unknown processing flags', () => {
  const mic = require('../template/microphone_check.js');
  assert.equal(mic.captureProfile({}).echoCancellation, null);
  const settings = {echoCancellation:false, noiseSuppression:false, autoGainControl:false, sampleRate:48000, channelCount:1};
  const profile = mic.verifyRawInput({getAudioTracks: () => [{getSettings: () => settings}]});
  assert.deepEqual(profile, {version:1, policy:'unprocessed', ...settings});
  assert.throws(() => mic.verifyRawInput({getAudioTracks: () => []}), {name:'RawAudioUnavailableError'});
  const {c} = fixture();
  assert.match(c.microphoneFailureMessage({name:'OverconstrainedError', constraint:'echoCancellation'}), /processing|unprocessed/i);
});
test('manual segment stop clips the immutable reference and shuts down tracing', async () => {
  for (const ref of [null,{seconds:10,start:42,end:50,captureStart:40,leadInSeconds:2,
    notes:[[2,4,[60]],[4,6,[62]]],chapters:[{measure:2,seconds:2},{measure:3,seconds:4}]}]) {
    let metadata, stopped = false;
    const before = JSON.stringify(ref);
    const c = vm.createContext({wantsPitchCapture:()=>false,singEnabled:false,recordingBarRanges:null,recordAudio:true,captureIsAudio:true,practiceWriter:null,takeState:'recording',takeStopPromise:null,takeRequestGeneration:0,
      takeCountIn:null,takeCountHideTimer:0,takeRefreshTimer:0,takeNotice:'',pendingCaptureTrace:null,
      pitchCaptureContext:{currentTime:3.2,sampleRate:100},
      takeCapture:{async stop(){}},takeJournal:{async flush(){},finish(frame,{segment}){
        metadata=segment({start:40,end:50,rate:1,label:'2-5',pitchReference:ref},frame/100);
      }}, window:{clearTimeout(){},clearInterval(){},MeleteTakePitch:require('../template/take_pitch.js'),
        MeleteRecording:require('../template/loop_recorder.js')},elements:{takeCountIn:{}},
      engine:{secondsAtTick:t=>t,tickAtSeconds:s=>s,pauseTransport(){},setOverdubTarget(){}},
      scoreLocationAtTick:String,renderTakePanel(){},scoreNextTake(){},stopPitchSampling(){},updatePitchCaptureAppearance(){},resetPitchTraceGrid(){},refreshTakePitchTrace(){},renderPitchTrace(){},
      disablePitchCapture(announce, options) { stopped = options.preservePreference; },
    });
    vm.runInContext(source('stopTakeRecording'),c); await c.stopTakeRecording('Stopped',true);
    assert.equal(c.takeState,'off'); assert.equal(stopped,true);
    assert.equal(metadata.end,43.2); assert.equal(JSON.stringify(ref),before);
    if(ref) assert.deepEqual(JSON.parse(JSON.stringify(metadata.pitchReference.notes)),[[2,3.2,[60]]]);
    else assert.equal(metadata.pitchReference,null);
  }
});
