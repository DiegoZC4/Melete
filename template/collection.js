(() => {
  "use strict";
  // The optional desktop station copies this file's own Melete storage before
  // opening the same player at a stable, microphone-permission-capable origin.
  if (globalThis.location?.protocol==="file:" && new URLSearchParams(location.search).has("stationTransfer")
      && /^#[a-f0-9]{64}$/.test(location.hash)) {
    document.body.replaceChildren(); const msg=document.createElement("p"); msg.id="stationProgress";
    msg.textContent="Opening the local Melete recording station…"; document.body.append(msg);
    const script=document.createElement("script"); script.src="./melete-station-transfer.js";
    script.onerror=()=>{msg.textContent="The station transfer helper is missing. Your original takes are still here.";};
    document.head.append(script); return;
  }
  const source = "<!doctype html>\n" + document.documentElement.outerHTML;
  const loading = document.getElementById("loading");
  let bundle;
  try {
    bundle = JSON.parse(document.getElementById("melete-collection-data").textContent);
    if (bundle.version !== 1 || !Array.isArray(bundle.songs) || !bundle.songs.length ||
        !bundle.assets || !bundle.songs.every(song => typeof song.id === "string" &&
          typeof song.title === "string" && Array.isArray(song.chunks) &&
          song.chunks.every(key => Object.hasOwn(bundle.assets, key)))) {
      throw new Error("Missing embedded practice songs");
    }
  } catch (error) {
    loading.textContent = "This practice file is incomplete. Open the latest built copy.";
    console.error("Could not load the practice songs", error);
    return;
  }
  const songs = bundle.songs;
  const decoded = new Map();
  const decode = key => {
    if (!decoded.has(key)) {
      const asset = bundle.assets[key];
      const text = asset?.mp3 ? JSON.stringify(asset) : key === bundle.inflater
        ? document.getElementById("melete-collection-inflater").textContent
        : new TextDecoder().decode(fflate.unzlibSync(Uint8Array.from(atob(bundle.assets[key]), c => c.charCodeAt(0))));
      decoded.set(key, text);
    }
    return decoded.get(key);
  };
  const settingsTemplate = document.getElementById("collectionSettings");
  const panel = document.getElementById("player");
  const players = new Map();
  const conductorView = bundle.conductor === true;
  const initialQuery = new URLSearchParams(location.search);
  const ensembleTracks = /^(?:[2-9]|1[0-2])$/.test(initialQuery.get("tracks") || "") ? Number(initialQuery.get("tracks")) : 0;
  const conductorDrill = initialQuery.get("drill");
  const mode = initialQuery.get("mode") ?? (initialQuery.has("station") ? "station" : "");
  const stationView = mode === "station";
  const singerKey = "melete:collection-singer:" + JSON.stringify([location.pathname,...songs.map(s=>s.id)]);
  let stationPerson;
  if (stationView) try {
    const value=sessionStorage.getItem(singerKey);
    if (value !== null) stationPerson=JSON.parse(value);
  } catch {}
  let selected = -1, frame = null, settingsOpen = null, saving = false;
  let reviewSinger = null, recordingSession = null;
  const presetKeys = ["view", "myVol", "otherVol", "myPan", "otherPan", "layout", "width"];
  const passageKeys = ["part", "div", "loop", "backing", ...presetKeys];
  const songMixReceipts = new Map();
  const fieldName = k => passageKeys.find(key=>key.toLowerCase()===k.toLowerCase()) || k.toLowerCase();
  let addressFields = {}, pendingLink = null, lastAddress;
  const linkKey = text => String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  function readLink() {
    const fields = params => Object.fromEntries(Array.from(params, ([k, v]) => [fieldName(k), v.trim()])
      .filter(([k, v]) => (k === "song" || passageKeys.includes(k)) && (v || k === "loop")));
    const query = fields(new URLSearchParams(location.search));
    // Old Discord links used either #the-seed or #song=the-seed, sometimes with a passage.
    const hash = location.hash.slice(1).split("&").map(token =>
      token && !token.includes("=") ? "song=" + token : token).join("&");
    const legacy = fields(new URLSearchParams(hash));
    if (query.song && legacy.song && linkKey(query.song) !== linkKey(legacy.song)) return legacy;
    if (legacy.part !== undefined) delete query.div;
    return {...query, ...legacy};
  }
  const songNamed = link => songs.findIndex(song => linkKey(song.id) === linkKey(link.song));
  function deliverLink(player) {
    if (!pendingLink || !player?.ready || player.index !== selected) return;
    const link = pendingLink;
    pendingLink = null;
    const view = player.frame.contentWindow;
    view.document.dispatchEvent(new view.CustomEvent("melete:deep-link", {detail: link}));
  }
  function writeAddress(push = false) {
    const address = new URL(location.href);
    const params = new URLSearchParams({song: songs[selected].id});
    if (mode) params.set("mode", mode);
    for (const key of passageKeys) if (addressFields[key] !== undefined) params.set(key, addressFields[key]);
    for (const [key, value] of address.searchParams) {
      if (!["song", "mode", "station", ...passageKeys].includes(fieldName(key))) params.append(key, value);
    }
    address.search = params.toString();
    address.hash = "";
    if (address.href !== location.href) {
      if (push) history.pushState(songMixReceipts.has(selected) ? {meleteMix:songMixReceipts.get(selected)} : null, "", address.href);
      else history.replaceState(history.state, "", address.href);
    }
    lastAddress = location.href;
  }
  function paint(player) {
    if (player.select) player.select.value = String(selected);
    const {toggle, buttons} = player;
    if (!toggle) return;
    buttons.forEach((button, index) => {
      button.setAttribute("aria-selected", String(index === selected));
      button.classList.toggle("is-active", index === selected);
      button.tabIndex = index === selected ? 0 : -1;
    });
    const active = buttons[selected];
    if (!active || !toggle.offsetWidth) return;
    Object.assign(toggle.querySelector(".pill-thumb").style, {
      transform: `translate(${active.offsetLeft + 2}px, ${active.offsetTop + 2}px)`,
      width: `${active.offsetWidth - 4}px`, height: `${active.offsetHeight - 4}px`,
    });
  }
  function mountSettings(child, player) {
    child.head.append(child.importNode(settingsTemplate.content, true));
    const settings = child.getElementById("settingsToggle");
    if (songs.length === 2) {
      const toggle = player.toggle = child.createElement("div");
      toggle.id = "songToggle";
      toggle.className = "pill-toggle" + (songs.every(song => song.icon) ? " has-icons" : "");
      toggle.setAttribute("role", "tablist");
      toggle.setAttribute("aria-label", "Practice song");
      const thumb = child.createElement("span");
      thumb.className = "pill-thumb";
      thumb.setAttribute("aria-hidden", "true");
      toggle.append(thumb);
      player.buttons = songs.map((song, index) => {
        const button = child.createElement("button");
        button.id = `melete-song-${song.id}`;
        button.className = "pill-option";
        button.type = "button";
        button.setAttribute("role", "tab");
        button.setAttribute("aria-controls", "scoreShell");
        button.setAttribute("aria-label", song.title);
        button.title = song.title;
        const label = child.createElement("span");
        label.className = toggle.classList.contains("has-icons") ? "song-icon" : "song-label";
        label.textContent = toggle.classList.contains("has-icons") ? song.icon : song.title;
        button.append(label);
        toggle.append(button);
        return button;
      });
      toggle.addEventListener("click", event => choose(1 - selected, event.detail === 0));
      toggle.addEventListener("keydown", event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const index = ["ArrowLeft", "Home"].includes(event.key) ? 0 : 1;
        if (index === selected) player.buttons[index].focus();
        else choose(index, true);
      });
      settings.before(toggle);
      player.resizeObserver = new ResizeObserver(() => paint(player));
      player.resizeObserver.observe(toggle);
    } else if (songs.length > 2) {
      const select = player.select = child.createElement("select");
      select.id = "songSelect";
      select.setAttribute("aria-label", "Practice song");
      songs.forEach((song, index) => {
        const option = child.createElement("option");
        option.value = String(index);
        option.textContent = song.title;
        select.append(option);
      });
      select.addEventListener("change", () => choose(Number(select.value), true));
      settings.before(select);
    }
    // Replace, rather than stack another handler over the song-only download.
    const download = child.getElementById("download");
    const save = download.cloneNode(true);
    save.id = "saveCollection";
    save.title = `Save all ${songs.length} songs with current settings and annotations for offline practice`;
    save.setAttribute("aria-label", save.title);
    save.addEventListener("click", e=>child.defaultView.MeleteReferenceAudio.chooseDownload(e,songs.some(s=>s.withoutReference),saveCollection));
    download.replaceWith(save);
    window.MeleteOfflinePlayer?.mount(child);
    paint(player);
  }
  function deactivate() {
    if (!frame) return;
    const child = frame.contentDocument;
    const review = {singer:null};
    child?.dispatchEvent(new frame.contentWindow.CustomEvent("melete:capture-review", {detail:review}));
    reviewSinger = review.singer;
    const leaving = {};
    child?.dispatchEvent(new frame.contentWindow.CustomEvent("melete:deactivate", {detail:leaving}));
    if (leaving.recording) recordingSession = leaving.recording;
    settingsOpen = child?.getElementById("settingsToggle")?.getAttribute("aria-expanded") === "true";
    const play = child?.getElementById("playPause");
    if (play?.classList.contains("is-playing")) play.click();
    frame.contentWindow.dispatchEvent(new Event("blur"));
    frame.inert = true;
    frame.setAttribute("aria-hidden", "true");
  }
  function activate(player, keyboard) {
    if (selected !== player.index || !player.ready) return;
    const child = player.frame.contentDocument;
    const settings = child.getElementById("settingsToggle");
    if (settingsOpen !== null && (settings.getAttribute("aria-expanded") === "true") !== settingsOpen) settings.click();
    player.frame.inert = false;
    player.frame.setAttribute("aria-hidden", "false");
    const linkedPart = addressFields.part !== undefined || addressFields.div !== undefined;
    if (stationView) child.dispatchEvent(new player.frame.contentWindow.CustomEvent("melete:station-visit",
      {detail:{name:stationPerson, linkedPart}}));
    const session=recordingSession, link=pendingLink || addressFields;
    recordingSession=null;
    deliverLink(player);
    child.dispatchEvent(new player.frame.contentWindow.CustomEvent("melete:activate", {detail:{recordingSession:session,linkedPart,link}}));
    if (reviewSinger && !linkedPart && !(session?.sing && session.practicing))
      child.dispatchEvent(new player.frame.contentWindow.CustomEvent("melete:review-singer", {detail:reviewSinger}));
    paint(player);
    loading.hidden = true;
    if (keyboard) (player.select || player.buttons?.[selected])?.focus();
    else player.frame.contentWindow.focus();
  }
  function prepare(index) {
    if (players.has(index)) return players.get(index);
    const song = songs[index];
    const currentFrame = document.createElement("iframe");
    currentFrame.setAttribute("data-melete-collection-player", "");
    const player = {index, frame: currentFrame, ready: false};
    players.set(index, player);
    currentFrame.title = `${song.title} practice score`;
    currentFrame.inert = index !== selected;
    currentFrame.setAttribute("aria-hidden", "true");
    currentFrame.setAttribute("allow", "microphone; fullscreen; autoplay; clipboard-write; screen-wake-lock");
    currentFrame.addEventListener("load", () => {
      const child = currentFrame.contentDocument;
      const play = child.getElementById("playPause");
      if (!play) {
        player.failure = "A song could not load. Reload to retry the download.";
        if (index === selected) loading.textContent = "The score could not load. Reload to retry.";
        return;
      }
      if (player.document === child) return;
      if (player.document && player.index === selected && Object.keys(addressFields).length) {
        pendingLink = {...addressFields};
      }
      player.document = child;
      player.ready = false;
      if (stationView) child.addEventListener("melete:station-person", event => {
        if (player.index !== selected || (event.detail !== null && typeof event.detail !== "string")) return;
        stationPerson=event.detail;
        try { sessionStorage.setItem(singerKey,JSON.stringify(stationPerson)); } catch {}
      });
      child.addEventListener("melete:link-edited", event => {
        if (player.index !== selected) return;
        for (const key of event.detail) delete addressFields[key];
        writeAddress();
      });
      player.resizeObserver?.disconnect();
      mountSettings(child, player);
      function finish() {
        if (play.disabled) return;
        observer.disconnect();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          player.ready = true;
          activate(player, player.keyboard);
          // Keep the existing instant two-song toggle, without booting every
          // score in a large anthology before the singer has chosen it.
          if (songs.length === 2) {
            const warm = () => prepare(1 - index);
            if (window.requestIdleCallback) requestIdleCallback(warm, {timeout: 1500});
            else setTimeout(warm, 0);
          }
        }));
      }
      const observer = new MutationObserver(finish);
      observer.observe(play, {attributes: true, attributeFilter: ["disabled"]});
      finish();
    });
    try {
      const modeScript = (conductorView ? `<script data-conductor-bootstrap>window.MELETE_CONDUCTOR_VIEW=true;window.MELETE_CONDUCTOR_DRILL=${JSON.stringify(["downbeats", "cold", "gaps"].includes(conductorDrill) ? conductorDrill : null)};<\/script>` : "")
        + (stationView ? "<script data-station-bootstrap>window.MELETE_STATION=true;<\/script>" : "")
        + (ensembleTracks ? `<script>window.MELETE_ENSEMBLE_TRACKS=${ensembleTracks};<\/script>` : "")
        + (song.portableState ? `<script data-portable-bootstrap>window.MELETE_PORTABLE_STATE=${scriptJson(song.portableState)};<\/script>` : "");
      currentFrame.srcdoc = song.chunks.map(decode).join("").replace(/<head\s*>/i, "$&" + modeScript);
      panel.append(currentFrame);
    } catch (error) {
      player.failure = "A song could not be decoded. Open the latest built copy.";
      loading.textContent = "This practice file is incomplete. Open the latest built copy.";
      console.error("Could not decode the practice song", error);
      players.delete(index);
    }
    return player;
  }
  function choose(index, keyboard = false, link = null) {
    const switching = index !== selected;
    if (!songs[index] || (!switching && !link)) return;
    let fields=link;
    if (switching && !link) {
      if (history.state?.meleteMix) songMixReceipts.set(selected,history.state.meleteMix);
      // A choir view/mix is portable across songs. A passage and a named
      // division aren't: prompt once per song instead of guessing its roles.
      if (["pitchbar","score"].includes(addressFields.view?.toLowerCase()))
        fields=Object.fromEntries(presetKeys.filter(k=>addressFields[k]!==undefined).map(k=>[k,addressFields[k]]));
    }
    const continuingMix=switching && !link && history.state?.meleteMix?.applied;
    if (switching) deactivate();
    selected = index;
    addressFields = Object.fromEntries(passageKeys.filter(key => fields?.[key] !== undefined).map(key => [key, fields[key]]));
    pendingLink = Object.keys(addressFields).length ? {...addressFields} : null;
    if (pendingLink && continuingMix && recordingSession?.setup) pendingLink.carryMix=true;
    writeAddress(!link);
    if (!switching) { deliverLink(players.get(index)); return; }
    const song = songs[index];
    panel.setAttribute("aria-label", `${song.title} practice score`);
    document.title = `${song.title} - ${conductorView ? "Conductor - " : ""}Melete`;
    loading.textContent = `Loading ${song.title}...`;
    const player = prepare(index);
    frame = player.frame;
    player.keyboard = keyboard;
    loading.hidden = player.ready;
    activate(player, keyboard);
  }
  document.addEventListener("keydown", event => {
    if (event.code !== "Space") return;
    event.preventDefault();
    event.stopPropagation();
    if (conductorView && frame) {
      frame.contentDocument.dispatchEvent(new frame.contentWindow.KeyboardEvent("keydown", {code: "Space", key: " ", repeat: event.repeat, bubbles: true}));
    } else if (!event.repeat) frame?.contentDocument?.getElementById("playPause")?.click();
  }, true);
  function scriptJson(value) {
    return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  }
  async function songState(index) {
    const player = prepare(index), deadline = performance.now() + 30000;
    // Export explicitly loads unvisited songs, without activating them or
    // requesting a microphone, so their saved device-local settings travel too.
    while (!player.ready) {
      if (player.failure) throw Error(player.failure);
      if (performance.now() >= deadline) throw Error(`Could not finish loading ${songs[index].title}. Retry the download.`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const detail = {}, view = player.frame.contentWindow;
    view.document.dispatchEvent(new view.CustomEvent("melete:export-state", {detail}));
    if (detail.error || !detail.state) throw Error(detail.error || `Could not export ${songs[index].title}'s settings.`);
    return detail.state;
  }
  async function saveCollection(button,includeReferences) {
    if (saving) return;
    saving = true;
    const child = button.ownerDocument;
    button.setAttribute("aria-busy", "true");
    try {
      let handle = null;
      if (window.showSaveFilePicker) {
        try {
          handle = await showSaveFilePicker({suggestedName: bundle.downloadName, types: [{description: "Melete practice collection", accept: {"text/html": [".html"]}}]});
        } catch (error) { if (error.name === "AbortError") return; }
      }
      const exportedSongs = [];
      for (const [index, song] of songs.entries()) {
        const item={...song,chunks:[...song.chunks],portableState:await songState(index)};
        if(!includeReferences && item.withoutReference) {
          const [start,count,keys]=item.withoutReference;
          item.chunks.splice(start,count,...keys);
          delete item.withoutReference;
        }
        exportedSongs.push(item);
      }
      const outputDocument = new DOMParser().parseFromString(source, "text/html");
      outputDocument.getElementById("melete-offline-install")?.remove();
      outputDocument.querySelector('link[rel="apple-touch-icon"]')?.remove();
      const used=new Set([bundle.inflater,...exportedSongs.flatMap(s=>[...s.chunks,...(s.withoutReference?.[2]||[])])]);
      const assets = Object.fromEntries([...used].map(key=>[key,bundle.assets[key]])), media = window.MeleteHostedMedia;
      for (const [key, ref] of Object.entries(assets)) {
        if (!ref?.mp3) continue;
        const encoded = media.base64(await media.read(ref));
        assets[key] = media.base64(fflate.zlibSync(fflate.strToU8(JSON.stringify(encoded))));
      }
      outputDocument.getElementById("melete-collection-data").textContent = scriptJson({...bundle, assets, songs: exportedSongs});
      const blob = new Blob(["<!doctype html>\n" + outputDocument.documentElement.outerHTML], {type: "text/html;charset=utf-8"});
      if (handle) {
        const writable = await handle.createWritable();
        try { await writable.write(blob); await writable.close(); }
        catch (error) { try { await writable.abort(); } catch {} throw error; }
      } else {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob); link.download = bundle.downloadName;
        link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      }
      child.dispatchEvent(new child.defaultView.CustomEvent("melete:export-status", {detail:{message:"Collection saved with settings and annotations"}}));
    } catch (error) {
      console.error("Could not export the collection", error);
      child.dispatchEvent(new child.defaultView.CustomEvent("melete:export-status", {detail:{message:error.message || "Could not download this collection", type:"error"}}));
    } finally {
      saving = false;
      button.removeAttribute("aria-busy");
    }
  }
  function followAddress() {
    if (location.href === lastAddress) return;
    const link = readLink(), named = songNamed(link);
    choose(named < 0 ? Math.max(0, selected) : named, false, link);
  }
  window.addEventListener("hashchange", followAddress);
  window.addEventListener("popstate", followAddress);
  followAddress();
})();
