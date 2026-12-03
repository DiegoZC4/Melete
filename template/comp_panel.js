/* One row per track. A track is one practice part's comp: new recordings for
   the part selected in See replace the phrases they sing, and audio
   no track or Undo uses is deleted. */
((root) => {
  "use strict";
  function reviewDates(item, saved = root.MeleteLocalStationRoster?.performanceDates) {
    if (!item.rehearsalDate) return {createdAt:item.createdAt ?? item.uploaded, updatedAt:item.updatedAt ?? item.uploaded};
    const local = saved?.[item.rehearsalDate]?.[item.id];
    // Older servers sent noon UTC on the collection date for an unknown time.
    // Only an explicit capture timestamp can disambiguate a real noon recording.
    const legacy = item.uploaded === Date.parse(item.rehearsalDate + "T12:00:00Z") ? null : item.uploaded;
    const createdAt = item.createdAt ?? local?.createdAt ?? legacy ?? null;
    return {createdAt, updatedAt:item.updatedAt ?? local?.updatedAt ?? createdAt};
  }
  function matchingSinger(candidates, singer) {
    if (!singer?.key) return null;
    let matches=candidates.filter(candidate => candidate.singer.key === singer.key);
    if(singer.key.startsWith('directory:')) {
      matches=candidates.filter(candidate=>candidate.singer.directoryId===singer.key.slice(10));
      const remote=matches.filter(candidate=>candidate.singer.key.startsWith('cloud:'));
      if(remote.length)matches=remote;
      if(new Set(matches.map(candidate=>candidate.singer.key)).size>1)return null;
    }
    return matches.sort((a,b) =>
      Number(Boolean(singer.date) && b.singer.date === singer.date) - Number(Boolean(singer.date) && a.singer.date === singer.date)
      || Number(Boolean(singer.stage) && b.singer.stage === singer.stage) - Number(Boolean(singer.stage) && a.singer.stage === singer.stage)
      || (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id))[0] || null;
  }
  function create(adapter) {
    const model = root.MeleteComp, pitch = root.MeleteTakePitch;
    const byId = id => document.getElementById(id);
    const layerId = state => `comp:${state.key}`;
    // Audio depends only on the passages; Undo bookkeeping never mutes a layer.
    const audioKey = (state,sources) => JSON.stringify([state.segments,
      [...new Set((state.segments || []).map(s=>s.takeId))].map(id=>{
        const t=sources?.get(id);
        return (t?.pitchReference?.latency || 0) + (t?.playbackAdvance || 0);
      })]);
    // Every reconciled target by comp key, the displayed keys in score order,
    // and the current practice part's key, which receives new recordings.
    let tracks = new Map(), shown = [], armed = null, saved = [], used = new Set(), garbage = new Set();
    let views = new Map(), viewOwners = new Map(), compVoices = new Set();
    const singerVoice = (person, ref) => person?.id && ref
      ? JSON.stringify([person.id, ref.part, ref.line ?? null, ref.rate]) : null;
    const viewFor = key => views.get(viewOwners.get(key) || key) || tracks.get(key);
    let signature = "", pending = null, dirty = false, recording = false, busy = false, cloud = null, ready = false, listed = "", cloudKey = null;
    let practiceIdentity = null, requestedPractice = null, autoReview = null, landedStartSlot = null;
    let revealSinger = false, checkSingerRoute = false, correcting = null;
    let revealAddedTrack = null;
    let pendingDraft = null;
    let singerRevision=0;
    let history = {past: [], future: [], revision: 0};
    let historyBudgetStamp = "", usedAudioStamp = "";
    const prepared = new Map(), preparing = new Map(), rows = new Map(), statsCache = new WeakMap();
    const cloudRows = new Map();
    let sourceRows=[];
    let cloudSelection = 0;
    let followRequest = null, reviewIntent = null, revealReviewId = null;
    const metricChanges = new Map();
    const contourVersions = new WeakMap();
    let contourVersion = 0;
    function sourceVersion(take) {
      const contour = take.pitchContour;
      if (contour && !contourVersions.has(contour)) contourVersions.set(contour, ++contourVersion);
      return [take.id, take.frames, take.updatedAt, contourVersions.get(contour), take.pitchScore?.scoringVersion,take.performer?.id,take.playbackAdvance];
    }
    const slotKey = `melete:recording-targets:v2:${adapter.song()}`;
    const dayOf = root.MeleteRecording.recordingDay;
    let rehearsalDay = dayOf(), recentPerformances = new Map(), datedSources = new Map();
    const sourceControl = byId("takeSourceControl"), sourceFilter = byId("takeSourceFilter");
    const reviewTable = byId("takeReviewTable");
    const sourceKey = "melete:take-source:v1";
    sourceControl.hidden = !adapter.cloudConfig?.api || !/^https?:$/.test(new URL(document.baseURI).protocol);
    if (!sourceControl.hidden) {
      try {
        const savedSource = localStorage.getItem(sourceKey);
        if (["local", "cloud"].includes(savedSource)) sourceFilter.value = savedSource;
      } catch {}
      reviewTable.dataset.source = sourceFilter.value;
      sourceFilter.addEventListener("change", () => {
        reviewTable.dataset.source = sourceFilter.value;
        reviewTable.scrollTop = 0;
        try { localStorage.setItem(sourceKey, sourceFilter.value); } catch {}
      });
    }
    let slots = {};
    try { slots = JSON.parse(localStorage.getItem(slotKey) || "{}"); } catch {}
    if (!slots || typeof slots !== "object" || Array.isArray(slots)) slots = {};
    const identity = d => JSON.stringify([d.reference.part, d.reference.line ?? null,...(d.reference.scoreClock?[d.reference.scoreClock]:[])]);
    const matchesClock = ref=>adapter.matchesClock?.(ref)!==false;
    const stations = root.MeleteStation;
    // Only the station picker arms a named track. Reviewing another singer's
    // row, or loading without ?station, must never move recordings onto it.
    const station = stations.create({song: adapter.song, allowed: !adapter.audition?.(), stageFor, changed: stationChanged,
      playback: adapter.playback || null, review:person=>{
        if(person)followSinger({key:`directory:${person.id}`,name:person.name});
        else {cancelFollow();reviewIntent=null;adapter.clear();}
      }});
    const publicationsReady=station.handoffReady().then(async()=>{
      const receipts=root.MeleteCloud.publicationReceipts();
      if (Object.keys(receipts).length || root.MeleteLocalStationRoster?.archivedSources)
        await adapter.store.sealPublications(adapter.song(),stations.archiveReceipt,receipts);
    });
    root.MeleteTakeControls.tablePreferences(byId("takePanel"), !adapter.audition?.() && stations.requested());
    const locked = track => (track?.members || [track]).some(member => root.MeleteCloud.hasReceipt(member?.state,member?.sources));
    function writableDescriptor(base) {
      if (!base) return base;
      let d=base;
      for (let n=2;;n++) {
        const key=model.key(d), state=saved.find(s=>s.key===key) || saved.find(s=>s.publication
          && identity(s.descriptor)===identity(d) && s.descriptor.reference.rate===d.reference.rate && (s.descriptor.slot||null)===(d.slot||null));
        if (!root.MeleteCloud.hasReceipt(state || {key},tracks.get(key)?.sources)) return d;
        d={...base,slot:(base.slot || "practice")+":pass-"+n,layerNumber:n};
      }
    }
    function selectedDescriptor(base) {
      if (!base) return null;
      const scope = model.performanceScope(base), choice = slots[scope];
      const id = choice?.day === rehearsalDay ? choice.id : recentPerformances.get(scope)?.id ?? "take@" + rehearsalDay;
      return writableDescriptor(model.performanceDescriptor(base, id));
    }
    function selectPerformance(d) {
      slots[model.performanceScope(d)] = {day:rehearsalDay, id:model.performanceId(d)};
      try { localStorage.setItem(slotKey, JSON.stringify(slots)); } catch {}
    }
    function currentDescriptor() {
      const d = adapter.descriptor();
      return selectedDescriptor(d && (station.descriptor(d) || d));
    }
    const practiceTarget = d => d && JSON.stringify([d.reference.part, d.reference.line ?? null,
      d.reference.rate, station.current()?.id ?? null]);
    function recordingPlan(spec, base = adapter.descriptor(), singer = station.current()) {
      const plan=stations.recordingPlan(spec,singer);
      if (!base || !singer) return plan;
      const selected=selectedDescriptor(stations.descriptor(base,singer,singer.stage));
      const id=model.performanceId({...selected, slot:spec.trackSlot ?? selected.slot});
      const assign=pass=>{
        if (!pass?.station) return pass;
        const d=model.performanceDescriptor(stations.descriptor(base,pass.station,pass.station.stage),id);
        return {...pass,trackSlot:d.slot};
      };
      return plan.initial ? {...assign(plan),initial:assign(plan.initial)} : assign(plan);
    }
    function recordingKey() {
      const descriptor = currentDescriptor();
      return descriptor ? model.key(descriptor) : null;
    }
    function recordingLayers(key) {
      const track=viewFor(key);
      if(!track)return [];
      return [layerId(track.state),...(track.members || []).map(t=>layerId(t.state)),
        ...track.state.segments.map(s=>s.takeId)];
    }
    const error = e => { console.error("Melete recording panel", e); adapter.toast(e.message || String(e), "error"); };
    const label = state => adapter.trackLabel(state.descriptor.reference.part, state.descriptor.reference.line ?? null);
    function displayNumber(state, sources) {
      let latest;
      for (const segment of state.segments) {
        const take = sources?.get(segment.takeId);
        if (take?.number && (!latest || take.createdAt > latest.createdAt ||
          take.createdAt === latest.createdAt && take.number > latest.number)) latest = take;
      }
      return latest?.number ?? state.firstTakeNumber;
    }
    const trackName = (state, sources) => [state.descriptor.station?.name, label(state),
      state.descriptor.station && displayNumber(state,sources) ? `Take ${displayNumber(state,sources)}` : ""].filter(Boolean).join(" \u00b7 ");
    const cloudSinger = item => ({key:`cloud:${item.owner}`,name:item.name,date:item.rehearsalDate || null});
    function reviewCandidates() {
      const local = shown.flatMap(key => {
        const track=viewFor(key), person=stations.trackSinger(track.state,track.sources);
        return person?.id && track.state.segments.length ? [{id:layerId(track.state),key,
          singer:{key:`station:${person.id}`,name:person.name,stage:track.state.descriptor.station?.stage},
          updatedAt:track.state.editedAt || track.state.updatedAt || track.state.createdAt}] : [];
      });
      return local.concat((cloud?.entries() || []).filter(item=>item.owner).map(item=>({id:cloud.itemId(item),item,
        singer:cloudSinger(item),updatedAt:reviewDates(item).updatedAt})))
        .map(candidate=>({...candidate,singer:{...candidate.singer,directoryId:stations.singerId(candidate.singer.name)}}));
    }
    function cancelFollow() { followRequest=null; }
    function captureReviewSinger() {
      if (reviewIntent?.revision === adapter.selectionRevision()) return reviewIntent.singer;
      if (followRequest) return followRequest.singer;
      return reviewCandidates().find(candidate=>candidate.id === adapter.selected())?.singer || null;
    }
    function followSinger(singer) {
      if (!singer?.key || !singer.name) return;
      autoReview=null;reviewIntent=null;
      adapter.clear();
      followRequest={singer,selection:ready ? adapter.selectionRevision() : null,loading:false};
      render();
    }
    async function followReadySinger() {
      const request=followRequest;
      if (!request || request.loading || !ready || recording || busy || !adapter.active()) return;
      request.selection ??= adapter.selectionRevision();
      if (request.selection !== adapter.selectionRevision()) { cancelFollow(); return; }
      const candidate=matchingSinger(reviewCandidates(),request.singer);
      if (!candidate) return;
      request.loading=true;
      try {
        const review=candidate.item ? await cloud.prepare(candidate.item) : await prepare(viewFor(candidate.key));
        if (followRequest !== request || !adapter.active() || request.selection !== adapter.selectionRevision()) return;
        followRequest=null;
        adapter.revealReview();
        adapter.focusPart(review.ref);noteExplicitSelection();adapter.review(review,true);
        revealReviewId=candidate.id;
      } catch (e) { if (followRequest === request && e.name !== "AbortError") error(e); }
      finally { if (followRequest === request) followRequest=null;render(); }
    }
    document.addEventListener("melete:capture-review",event=>{event.detail.singer=captureReviewSinger();});
    document.addEventListener("melete:review-singer",event=>followSinger(event.detail));
    document.addEventListener("melete:deactivate",()=>{cancelFollow();reviewIntent=null;});
    function statsFor(track) {
      if (!statsCache.has(track.state)) statsCache.set(track.state, model.stats(track.state, track.sources));
      return statsCache.get(track.state);
    }
    function metrics(row, score, changes, values = root.MeleteTakeControls.metricValues(score)) {
      const fmt = value => Number.isFinite(value) ? value.toFixed(1) : "\u2014";
      const controls = root.MeleteTakeControls;
      for (const [name, value] of Object.entries(values)) {
        const cell = row.querySelector(`.comp-${name}`), change = changes?.[name];
        cell.classList.add("take-metric");
        cell.textContent = fmt(value);
        cell.dataset.direction = change?.direction || "";
        cell.dataset.change = change ? change.improved ? "better" : "worse" : "";
        cell.title = `${controls.metricLabels[name]}: ${Number.isFinite(value) ? value.toFixed(3) : "unavailable"}.${change ? ` ${change.description}` : ""}`;
        cell.parentElement.title = cell.title;
      }
      row.querySelector(".comp-review").setAttribute("aria-description",
        Object.values(changes || {}).map(change => change.description).join(" "));
    }
    function rowFor(key) {
      if (rows.has(key)) return rows.get(key);
      const row = byId("compRowTemplate").content.firstElementChild.cloneNode(true);
      row.dataset.compKey = key;
      row.querySelector(".comp-review").addEventListener("click", () => play(key, "review"));
      const credit = row.querySelector(".edit-take-singer");
      let singleClick;
      const editCredit=()=>{clearTimeout(singleClick); correctSinger(key);};
      credit.addEventListener("dblclick", editCredit);
      credit.addEventListener("click", e => {
        if (e.detail===0) { editCredit(); return; }
        if (e.detail!==1 || creditDialog.open) return;
        clearTimeout(singleClick);
        singleClick=setTimeout(()=>{if (credit.isConnected && !creditDialog.open && !row.querySelector(".comp-review").disabled) void play(key,"review");},450);
      });
      let lastTap=null;
      credit.addEventListener("pointerup",e=>{
        if (e.pointerType!=="touch") return;
        if (lastTap && e.timeStamp-lastTap.at<450 && Math.hypot(e.clientX-lastTap.x,e.clientY-lastTap.y)<12) {
          lastTap=null; editCredit();
        } else lastTap={at:e.timeStamp,x:e.clientX,y:e.clientY};
      });
      credit.addEventListener("keydown", e => { if (e.key === "F2") { e.preventDefault(); correctSinger(key); } });
      adapter.hearControl(row.querySelector(".take-hear"), () => layerId(tracks.get(key).state), () => play(key, "hear"));
      row.querySelector(".take-download").addEventListener("click", () => play(key, "download"));
      row.querySelector(".take-upload").addEventListener("click", () => {
        cloudKey = key; makeCloud()?.uploadTrack();
      });
      row.querySelector(".take-delete").addEventListener("click", () => removeTrack(key));
      rows.set(key, row);
      return row;
    }
    function cloudRecord(item) {
      const id = cloud.itemId(item), review = cloud.loaded(id), score = cloud.score(id);
      const segments = review?.timelineSegments || item.segments;
      const numbers = item.segments?.map(s => s[2]).filter(Number.isFinite) || [];
      return {part:item.label, singer:item.name, number:numbers.length ? Math.min(...numbers) : null,
        ...reviewDates(item), segmentCount:segments?.length ?? null,
        metrics:score ? root.MeleteTakeControls.metricValues(score)
          : {tracked:item.tracked, mean:item.mean, median:item.median, within:item.within ?? null}};
    }
    function cloudRow(item) {
      const id = cloud.itemId(item);
      if (!cloudRows.has(id)) {
        const row = byId("compRowTemplate").content.firstElementChild.cloneNode(true);
        row.dataset.cloudId = id;
        row.dataset.recordingSource = "cloud";
        row.querySelector(".comp-review").onclick = () => {void playCloud(id,"review");};
        adapter.hearControl(row.querySelector(".take-hear"), () => id, () => {void playCloud(id,"hear");});
        row.querySelector(".take-download").onclick = () => {void playCloud(id,"download");};
        row.querySelector(".take-delete").onclick = () => {void playCloud(id,"withdraw");};
        cloudRows.set(id,row);
      }
      const row = cloudRows.get(id), record = cloudRecord(item), review = row.querySelector(".comp-review");
      const name = `${item.name}: ${item.label}`, selected = adapter.rowSelected(id), audible = adapter.audible(id);
      const loading = cloud.loading(id), loaded = cloud.loaded(id);
      row.classList.toggle("is-selected",selected);
      review.setAttribute("aria-pressed",String(selected));
      review.setAttribute("aria-label",`${selected ? "Deselect" : "Review"} ${name}`);
      review.setAttribute("aria-busy",String(loading));
      review.disabled = recording && !selected;
      const copy = cloud.cached(item) ? "Saved on this device. " : "";
      review.title = `${item.rehearsalDate ? "Rehearsal " + item.rehearsalDate : "Submitted comp"}. ${copy}Click to toggle playback and contour.`;
      for (const field of ["number","singer","part"]) row.querySelector(`.take-${field}`).textContent = record[field] ?? "\u2014";
      row.querySelector(".take-segments").textContent = record.segmentCount ?? "\u2014";
      row.style.setProperty("--take-part-color", (loaded
        ? adapter.trackPaint(loaded.ref.part,loaded.ref.line ?? null)
        : adapter.trackLabelPaint(item.label)) || "var(--ink)");
      root.MeleteTakeControls.showDates(row,record);
      metrics(row,null,null,record.metrics);
      if (!cloud.score(id) && Number.isFinite(record.metrics.tracked))
        row.querySelector(".comp-tracked").parentElement.title = "Saved upload summary. Open the mean to recalculate Tracked from the contour.";
      root.MeleteTakeControls.distributionButton(row, name, () => cloud.measurements(item));
      adapter.octaveControl(row.querySelector(".take-octave"),id,name);
      const hear = row.querySelector(".take-hear");
      hear.setAttribute("aria-pressed",String(audible));
      hear.setAttribute("aria-busy",String(adapter.loading(id) || loading));
      hear.setAttribute("aria-label",`${audible ? "Mute" : "Hear"} ${name}`);
      hear.title = `${audible ? "Mute" : "Hear"} ${name}. Hold to isolate; hold again to hear everyone.`;
      const download = row.querySelector(".take-download"), remove = row.querySelector(".take-delete");
      download.disabled = loading || recording;
      download.title = `Download ${name} as WAV`; download.setAttribute("aria-label",download.title);
      remove.hidden = !cloud.canWithdraw(item); remove.disabled = loading || recording;
      remove.title = "Withdraw this submission. Local recordings are kept.";
      remove.dataset.deleteToken = id;
      if (!remove.classList.contains("is-delete-armed")) remove.setAttribute("aria-label",`Withdraw ${name}`);
      return row;
    }
    async function playCloud(id, mode) {
      adapter.cancelHearBatch();
      const item = cloud?.entries().find(i => cloud.itemId(i) === id);
      if (!item) return;
      if (mode === "hear") return adapter.toggleHear(id, () => cloud.prepare(item));
      const selection = mode === "review" ? ++cloudSelection : null;
      if (mode === "review") {
        cancelFollow();reviewIntent=null;
        autoReview = null;
        if (adapter.rowSelected(id)) {adapter.clear(); return;}
      }
      if (recording) return;
      const revision = adapter.selectionRevision();
      const intent=mode === "review" ? {singer:cloudSinger(item),revision} : null;
      if (intent) reviewIntent=intent;
      try {
        if (mode === "withdraw") {await cloud.withdraw(item); return;}
        const ready = await cloud.prepare(item,mode === "download");
        if (mode === "download" || selection !== cloudSelection || revision !== adapter.selectionRevision()) return;
        adapter.focusPart(ready.ref); noteExplicitSelection();
        adapter.review(ready,true);
      } catch (e) {if (e.name !== "AbortError") error(e);}
      finally {if(reviewIntent===intent)reviewIntent=null;render();}
    }
    function fill(row, track) {
      const {state, sources} = track, id = layerId(state), name = `${trackName(state,sources)} track`, named = state.descriptor.station;
      // Publication identity survives an offline/cached copy of the audio.
      row.dataset.recordingSource = locked(track) ? "cloud" : "local";
      const performer=stations.trackSinger(state,sources);
      const selected = adapter.rowSelected(id), audible = adapter.audible(id), loading = preparing.has(state.key);
      const empty = !state.segments.length, isArmed = state.key === armed;
      const preparingTake = isArmed && empty;
      row.classList.toggle("is-new",preparingTake);
      const review = row.querySelector(".comp-review");
      row.classList.toggle("is-selected", selected);
      row.classList.toggle("is-armed", isArmed);
      row.classList.toggle("is-recording", isArmed && recording);
      review.setAttribute("aria-pressed", String(selected));
      review.setAttribute("aria-label", empty ? `New take for ${name}, 0% tracked` : `${selected ? "Deselect" : "Review"} ${name}`);
      review.setAttribute("aria-busy", String(loading));
      review.disabled = !selected && !loading && (busy || recording || empty);
      const ids = [...new Set(state.segments.map(s => s.takeId))];
      const numbers = ids.map(takeId => sources.get(takeId)?.number).filter(Boolean).sort((a, b) => a - b);
      const number = displayNumber(state,sources), cell = row.querySelector(".take-number");
      cell.textContent = empty && (state.track || preparingTake) ? "New" : String(number ?? "\u2014");
      const passes = [...new Set([...(state.processed || []), ...ids])].map(id => sources.get(id))
        .filter(t => t?.number && t.frames > 0).sort((a,b) => b.createdAt-a.createdAt || b.number-a.number);
      cell.title = passes.map(t => [`Take ${t.number}`,new Date(t.createdAt).toLocaleString(),stations.backingLabel(t.backing),
        ids.includes(t.id)?"in comp":""].filter(Boolean).join(" · ")).join("\n");
      const singer = row.querySelector(".take-singer");
      singer.textContent = performer?.name || "\u2014";
      singer.title = performer ? [performer.name, performer.voice].filter(Boolean).join(", ") : "";
      row.querySelector(".take-part").textContent = label(state);
      row.style.setProperty("--take-part-color",adapter.trackPaint(state.descriptor.reference.part,state.descriptor.reference.line ?? null));
      const credit=row.querySelector(".edit-take-singer");
      credit.hidden=!station.enabled || locked(track);
      credit.disabled=busy || recording;
      credit.title=`${performer?.name || ""} · ${label(state)}. Double-click to change singer.`;
      credit.setAttribute("aria-label",`Change singer for ${name}`);
      row.querySelector(".take-segments").textContent = empty ? "\u2014" : String(statsFor(track).segmentCount);
      root.MeleteTakeControls.showDates(row, empty ? null : root.MeleteTakeControls.trackDates(state, sources));
      let summary = `${state.descriptor.label}: ${isArmed ? "new recordings replace the phrases they sing" : "hold this part in See to practise it"}.`;
      try {
        const s = statsFor(track);
        metrics(row, s, metricChanges.get(state.key));
        if (empty) row.querySelector(".comp-tracked").textContent = "0%";
        review.dataset.completion = String(s.completion);
        if (!empty) {
          summary += ` ${(s.completion * 100).toFixed(1)}% of written singing filled from ${numbers.length === 1 ? `take ${numbers[0]}` : `takes ${numbers.join(", ")}`}. ${pitch.restLabel(s)}`;
        }
      } catch (e) { metrics(row, null); summary = e.message; }
      const takeLabel = [number, performer?.name, label(state)].filter(v => v != null).join(" · ");
      root.MeleteTakeControls.distributionButton(row, "Take " + takeLabel,
        empty ? null : () => ({ref:state.descriptor.reference, frames:track.frames}));
      const version=state.publication?.kind;
      const origin=version==="local-variant" ? "Local edit of a submitted recording." : version==="archived-sources" ? "Archived sources." : "Published recording.";
      review.title = preparingTake ? "The next recording goes into this take." : `${locked(track) ? origin+" Read-only. " : ""}${summary} Click to toggle playback and contour.`;
      adapter.octaveControl(row.querySelector(".take-octave"), empty ? null : id, name);
      const hear = row.querySelector(".take-hear");
      hear.disabled = empty || busy && !audible;
      hear.setAttribute("aria-pressed", String(audible));
      hear.setAttribute("aria-busy", String(adapter.loading(id) || loading));
      hear.title = `${audible ? "Mute" : "Hear"} ${name}. Hold to isolate; when all are muted or only this track is audible, hold to hear everyone.`;
      hear.setAttribute("aria-label", `${audible ? "Mute" : "Hear"} ${name}`);
      const download = row.querySelector(".take-download");
      download.disabled = busy || recording || empty;
      download.title = `Download ${name} as WAV`;
      download.setAttribute("aria-label", download.title);
      const remove = row.querySelector(".take-delete");
      remove.hidden=locked(track);
      remove.disabled = busy || recording || empty && !state.track;
      remove.title = `Remove ${name}. Click twice; Undo is available.`;
      if (!remove.classList.contains("is-delete-armed")) remove.setAttribute("aria-label", `Remove ${name}`);
      remove.dataset.deleteToken = `${state.key}:${state.revision}`;
      const upload = row.querySelector(".take-upload");
      // Named singers cannot be submitted under the operator's Google identity.
      upload.hidden = Boolean(named) || empty || locked(track) || root.MeleteCloud.localOnly(state)
        || !adapter.cloudConfig?.api || !/^https?:$/.test(new URL(document.baseURI).protocol);
      upload.disabled = upload.hidden || busy || recording;
      upload.title = "Submit this comp for review under your Google name";
      upload.setAttribute("aria-label",`Upload ${name} for review`);
    }
    let lastRemoved = null, inlineUndo = null;
    function deletedTrackRow() {
      const edit = history.past.at(-1);
      const stored = edit && saved.find(state => state.key === edit.key);
      if (!edit || edit.after.track || edit.after.segments.length ||
          !(edit.before.track || edit.before.segments.length) || shown.includes(edit.key) ||
          !stored || !matchesClock(stored.descriptor.reference)) {
        inlineUndo?.row.remove(); inlineUndo = null;
        return null;
      }
      if (inlineUndo?.revision !== history.revision) {
        inlineUndo?.row.remove(); inlineUndo = null;
        const revision = history.revision;
        // Undo is a history entry, not a playable comp. Reopening the table
        // must not need a contour or source audio to position its placeholder.
        const record = lastRemoved?.key === edit.key && lastRemoved.revision === revision - 1
          ? lastRemoved.record : sortMetadata({...stored,...edit.before,editedAt:null}, datedSources);
        const row = document.createElement("div");
        row.className = "take-row"; row.dataset.deletedComp = edit.key;
        row.dataset.recordingSource = "local";
        inlineUndo = {revision, row, record, restore:() => stepHistory("undo", revision)};
      }
      const {row,record,restore} = inlineUndo;
      root.MeleteTakeControls.deletionRow(row, record.number == null ? edit.label+" track" : "take "+record.number,
        restore, busy || recording);
      return {deleted:row,record};
    }
    function render() {
      const container = byId("compRows");
      const scroll = byId("takePanel").querySelector(".take-review");
      const top = scroll.scrollTop, left = scroll.scrollLeft;
      const shared = cloud?.entries() || [], cloudIds = new Set(shared.map(item => cloud.itemId(item)));
      for (const [id,row] of cloudRows) if (!cloudIds.has(id)) {
        adapter.releaseOctave(row.querySelector(".take-octave")); row.remove(); cloudRows.delete(id);
      }
      for (const [key, row] of rows) {
        if (shown.includes(key)) continue;
        adapter.releaseOctave(row.querySelector(".take-octave"));
        row.remove(); rows.delete(key);
      }
      const fresh = key => key === armed && !viewFor(key).state.segments.length;
      const deleted = deletedTrackRow();
      const sorted = [...shown.map(key => ({key,fresh:Boolean(fresh(key)),record:sortRecord(viewFor(key))})),
        ...shared.map(item => ({item,fresh:false,record:cloudRecord(item)})), ...sourceRows, ...(deleted ? [deleted] : [])]
        .sort((a,b) => Number(!!b.fresh)-Number(!!a.fresh) || pitch.compareTakes(a.record,b.record,adapter.sort()));
      const individual=new Map([...container.querySelectorAll(":scope > .take-row[data-take-id]")].map(row=>[row.dataset.takeId,row]));
      sorted.forEach(({key,item,source,deleted}, index) => {
        const row = deleted || (source ? individual.get(source) : item ? cloudRow(item) : rowFor(key));
        if (!row) return;
        if (container.children[index] !== row) container.insertBefore(row, container.children[index] || null);
        if (key) fill(row, viewFor(key));
      });
      const add = byId("addTrack"), current = armed && tracks.get(armed);
      add.disabled = busy || recording;
      add.title = current ? `New take for ${trackName(current.state,current.sources)}` : "Choose a part for a new take";
      add.setAttribute("aria-label", add.title);
      for (const [direction, entries, shortcut] of [["undo", history.past, "Cmd/Ctrl+Z"], ["redo", history.future, "Cmd/Ctrl+Shift+Z"]]) {
        const button = byId(`${direction}Comp`), edit = entries.at(-1);
        const name = direction === "undo" ? "Undo" : "Redo";
        button.disabled = busy || recording || !edit;
        button.setAttribute("aria-label", edit ? `${name} ${edit.label} change` : `${name} track change`);
        button.title = `${button.getAttribute("aria-label")} (${shortcut}); ${entries.length} edit${entries.length === 1 ? "" : "s"}. Up to 20 edits, 128 MiB of extra history audio across songs.`;
      }
      const singers=saved.flatMap(s=>stations.trackSinger(s,tracks.get(s.key)?.sources) || []);
      byId("compView").classList.toggle("has-singers", station.render({disabled: busy || recording,compareBackings:adapter.compareBackings?.(),
        named: singers.length>0, singers, reviewing:captureReviewSinger()}) || shared.length>0 || sourceRows.some(item=>item.record.singer));
      byId("stationExport").disabled = busy || recording;
      byId('stationTakeLog').hidden = !station.enabled;
      const configured = Boolean(adapter.cloudConfig?.api) && /^https?:$/.test(new URL(document.baseURI).protocol);
      byId("openCloudLibrary").hidden=!configured;
      if (configured) makeCloud();
      const table = byId("takePanel").querySelector(".take-review");
      table.style.setProperty("--take-actions-width", configured && container.querySelector(".take-upload:not([hidden])") ? "80px" : "54px");
      root.MeleteTakeControls.fitTable(table);
      scroll.scrollTop = top; scroll.scrollLeft = left;
      if (revealAddedTrack && rows.get(revealAddedTrack)?.getClientRects().length && fresh(revealAddedTrack)) {
        scroll.scrollTop = 0; scroll.scrollLeft = 0;
        revealAddedTrack = null;
      }
      if (revealReviewId) {
        const row=cloudRows.get(revealReviewId) || [...rows.values()].find(row=>`comp:${row.dataset.compKey}`===revealReviewId);
        if (row?.getClientRects().length) {
          const box=row.getBoundingClientRect(),pane=scroll.getBoundingClientRect();
          scroll.scrollTop=Math.max(0,top+box.top-pane.top-byId("compView").querySelector(".comp-columns").offsetHeight);
          scroll.scrollLeft=0;
        }
        revealReviewId=null;
      }
      if (revealSinger && rows.get(armed)?.getClientRects().length && tracks.get(armed).state.descriptor.station?.id === station.current()?.id && station.current()) {
        const box=rows.get(armed).getBoundingClientRect(), pane=scroll.getBoundingClientRect();
        scroll.scrollTop=fresh(armed) ? 0 : Math.max(0,top+box.top-pane.top-byId("compView").querySelector(".comp-columns").offsetHeight);
        scroll.scrollLeft=0; revealSinger=false;
      }
      if (followRequest) queueMicrotask(followReadySinger);
    }
    function sortMetadata(state, sources) {
      return {...root.MeleteTakeControls.trackDates(state, sources), number: displayNumber(state,sources) ?? null,
        part: label(state), singer: stations.trackSinger(state,sources)?.name || null};
    }
    function sortRecord(track) {
      const score = statsFor(track);
      return {...sortMetadata(track.state, track.sources), segmentCount: score.segmentCount, pitchScore: score};
    }
    // A recording's descriptor follows the part, divisi line and speed chosen
    // under Practice; saved tracks at other speeds stay with that speed.
    function targets(current, takes) {
      const result = new Map(current ? [[model.key(current), current]] : []);
      for (const s of saved) {
        const r = s.descriptor.reference;
        if(!matchesClock(r))continue;
        if (!(s.segments.length || s.track) || current && r.rate !== current.reference.rate) continue;
        if (s.publication) {result.set(s.key,s.descriptor);continue;}
        const base = adapter.descriptor(r.part, r.line ?? null);
        const d = base && {...base, ...(s.descriptor.slot ? {slot:s.descriptor.slot, layerNumber:s.descriptor.layerNumber} : {}),
          ...(s.descriptor.station ? {station:s.descriptor.station} : {})};
        if (d && d.reference.rate === r.rate) result.set(model.key(d), d);
      }
      // A named pass may finish scoring after the picker has moved on, or
      // after a reload. Recover its destination from the capture, not the UI.
      const seen = new Set();
      for (const take of takes) {
        const named = take.station, r = take.pitchReference;
        if (!r || !matchesClock(r) || !take.complete || !take.finalized) continue;
        if (named ? !stations.stageLabel(named.stage) : !take.trackSlot?.startsWith("take@")) continue;
        const source = JSON.stringify([take.trackSlot, r.part, r.line, r.rate]);
        if (seen.has(source)) continue;
        const base = adapter.descriptor(r.part, r.line ?? null);
        if (!base || base.reference.rate !== r.rate) continue;
        const d = named ? stations.descriptor(base, named, named.stage) : {...base, slot:take.trackSlot};
        if (named && d.slot !== take.trackSlot) {
          if (!take.trackSlot?.startsWith(d.slot+":")) continue;
          d.slot=take.trackSlot;
        }
        seen.add(source);
        const key = model.key(d);
        if (!result.has(key)) result.set(key, d);
      }
      return result;
    }
    async function reconcile() {
      await publicationsReady;
      saved = await adapter.store.comps(adapter.song());
      history = await adapter.store.compHistory(adapter.song());
      const takes = adapter.takes();
      datedSources = new Map(takes.map(t => [t.id,t]));
      recentPerformances = model.currentPerformances(saved.filter(s=>matchesClock(s.descriptor.reference)), datedSources, rehearsalDay, dayOf);
      const request = autoReview;
      if (request?.initial) {
        if (request !== autoReview) { dirty = true; return; }
        request.initial = false;
        const chosen = currentDescriptor();
        request.key = chosen ? model.key(chosen) : null;
      }
      const current = currentDescriptor();
      const stamp = JSON.stringify([[...targets(current, takes).keys()], saved.map(s => [s.key, s.revision]),
        practiceIdentity, current && model.key(current), recording,
        takes.map(t => [t.id, t.frames, t.finalized, t.deleteAfter, t.restAudioVersion, t.updatedAt,
          t.pitchContour?.analysisVersion, t.pitchScore?.meanAbsCents,t.performer?.id,t.playbackAdvance,t.pitchReference?.latency])]);
      if (signature === stamp && !checkSingerRoute) { render(); return; }
      if (checkSingerRoute && !recording && !busy) {
        checkSingerRoute=false;
        if (station.verifyStage()) {
          signature=""; dirty=true;
          const d=currentDescriptor();
          if (autoReview) autoReview.key=d ? model.key(d) : null;
          return;
        }
      }
      const wanted = targets(current, takes), next = new Map(), replaced = [], silent = [];
      let stored = saved;
      for (const [key, descriptor] of wanted) {
        const existing = stored.find(s => s.key === key);
        const publishedSources=new Set(existing?.publication ? existing.segments.map(s=>s.takeId) : []);
        const eligible = new Map(takes.filter(t => publishedSources.has(t.id) || model.eligible(t, descriptor)).map(t => [t.id, t]));
        const inputKey = state => JSON.stringify([key, state?.revision || 0, [...eligible.values()].map(sourceVersion)]);
        const cached = tracks.get(key);
        if (cached?.inputKey === inputKey(existing)) { next.set(key, cached); continue; }
        const before = JSON.stringify(existing || model.empty(descriptor));
        const result = await model.reconcileAsync(descriptor, stored.filter(s=>(s.descriptor.reference.scoreClock??null)===(descriptor.reference.scoreClock??null)), eligible);
        let state = result.state;
        replaced.push(...result.replaced.map(id => ({key, take:eligible.get(id)})));
        silent.push(...result.silent.map(id => eligible.get(id)));
        if (JSON.stringify(state) !== before) {
          state = await adapter.store.saveComp(state, state.revision,
            {history: Boolean(result.edits.length), steps: result.edits});
          stored = [...stored.filter(s => s.key !== key), state];
        }
        statsCache.set(state, result.score);
        next.set(key, {state, sources: eligible, frames: result.frames, score: result.score, inputKey: inputKey(state)});
      }
      saved = stored;
      history = await adapter.store.compHistory(adapter.song());
      const budgetStamp = JSON.stringify([history.revision, saved.map(s => [s.key, s.revision])]);
      if (!adapter.audition?.() && budgetStamp !== historyBudgetStamp) {
        const cleanup = await adapter.store.pruneCompHistory(undefined,station.protectsAudio);
        if (cleanup.removed.length) { adapter.evicted?.(cleanup.removed); dirty = true; }
        history = await adapter.store.compHistory(adapter.song());
        historyBudgetStamp = JSON.stringify([history.revision, saved.map(s => [s.key, s.revision])]);
      }
      // Recording waits: its source is still growing and the writes must not stall.
      const audioStamp = JSON.stringify([history.revision, saved.map(s => [s.key, s.revision])]);
      const keepOriginals=station.protectsAudio(adapter.song());
      if (!adapter.audition?.() && !keepOriginals && !recording && audioStamp !== usedAudioStamp) {
        usedAudioStamp = audioStamp;
        // Housekeeping: a failed cleanup is reported but never stops the tracks updating.
        const trimmed = await adapter.store.trimAudio(adapter.song(), (records, comps, edits) =>
          model.usedAudio(comps, records.map(adapter.timed), edits)).catch(failure => { error(failure); return []; });
        if (trimmed.length) adapter.trimmed(trimmed);
      }
      const latest = currentDescriptor();
      if ((latest && model.key(latest)) !== (current && model.key(current))) { dirty = true; return; }
      const updates = [];
      for (const [key, track] of next) {
        track.state = stored.find(s => s.key === key) || track.state;
        statsCache.set(track.state, track.score);
        const previous = tracks.get(key), controls = root.MeleteTakeControls;
        if (!previous) { metricChanges.delete(key); continue; }
        const before = statsFor(previous), after = statsFor(track);
        if (before.scoringVersion !== after.scoringVersion || before.version !== after.version) metricChanges.delete(key);
        else if (audioKey(previous.state,previous.sources) !== audioKey(track.state,track.sources)) {
          metricChanges.set(key, controls.metricDeltas(before, after));
        } else if (JSON.stringify(controls.metricValues(before)) !== JSON.stringify(controls.metricValues(after))) {
          // Rescoring identical audio is not a singing improvement.
          metricChanges.delete(key);
        }
      }
      tracks = next;
      armed = current ? model.key(current) : null;
      const grouped = model.singerTracks(tracks, t => stations.trackSinger(t.state,t.sources), armed, dayOf);
      for (const [key, old] of views) {
        const nextView=grouped.views.get(key);
        if (nextView && audioKey(nextView.state,nextView.sources) === audioKey(old.state,old.sources)) continue;
        preparing.get(key)?.controller.abort(); prepared.delete(key);
        if (nextView?.state.segments.length) updates.push(key);
        else {
          const id = layerId(old.state);
          adapter.mute(id);
          if (adapter.selected() === id) {
            // A named singer's combined review can hand its key to the new empty draft.
            if (nextView?.state.track && key === armed) adapter.selectDraft(id);
            else adapter.clear();
          }
        }
      }
      views=grouped.views; viewOwners=grouped.owners;
      const preparingPart = current && (requestedPractice === practiceTarget(current) || [...views.values()].some(t =>
        t.state.segments.length && model.performanceScope(t.state.descriptor) === model.performanceScope(current)));
      const display = [...views.values()].filter(t => t.state.segments.length || t.state.track || (preparingPart && t.state.key === armed));
      compVoices=new Set([...display.filter(t=>t.state.segments.length).map(t=>singerVoice(stations.trackSinger(t.state,t.sources),t.state.descriptor.reference)),
        ...saved.filter(s=>s.processed?.length).map(s=>singerVoice(s.descriptor.station,s.descriptor.reference))].filter(Boolean));
      shown = display.sort((a, b) => a.state.descriptor.reference.part - b.state.descriptor.reference.part
        || (a.state.descriptor.reference.line ?? -1) - (b.state.descriptor.reference.line ?? -1)).map(t => t.state.key);
      const historyIds = root.MeleteRecording.historySources(history);
      used = new Set([...saved.flatMap(model.protectedIds), ...historyIds]);
      garbage = new Set(adapter.audition?.() || keepOriginals ? [] : model.discardable(saved, takes, historyIds));
      ready = true;
      signature = stamp;
      render();
      const last = replaced.at(-1);
      const armedTrack = viewFor(armed);
      if (!recording && armedTrack && adapter.pendingRecording?.(armed, armedTrack.state.processed)) {
        if (armedTrack.state.segments.length) {
          adapter.patchReview(visualReview(armedTrack), true);
          if (!updates.includes(armed)) updates.push(armed);
        } else adapter.captureSettled?.();
      }
      for (const key of updates) {
        const track = viewFor(key), id = layerId(track.state);
        adapter.patchReview(visualReview(track), false);
        if (adapter.selected() === id || adapter.audible(id)) refreshAudio(track);
      }
      if (autoReview && !recording && !busy) {
        const {key, selection} = autoReview; autoReview = null;
        const track = viewFor(key), singer = station.current();
        const reviewAllowed = !station.needsSinger() && (!singer || track && stations.playbackSingerId(track.state,track.sources)===singer.id);
        if (reviewAllowed && selection === adapter.selectionRevision() && track && adapter.selected() !== layerId(track.state)) {
          if (track.state.segments.length) await play(key, "review", selection);
          else if ((track.state.track || preparingPart) && key === armed) {
            revealAddedTrack = key;
            adapter.selectDraft(layerId(track.state));
          }
        }
      }
      // Track membership decides which takes the loose list shows.
      const membership = JSON.stringify([[...used], [...garbage],
        [...tracks.values()].map(t => [t.state.key, t.state.processed, t.state.freshAt]),[...compVoices]]);
      if (membership !== listed) { listed = membership; adapter.relist(); }
      if (replaced.length || silent.length) adapter.changed();
      if (last && !recording) {
        const track = tracks.get(last.key), passage = model.segment(last.take), rate = track.state.descriptor.reference.rate;
        adapter.toast(`${trackName(track.state,track.sources)} track: take ${last.take.number} replaced ${adapter.address(adapter.tick(passage.from * rate))}\u2013${adapter.address(adapter.tick(passage.to * rate))}`,
          "", () => stepHistory("undo"));
      } else if (silent.length && !recording) {
        adapter.captureSettled?.();
        adapter.toast(`No singing detected in take ${silent.at(-1).number}; the track was not changed.`, "error");
      }
      if (garbage.size && !recording && !busy) {
        const deleted = await adapter.discard([...garbage]);
        if (deleted.length) { deleted.forEach(id => garbage.delete(id)); dirty = true; }
      }
      // A landed Start take moves on, so the next recording keeps the baseline.
      if (current?.station?.stage === "start" && replaced.some(({key}) => key === armed)) landedStartSlot = current.slot;
      if (landedStartSlot && !recording) {
        if (station.advance(landedStartSlot)) { signature = ""; dirty = true; }
        landedStartSlot = null;
      }
      if (!cloud) {
        try { if (localStorage.getItem("melete:cloud:enabled") === "true" || localStorage.getItem('melete:cloud:visited') === 'true') void makeCloud()?.resume(); } catch {}
      }
      cloud?.changed();
    }
    async function refresh({active = false, force = false} = {}) {
      if (!recording || !active) {
        const today = dayOf();
        if (today !== rehearsalDay) {
          rehearsalDay = today;
          recentPerformances.clear();
          requestedPractice = practiceTarget(adapter.descriptor());
          practiceIdentity = null;
          adapter.clearSingerMix();
        }
      }
      recording = active;
      // The station picker can restore before IndexedDB has loaded the sources.
      // loadTakeLibrary schedules another refresh once that snapshot is ready.
      if (adapter.libraryReady?.() === false) return;
      const base = adapter.descriptor(), nextIdentity = base && JSON.stringify([identity(base), base.reference.rate]);
      if (nextIdentity !== practiceIdentity) {
        practiceIdentity = nextIdentity;
        checkSingerRoute=Boolean(station.current());
        // Clear the old part synchronously. Storage/audio work must never
        // override a later explicit selection while it is still loading.
        adapter.clear();
        autoReview = followRequest ? null : {initial: true, selection: adapter.selectionRevision(), key: null};
        signature = "";
      }
      if (force) signature = "";
      dirty = true;
      if (pending) return pending;
      pending = (async () => {
        while (dirty) { dirty = false; await reconcile(); }
      })().catch(error).finally(() => { pending = null; });
      return pending;
    }
    async function save(key, fn) {
      const track = tracks.get(key);
      if (!track) return;
      const next = fn(track.state);
      model.validate(next, track.sources);
      const result = await adapter.store.saveComp(next);
      saved = [...saved.filter(s => s.key !== key), result];
      if (audioKey(result) !== audioKey(track.state)) {
        prepared.delete(key);
        adapter.mute(layerId(result));
        if (adapter.selected() === layerId(result)) adapter.clear();
      }
      signature = "";
      adapter.changed();
      if (key === armed) cloud?.changed();
      return result;
    }
    async function edit(key, fn) {
      if (busy || recording || !tracks.has(key) || locked(tracks.get(key))) return;
      byId("takeActions").open = false;
      busy = true; render();
      try {
        await save(key, state => ({...fn(state), editedAt: Date.now()}));
      } catch (e) { error(e); }
      finally { busy = false; await refresh(); }
    }
    async function stepHistory(direction, revision) {
      if (pending) await pending;
      if (revision !== undefined && revision !== history.revision) return;
      if (busy || recording || !history[direction === "undo" ? "past" : "future"].length) return;
      busy = true; render();
      try {
        const result = await adapter.store.stepCompHistory(adapter.song(), direction, history.revision);
        if (result) {
          history = result.history;
          saved = await adapter.store.comps(adapter.song());
          signature = ""; autoReview = null;
          adapter.changed();
        }
      } catch (e) { error(e); }
      finally { busy = false; await refresh({force: true}); }
    }
    function removeTrack(key) {
      const track = viewFor(key);
      if (!track || busy || recording || locked(track)) return;
      const state = track.state;
      lastRemoved = {key, revision:history.revision, record:sortRecord(track)};
      if (track.members?.length) { void removeSingerComp(track); return; }
      if (state.segments.length) { void edit(key, model.remove); return; }
      void edit(key, s => ({...s, track: false}));
    }
    async function removeSingerComp(track) {
      busy=true; render();
      try {
        await adapter.store.removeCompGroup(track.members.map(t=>t.state),track.state,history.revision);
        signature=""; adapter.clear(); adapter.mute(layerId(track.state)); adapter.changed();
      } catch (e) { error(e); }
      finally { busy=false; await refresh({force:true}); }
    }
    async function addTrack() {
      if (busy || recording) return;
      if (!adapter.descriptor()) { adapter.choosePart([], addTrack); return; }
      busy = true;
      try {
        noteExplicitSelection();
        adapter.beginNewTrack();
        render();
        const selected = adapter.descriptor();
        pendingDraft = createDraft(station.descriptor(selected) || selected);
        await pendingDraft;
      } catch (e) { error(e); }
      finally { pendingDraft = null; busy = false; await refresh({force:true}); }
    }
    async function createDraft(base) {
      const target = practiceTarget(base);
      await refresh();
      if (!base || target !== practiceTarget(adapter.descriptor())) return;
      let descriptor = selectedDescriptor(base);
      let draft = tracks.get(model.key(descriptor))?.state;
      if (!(base.station && draft?.track && !draft.segments.length && !viewFor(draft.key)?.state.segments.length)) {
        const firstStage = base.station ? stations.descriptor(base,base.station,"start") : base;
        descriptor = model.performanceDescriptor(firstStage, "take@" + rehearsalDay + ":" + crypto.randomUUID());
        const siblings = [...tracks.values()].filter(t => model.performanceScope(t.state.descriptor) === model.performanceScope(base));
        descriptor.layerNumber = 1 + Math.max(0, ...siblings.filter(t=>t.state.track || t.state.segments.length).map(t=>t.state.descriptor.layerNumber || 1));
        draft = await adapter.store.saveComp({...model.empty(descriptor), track:true, createdAt:Date.now()});
        saved = [...saved.filter(s => s.key !== draft.key), draft];
      }
      if (target !== practiceTarget(adapter.descriptor())) return;
      selectPerformance(descriptor);
      if (base.station) station.verifyStage();
      revealAddedTrack = draft.key;
      noteExplicitSelection();
      adapter.selectDraft(layerId(draft));
      if (sourceFilter.value === "cloud") {
        sourceFilter.value = "all";
        sourceFilter.dispatchEvent(new Event("change"));
      }
      signature = "";
    }
    function visualReview(track) {
      const {state, sources} = track, rate = state.descriptor.reference.rate;
      const origin = Math.min(0, state.segments[0]?.from || 0);
      return {id: layerId(state), compLayers:(track.members || []).map(t=>layerId(t.state)),
        singerId:stations.playbackSingerId(state,sources), label: `${trackName(state,sources)} track`, ref: state.descriptor.reference,
        frames: track.frames.map(f => ({...f, start:f.start - origin, end:f.end - origin})),
        track: state.descriptor.reference.part, rate, origin, start: origin * rate,
        end: state.descriptor.reference.seconds * rate, latency: 0,
        ranges: state.segments.map(s => [s.from * rate, s.to * rate]),
        completion: statsFor(track).completion,
        timelineSegments: state.segments.map(s => ({from: s.from * rate, to: s.to * rate,
          label: `Take ${sources.get(s.takeId).number}`, takeId: s.takeId}))};
    }
    function refreshAudio(track) {
      // Publish the contour first. Decoding, splicing, WAV encoding and loudness
      // do not own table selection or block the next transport action.
      const job = preparing.get(track.state.key);
      if (job?.background && !job.controller.signal.aborted) return;
      const ownerRevision=singerRevision;
      void prepare(track).then(review => {if(ownerRevision===singerRevision)adapter.replaceAudio(review);}).catch(e => {
        if (e.name !== "AbortError") error(e);
      }).finally(render);
      const pending = preparing.get(track.state.key);
      if (pending) pending.background = true;
    }
    async function prepare(track) {
      track=viewFor(track.state.key);
      const {state, sources} = track, context = adapter.context(), cacheKey = `${audioKey(state,sources)}:${context.sampleRate}`;
      if (prepared.get(state.key)?.cacheKey === cacheKey) return {...prepared.get(state.key).review};
      const current = preparing.get(state.key);
      if (current?.cacheKey === cacheKey && !current.controller.signal.aborted) return {...await current.promise};
      current?.controller.abort();
      const takes = new Map(sources), controller = new AbortController();
      const job = {controller, cacheKey, promise: null};
      preparing.set(state.key, job); render();
      job.promise = (async () => {
        try {
          const audio = await root.MeleteCompAudio.prepare(context, state, takes, adapter.wav, controller.signal);
          controller.signal.throwIfAborted();
          const review = {...visualReview(track), ...audio,
            loudnessKey:JSON.stringify(["comp", state.key, cacheKey, root.MeleteTakeCleanup?.VERSION])};
          if (root.MeleteTakeLoudness) review.loudness = await root.MeleteTakeLoudness.track(audio.buffer, review.loudnessKey);
          controller.signal.throwIfAborted();
          const latest=viewFor(state.key);
          if (!latest || audioKey(latest.state,latest.sources) !== audioKey(state,sources)) throw new DOMException("Cancelled", "AbortError");
          prepared.set(state.key, {cacheKey, review});
          return review;
        } finally { if (preparing.get(state.key) === job) preparing.delete(state.key); }
      })();
      return {...await job.promise};
    }
    function noteExplicitSelection() {
      cancelFollow();reviewIntent=null;
      const base = adapter.descriptor();
      practiceIdentity = base && JSON.stringify([identity(base), base.reference.rate]);
      autoReview = null;
    }
    function practicePartChosen() {
      const base = adapter.descriptor();
      if (!base || station.needsSinger() || adapter.audition?.()) return;
      noteExplicitSelection();
      requestedPractice = practiceTarget(base);
      adapter.clearSingerMix();
      adapter.clear();
      if (sourceFilter.value === "cloud") {
        sourceFilter.value = "all";
        sourceFilter.dispatchEvent(new Event("change"));
      }
      checkSingerRoute = Boolean(station.current());
      autoReview = {initial:true, key:null, selection:adapter.selectionRevision()};
      void refresh({active:recording, force:true});
    }
    async function play(key, mode, expectedSelection = null) {
      adapter.cancelHearBatch();
      if (mode === "review" && expectedSelection === null) {autoReview = null;cancelFollow();reviewIntent=null;}
      const track = viewFor(key);
      if (!track) return;
      const {state} = track, id = layerId(state);
      if (mode === "hear" && state.segments.length) return adapter.toggleHear(id, () => prepare(track));
      if (mode === "review" && adapter.selected() === id) {
        if (adapter.rowSelected(id)) adapter.clear();
        else if (expectedSelection === null && !recording && !busy) {
          adapter.focusPart(state.descriptor.reference);
          noteExplicitSelection();
          adapter.inspectLoaded(id);
        }
        return;
      }
      if (preparing.has(key) && mode !== "download") { preparing.get(key).controller.abort(); return; }
      if (mode === "hear" && adapter.audible(id)) { adapter.mute(id); return; }
      if (!state.segments.length || recording && !["hear", "enable"].includes(mode) || busy) return;
      if (mode === "enable" && adapter.audible(id)) return;
      if (mode === "review") {
        if (expectedSelection === null) {
          // Explicit selection arms this exact dub; background auto-selection
          // must not pick a newer sibling while its audio is preparing.
          // The station adapter separates temporary review visibility from the singer's target.
          adapter.focusPart(state.descriptor.reference);
          noteExplicitSelection();
        }
        const current = adapter.descriptor();
        if (expectedSelection === null && !locked(track) && current && identity(current) === identity(state.descriptor)
          && (station.current()?.id ?? null) === (state.descriptor.station?.id ?? null)
          && model.performanceDate(state,datedSources,dayOf) === rehearsalDay) {
          selectPerformance(state.descriptor);
          if (!station.current()) armed = key;
          else checkSingerRoute = true;
        }
      }
      busy = true; render();
      const intent=mode === "review" ? {singer:reviewCandidates().find(candidate=>candidate.id===id)?.singer || null,
        revision:adapter.selectionRevision()} : null;
      if(intent)reviewIntent=intent;
      try {
        const ownerRevision=singerRevision, selection=adapter.selectionRevision();
        const ready = await prepare(track);
        if (mode!=='download' && ownerRevision!==singerRevision) return;
        if (mode==='review' && selection!==adapter.selectionRevision()) return;
        if (expectedSelection !== null && expectedSelection !== adapter.selectionRevision()) return;
        if (mode === "download") adapter.downloadBlob(ready.blob, `${state.song}-${trackName(state,track.sources)}-track.wav`);
        else if (["hear", "enable"].includes(mode)) adapter.hearReview(ready);
        else adapter.review(ready, expectedSelection === null);
      } catch (e) { if (e.name !== "AbortError") error(e); }
      finally { if(reviewIntent===intent)reviewIntent=null;busy = false; render(); }
    }
    function stageFor(singer) {
      const base = adapter.descriptor();
      if (!base) return "start";
      const first=selectedDescriptor(stations.descriptor(base,singer,"start"));
      const working=selectedDescriptor(stations.descriptor(base,singer,"scratchpad"));
      const ref=base.reference;
      const landing=adapter.takes().some(t=>t.station?.id===singer.id && t.trackSlot===first.slot && t.finalized && t.complete && !t.pitchScore && !t.deleteAfter
        && t.pitchReference?.part===ref.part && (t.pitchReference.line??null)===(ref.line??null) && t.pitchReference.rate===ref.rate);
      const firstKey=model.key(first), workingKey=model.key(working);
      return landing || saved.some(s => (s.key===firstKey || s.key===workingKey) && s.segments.length) ? "scratchpad" : "start";
    }
    function stationChanged(personChanged) {
      if(personChanged){singerRevision++;requestedPractice=null;adapter.clearSingerMix?.();}
      revealSinger = Boolean(station.current());
      checkSingerRoute = revealSinger;
      adapter.clear();
      adapter.practicePersonChanged?.(personChanged);
      autoReview = personChanged && !station.current() ? null :
        {initial: true, selection: adapter.selectionRevision(), key: null};
      void refresh({force: true});
    }
    const creditDialog=byId("takeSingerDialog"), creditInput=byId("takeSingerName");
    const logDialog=byId('stationLogDialog'), logStatus=byId('stationLogStatus');
    let logTakes=[];
    async function openSingerLog(ids=null) {
      if (!station.enabled || logDialog.open) return;
      try {
        await station.handoffReady();
        const takes=await adapter.store.list(adapter.song());
        logTakes=takes.filter(t=>!ids || ids.has(t.id)).sort((a,b)=>a.createdAt-b.createdAt || a.number-b.number);
        byId('stationLogNames').replaceChildren(...station.choices().map(person=>new Option(person.name)));
        const rows=logTakes.map((take,index)=>{
          const row=document.createElement('tr');
          let name=stations.sourceSinger(take)?.name || '';
          const time=new Date(take.createdAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
          const ref=take.pitchReference;
          const part=Number.isInteger(ref?.part)?adapter.trackLabel(ref.part,ref.line??null):take.part;
          for(const value of [time,take.number,part]) row.insertCell().textContent=value;
          const input=document.createElement('input');input.value=name;input.placeholder='Unassigned';
          input.setAttribute('list','stationLogNames');input.setAttribute('aria-label',`Singer for take ${take.number}`);
          const timing=document.createElement('input');timing.type='number';timing.min=-500;timing.max=500;timing.step=1;
          timing.value=String(stations.advanceMs(take));timing.setAttribute('aria-label',`Play take ${take.number} earlier in milliseconds`);
          const fit=root.MeleteLocalStationRoster?.timingFits?.[take.id];
          if(fit)timing.title=(fit.test?"Setup test. ":"")+"Historical score fit: "+fit.status+
            (fit.basis?" ("+fit.basis+")":"")+". Not measured device latency.";
          const save=document.createElement('button');save.type='button';save.textContent='Save';save.className='take-command';
          save.disabled=true;input.disabled=!take.finalized || Boolean(take.active) || stations.archived(take);
          timing.disabled=input.disabled;
          input.oninput=timing.oninput=()=>{save.disabled=!stations.directorySinger(station.choices(), input.value) || !timing.validity.valid || !Number.isInteger(timing.valueAsNumber)
            || input.value.trim()===name && timing.valueAsNumber===stations.advanceMs(logTakes[index]);};
          input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();if(!save.disabled)save.click();}};
          save.onclick=async()=>{
            const person=stations.directorySinger(station.choices(), input.value);if(!person)return;
            save.disabled=true;input.disabled=true;
            try {
              const updated=await adapter.store.creditTake(take.song,take.id,logTakes[index].performer?.id ?? null,person,timing.valueAsNumber,logTakes[index].playbackAdvanceMs);
              logTakes[index]=updated;station.rememberPerson(person);name=person.name;input.value=name;
              logStatus.textContent=`Saved ${person.name} for take ${take.number}.`;
              await adapter.reload();adapter.changed();signature='';void refresh({force:true});
            } catch(e){logStatus.textContent=e.message || String(e);save.disabled=false;}
            finally{input.disabled=false;}
          };
          row.insertCell().append(input);row.insertCell().append(timing);row.insertCell().append(save);return row;
        });
        byId('stationLogRows').replaceChildren(...rows);logStatus.textContent=rows.length?'':'No recordings saved for this song yet.';
        byId('stationLogDownload').disabled=!rows.length;
        if(!logDialog.open)logDialog.showModal();
      } catch(e){error(e);}
    }
    byId('stationTakeLog').onclick=()=>{byId('takeFieldMenu').hidePopover();void openSingerLog();};
    byId('stationLogClose').onclick=()=>logDialog.close();
    byId('stationLogDownload').onclick=()=>adapter.downloadBlob(new Blob([stations.takeLogCsv(logTakes)],{type:'text/csv'}),`${adapter.song()}-singer-log.csv`);
    function correctSinger(key) {
      const track=viewFor(key), state=track?.state, singer=track && stations.trackSinger(state,track.sources);
      if (!station.enabled || !state || locked(track) || recording || busy || creditDialog.open) return;
      if (!state.descriptor.station && state.segments.length && (!singer || state.segments.some(s=>!track.sources.get(s.takeId)?.performer))) {
        void openSingerLog(new Set(state.segments.map(s=>s.takeId)));return;
      }
      correcting={key,revision:state.revision,person:singer?.id ?? null,members:track.members?.map(t=>t.state)};
      byId("takeSingerPart").textContent=`${state.segments.length ? "Take "+displayNumber(state,track.sources) : "New take"} · ${label(state)}`;
      byId("takeSingerOptions").replaceChildren(...station.choices().map(person=>{
        const option=document.createElement("option"); option.value=person.name; option.label=stations.partCode(person.voice); return option;
      }));
      creditInput.value=singer?.name || ''; creditInput.setCustomValidity(""); creditDialog.showModal(); creditInput.select();
    }
    byId("takeSingerCancel").onclick=()=>creditDialog.close();
    creditDialog.addEventListener("close",()=>{correcting=null;});
    creditInput.oninput=()=>creditInput.setCustomValidity("");
    creditDialog.querySelector("form").onsubmit=async event=>{
      event.preventDefault();
      const edit=correcting, state=viewFor(edit?.key)?.state;
      if (!edit || !state || busy || recording) return;
      const person=stations.directorySinger(station.choices(), creditInput.value);
      if (!person) { creditInput.setCustomValidity("Choose a singer from the directory."); creditInput.reportValidity(); return; }
      if (edit.person===person.id) { creditDialog.close(); return; }
      if (!state.segments.length) { creditDialog.close(); station.pick(person); return; }
      busy=true; render();
      try {
        if (edit.members?.length) await adapter.store.reassignCompGroup(edit.members,edit.person,person,model.key);
        else if (state.descriptor.station) await adapter.store.reassignStationTrack(edit.key,edit.revision,person,model.key);
        else await adapter.store.correctSourceCredit(edit.key,edit.revision,edit.person,person);
        const id=layerId(state); if (adapter.selected()===id) adapter.clear();
        adapter.mute(id); prepared.delete(edit.key); signature=""; autoReview=null; checkSingerRoute=true;
        creditDialog.close();
        await adapter.reload(); saved=await adapter.store.comps(adapter.song()); adapter.changed();
      } catch(e) { error(e); }
      finally { busy=false; await refresh({force:true}); }
    };
    // Every saved track at every speed, so the numbers need no later reanalysis.
    async function exportStats() {
      if (busy || recording) return;
      busy = true; render();
      try {
        const takes = adapter.exportSources?.() || adapter.takes(), song = adapter.song();
        const comps = (await adapter.store.comps(song)).filter(s => s.segments.length);
        const sourceTracks=new Map(comps.map(state=>[state.key,{state,sources:new Map(takes
          .filter(t=>state.segments.some(s=>s.takeId===t.id) || model.eligible(t,state.descriptor)).map(t=>[t.id,t]))}]));
        const grouped=model.singerTracks(sourceTracks,t=>stations.trackSinger(t.state,t.sources),null,dayOf);
        const rows = [...grouped.views.values()].map(({state,sources}) => {
          const {part, line = null, rate, scoreClock} = state.descriptor.reference;
          const tick=seconds=>adapter.tickOnClock?adapter.tickOnClock(seconds,scoreClock):adapter.tick(seconds);
          const bars = pitch.mergeRanges(state.segments.map(s => [s.from, s.to]))
            .map(([from,to])=>[tick(Math.max(0,from)*rate),tick(to*rate)]).filter(pair=>pair.every(Number.isFinite))
            .map(([from,to])=>`${adapter.address(from)}-${adapter.address(to)}`).join("; ");
          let score = null;
          try { score = model.stats(state, sources); } catch {}
          const singer=stations.trackSinger(state,sources);
          return {order: stations.sortName(singer, state.descriptor.reference) ?? "\uffff",
            ...stations.summary({song, state, singer, sources, part: adapter.trackLabel(part, line), bars, score,
              dates: root.MeleteTakeControls.trackDates(state, sources)})};
        }).sort((a, b) => a.order.localeCompare(b.order, undefined, {numeric: true}));
        const date = new Date().toLocaleDateString("en-CA");
        adapter.downloadBlob(new Blob([stations.csv(rows)], {type: "text/csv"}), `${song}-summary-stats-${date}.csv`);
        adapter.toast(`Exported ${rows.length} track${rows.length === 1 ? "" : "s"}`);
      } catch (e) { error(e); }
      finally { busy = false; render(); }
    }
    byId("stationExport").addEventListener("click", () => { void exportStats(); });
    byId("addTrack").addEventListener("click", () => { void addTrack(); });
    byId("undoComp").addEventListener("click", () => { void stepHistory("undo"); });
    byId("redoComp").addEventListener("click", () => { void stepHistory("redo"); });
    byId("openCloudLibrary").addEventListener("click",()=>{void makeCloud()?.enter();});
    function makeCloud() {
      if (!adapter.cloudConfig?.api || !/^https?:$/.test(new URL(document.baseURI).protocol)) return null;
      const cloudTrack = () => {
        const track = tracks.get(cloudKey || armed);
        return track?.state.descriptor.station ? null : track || null;
      };
      return cloud ||= root.MeleteCloud.create({...adapter, wav: adapter.rawWav || adapter.wav, state: () => cloudTrack()?.state || null,
        sources: () => cloudTrack()?.sources || new Map(),
        metadata: () => cloudTrack() ? sortRecord(cloudTrack()) : null,
        renderSubmission: () => prepare(cloudTrack()),
        submitted: async()=>{signature="";adapter.changed();await adapter.reload();await refresh({force:true});}, libraryChanged: render,
        directoryChanged:data=>{station.directory(data);render();},
        identityChanged:()=>{if(followRequest?.singer.key.startsWith("cloud:"))cancelFollow();reviewIntent=null;},
        restored: async () => { signature = ""; await adapter.reload(); await refresh(); }});
    }
    function standalone(take) {
      if(root.MeleteTakePitch.ungraded(take.pitchReference))return !take.active && take.frames>0;
      return ready && !take.active && take.frames > 0 && !used.has(take.id) && !garbage.has(take.id)
        && !compVoices.has(singerVoice(stations.sourceSinger(take),take.pitchReference));
    }
    render();
    return {refresh, standalone, sourceRows:items=>{sourceRows=items;}, stepHistory, noteExplicitSelection, practicePartChosen, slot: () => currentDescriptor()?.slot || null, selected: render,
      resumePractice:async () => {
        noteExplicitSelection();
        await refresh({force:true});
        const track=viewFor(armed);
        if(track?.state.segments.length) await play(armed,"review",adapter.selectionRevision());
      },
      stationPerson: () => station.current(),
      stationHandoff: station.handoffReady,
      requireSinger:()=>{if(!station.needsSinger())return false;adapter.showSingerPicker();return true;},
      prepareStation:async () => {
        // A tab can remain open overnight. Resolve today's target before capturing.
        if (!station.enabled) {await refresh();return;}
        await station.handoffReady();
        if (station.needsSinger()) {adapter.showSingerPicker();throw new Error('Choose a singer before recording.');}
        await refresh();
        if (!station.current()) return;
        saved=await adapter.store.comps(adapter.song());
        if (station.verifyStage()) await refresh({force:true});
      },
      recordingPlan, recordingKey, recordingLayers, get pendingDraft() { return pendingDraft; },
      advanceStart: slot => station.advance(slot) ? recordingKey() : null,
      settleStation: station.settle, playbackChanged: station.playbackChanged, refreshStationMix: station.refreshMix,
      layers: () => shown.filter(key => viewFor(key).state.segments.length)
        .map(key => ({id:layerId(viewFor(key).state), prepare: () => prepare(viewFor(key))}))
        .concat((cloud?.entries() || []).map(item => ({id:cloud.itemId(item),prepare:() => cloud.prepare(item)}))), invalidate() {
      signature = "";
      for (const job of preparing.values()) job.controller.abort();
      prepared.clear();
    }, state: () => tracks.get(armed)?.state || null, sources: () => tracks.get(armed)?.sources || new Map()};
  }
  root.MeleteCompPanel = {create,matchingSinger,reviewDates};
  if(typeof module==="object" && module.exports)module.exports=root.MeleteCompPanel;
})(globalThis);
