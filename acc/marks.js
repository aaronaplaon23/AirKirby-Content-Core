/* Clip Editor -- markers: mark a recording on the PC, synced with the phone.

   They live in a recording's workspace, beside its segments (the Cut editor
   with E.marks set), and in the Script tab's player (mode "mark"). The raw
   recording plays, and the waveform lanes, zoom and minimap are the editor's
   own; this file adds the markers. They are the Mobile Marker Sync phone app's markers -- same Dropbox
   folder, same one-file-per-marker format, same tag ids -- and every read and
   write goes through the server, which uses that project's marker_sync.py, so:
     - a marker made here shows on the phone within ~10 s (the phone polls), and
       the phone's show up here within ~2 s (this tab polls);
     - markers made or moved here are pinned to the recording's own clock, the
       phone's to the Twitch VOD's, so each lands exactly where it was placed,
       even in a stream drop the VOD doesn't have;
     - the CSV writer turns both into "<clip> - phone markers.csv". */

const MK = {
  path: null,          // the recording being marked
  name: "",
  clipId: null,        // its folder in the Dropbox app folder; null until the first marker
  info: null,          // {on_phone, vod: {sync, duration, title}, waveforms: [...]}
  buckets: 0,          // peak buckets per lane, the editor's own resolution
  markers: [],         // [{id, t, clock, note, color, tags, name, raw}] by time
  tags: [],            // [{id, name, suffix}] in list order
  sig: null,           // the server's change signature, for the poll
  seq: 0,              // bumps on every write; a poll that started before one is stale
  saving: 0,
  polling: false,
  pollTimer: 0,
  posTimer: 0,
  selected: null,
  nearId: null,
  filter: new Set(),
  filterOpen: false,
  drag: null,          // a flag being moved: {id, from, at, resume, raw}
  span: null,          // a clip region being dragged: {id, pre, post, raw, resume, moved}
  exportSel: new Set(),  // markers picked in the Export box
  exporting: false,
  ed: null,            // the note box: {id, isNew, resume, before, picked, extra, color}
  undo: [],            // [{label, before, after}], raw markers or null
  redo: [],
  rate: 1,
  altRate: 2,
  keys: {},            // action -> key combo ("" = no key)
  byCombo: new Map(),
  capture: null,       // action whose key is being reassigned
  editingTag: null,
  adding: false,
  msgTimer: 0,
};

const NO_TAG = "__none";
const SPEEDS = [1, 1.25, 1.5, 1.75, 2, 4];
const FAST = 4;            // the speed cycle's third stop

// Marker and tag colors, by name (marker_sync.COLORS); none is the usual amber.
// A marker's color is its flag, its tick on the overview and its row; a tag's
// is only that tag's chips.
const MK_COLORS = [
  { id: "", label: "Default", hex: "#ffd166" },
  { id: "red", label: "Red", hex: "#ff6b6b" },
  { id: "orange", label: "Orange", hex: "#ff9a3d" },
  { id: "green", label: "Green", hex: "#4ade80" },
  { id: "cyan", label: "Cyan", hex: "#3fd8f2" },
  { id: "blue", label: "Blue", hex: "#6aa6ff" },
  { id: "purple", label: "Purple", hex: "#b48cff" },
  { id: "pink", label: "Pink", hex: "#f77dbf" },
];
const colorHex = (id) => (MK_COLORS.find((c) => c.id === (id || "")) || MK_COLORS[0]).hex;
const tintTag = (node, t) => { if (t && t.color && !t.deleted) node.style.setProperty("--tc", colorHex(t.color)); };

const markActive = () => mkShown() && editorShown();
const fmtRate = (r) => `${r}x`;
const passes = (m) => {
  if (!MK.filter.size) return true;
  return m.tags.length ? m.tags.some((t) => MK.filter.has(t.id)) : MK.filter.has(NO_TAG);
};
const markerById = (id) => MK.markers.find((m) => m.id === id) || null;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function btn(label, cls, onClick) {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

// A row of color dots, "" (Default) first.
function swatches(current, onPick, label) {
  const box = el("div", "mk-swatches");
  box.setAttribute("role", "radiogroup");
  box.setAttribute("aria-label", label);
  for (const c of MK_COLORS) {
    const b = btn("", "mk-swatch", () => onPick(c.id));
    b.style.setProperty("--c", c.hex);
    b.title = c.label;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-label", c.label);
    b.setAttribute("aria-checked", String((current || "") === c.id));
    box.append(b);
  }
  return box;
}

/* ================= where markers run =================
   Two places: a recording's workspace (the Cut editor opened on a recording,
   E.marks), where they share the screen with the segments and can be hidden
   with Show > Markers; and the Script tab, which borrows this player in mode
   "mark". */
const mkLive = () => E.active && (E.mode === "mark" || (E.mode === "cut" && E.marks));
const mkShown = () => mkLive() && (E.mode === "mark" || SHOW.markers);

/* In the workspace the Cut keys and these are on one screen. A key only this
   set has is ours. One both sets give the same job (play, seek, talk jumps)
   stays Cut's. I / O set the selected marker's clip while a marker is picked,
   the segment otherwise. Undo and redo go to whichever list changed last. */
function marksClaims(ev) {
  if (!mkShown()) return false;
  const combo = comboOf(ev);
  const a = combo && MK.byCombo.get(combo);
  if (!a) return false;
  if (!MK.cutByCombo.get(combo)) return true;
  if (a === "regionIn" || a === "regionOut") return !!MK.selected;
  if (a === "undo") return lastChanged(MK.undo, E.undo);
  if (a === "redo") return lastChanged(MK.redo, E.redo);
  return false;
}
const lastChanged = (mine, theirs) => {
  const m = mine[mine.length - 1], t = theirs[theirs.length - 1];
  return !!m && (!t || (m.at || 0) >= (t.at || 0));
};

// A segment picked in the workspace: I / O are the segment's again.
function marksDeselect() {
  if (!MK.selected) return;
  MK.selected = null;
  if (mkShown()) renderMarks();
}

// Delete every marker on a recording that was never sent to the phone (its
// CSV keeps them). From the recording's markers card.
async function marksRemove(c, onDone) {
  const n = c.markers || 0;
  const msg = n
    ? `Delete the ${n} marker${n === 1 ? "" : "s"} on "${c.name}"?\n\nThe CSV next to the recording keeps them.`
    : `Take "${c.name}" off the phone app?`;
  if (!confirm(msg)) return;
  try {
    await post("/api/marks/remove", { clip_id: c.clip_id });
    onDone();
  } catch (e) {
    hmError(e.message);
  }
}

// A fresh marking state for a recording /api/marks/open just opened (its
// workspace, or the Script tab borrowing the player).
function startMarks(res) {
  Object.assign(MK, {
    path: res.path, name: res.name, info: res.info, clipId: res.info.clip_id, buckets: res.peak_buckets,
    markers: [], tags: [], sig: null, selected: null, nearId: null, drag: null, ed: null,
    undo: [], redo: [], filterOpen: false,
  });
  MK.filter.clear();
  S.recording = { name: res.name, path: res.path };
}

/* ================= editor hooks (called from editor.js) ================= */

async function initMarks() {
  MK.rate = 1;
  applyRate();
  await loadPrefs();
  renderSpeed();
  $("kbdHints").textContent = editorHints();
  renderFoot();
  renderMarks();
  restorePos();
  await initLanes();
  try {
    await refreshState(true);
  } catch (e) {
    marksMsg("Couldn't read the markers: " + e.message);
  }
  clearInterval(MK.pollTimer);
  MK.pollTimer = setInterval(pollMarks, 2000);
  clearInterval(MK.posTimer);
  MK.posTimer = setInterval(savePos, 10000);
}

function teardownMarks() {
  clearInterval(MK.pollTimer);
  clearInterval(MK.posTimer);
  savePos();
  MK.drag = null;
  MK.ed = null;
  MK.capture = null;
  for (const id of ["mkEditModal", "mkTagsModal", "mkKeysModal"]) $(id).hidden = true;
  closeSpeedMenu();
  MK.rate = 1;
  vid.playbackRate = 1;
  vid.defaultPlaybackRate = 1;
  $("markLayer").replaceChildren();
  $("miniMarks").replaceChildren();
  FLAGS.clear();
  // So the next recording never shows this one's list while it loads.
  $("mkList").replaceChildren();
  $("mkCount").textContent = "";
  $("mkFoot").replaceChildren();
  $("absTime").textContent = "";
}

// The mic lane: the one the phone shows first and talk-hunting reads. Older
// recordings have 4 tracks (game, music, mic, voice chat), newer ones 5.
function marksMicTrack() {
  const w = (MK.info?.waveforms || []).find((x) => x.label === "Mic");
  if (w) return w.track - 1;
  if (E.nAudio >= 5) return 3;
  if (E.nAudio === 4) return 2;
  return 0;
}

function marksLaneLabel(i) {
  const w = (MK.info?.waveforms || []).find((x) => x.track === i + 1);
  if (w) return w.label;
  if (E.nAudio >= 5) return ["VOD mix", "Game", "Music", "Mic", "Voice chat"][i] || `Track ${i + 1}`;
  if (E.nAudio === 4) return ["Game", "Music", "Mic", "Voice chat"][i];
  return `Track ${i + 1}`;
}

function marksRedraw() {
  renderFlags();
  renderMiniTicks();
  renderLaneChips();
}

function marksTick(t) {
  $("absTime").textContent = vodLabel(t);
  // Highlight the marker the playhead is sitting on, like the phone does.
  let best = null;
  let bestD = 1.5;
  for (const m of MK.markers) {
    const d = Math.abs(m.t - t);
    if (d <= bestD) { bestD = d; best = m.id; }
  }
  if (best === MK.nearId) return;
  MK.nearId = best;
  for (const row of $("mkList").children) row.classList.toggle("near", row.dataset.id === best);
  for (const [id, f] of FLAGS) f.classList.toggle("near", id === best);
}

function marksHints() {
  const k = (a) => keyLabel(MK.keys[a] ?? actionDefault(a)) || "–";
  // In the Script tab: its own key first, and how to get the keys back from a doc.
  const sc = E.hosted ? `${k("sc.beat")} new beat · Esc leaves the doc · ` : "";
  return sc + `${k("mark")} marker · ${k("play")} play · ${k("shuttleBack")} ${k("pause")} ${k("playFwd")} shuttle · ` +
    `${k("speed")} 1x/${fmtRate(MK.altRate)}/4x · ${k("nextMarker")} next marker · drag a flag to move it · ` +
    `alt+drag it (or ${k("regionIn")} / ${k("regionOut")}) for a clip · scroll pan · alt+scroll zoom`;
}

// The key line under the timeline: the Script tab's player, a recording's
// workspace (the marker keys only while markers are shown), or a clip.
function editorHints() {
  if (E.mode === "mark") return marksHints();
  if (E.mode === "cut" && E.marks && SHOW.markers) {
    const k = (a) => keyLabel(MK.keys[a] ?? actionDefault(a)) || "–";
    return cutHints(false) + ` · ${k("mark")} marker · ${k("nextMarker")} next marker · ` +
      `${k("regionIn")} / ${k("regionOut")} set a picked marker's clip`;
  }
  return cutHints(E.mode === "edit");
}

function cutHints(edit) {
  const k = (a) => keyLabel(MK.keys[a] ?? actionDefault(a)) || "–";
  return edit
    ? `${k("cut.play")} play · ${k("cut.back1")}/${k("cut.fwd1")} 1s · ${k("cut.frameBack")} ${k("cut.frameFwd")} frame · ` +
      `${k("cut.in")}/${k("cut.out")} trim this clip`
    : `${k("cut.play")} play · ${k("cut.back1")}/${k("cut.fwd1")} 1s · ${k("cut.back5")}/${k("cut.fwd5")} 5s · ` +
      `${k("cut.frameBack")} ${k("cut.frameFwd")} frame · ${k("cut.in")} in / ${k("cut.out")} out · ` +
      `${k("cut.newSeg")} new segment · ${k("cut.undo")} undo · ${k("cut.talkPrev")}/${k("cut.talkNext")} talk · ` +
      `${k("cut.talkSeg")} clip it · scroll pan · alt+scroll zoom`;
}

/* ================= VOD clock ================= */

// marker_sync.vod_time_at: the VOD moment for recording time t, or null where
// the VOD doesn't have it (a stream drop the recording kept, before/after).
function vodTimeAt(anchors, c, vodDur) {
  if (!anchors || !anchors.length) return null;
  let k = 0;
  for (let i = 0; i < anchors.length; i++) if (anchors[i].clip <= c) k = i;
  const v = anchors[k].vod + (c - anchors[k].clip);
  if (k + 1 < anchors.length && v > anchors[k + 1].vod) return null;
  if (v < 0 || (vodDur && v > vodDur)) return null;
  return v;
}

function vodLabel(t) {
  const vod = MK.info?.vod;
  if (!vod || !vod.sync) return "";
  const v = vodTimeAt(vod.sync, t, vod.duration);
  return v == null ? "not in the Twitch VOD here" : `Twitch VOD ${fmtTime(v)}`;
}

/* ================= waveform lanes ================= */
// A clip that's on the phone already has every track's waveform in Dropbox
// (50/s), so those load instantly. Any other recording draws them with the
// editor's own ffmpeg pass, once: the session is reused while the file is
// unchanged, so the next open has them.

function hasPublished(i) {
  return !!(MK.info?.waveforms || []).find((w) => w.track === i + 1) && MK.clipId;
}

async function loadPublished(i) {
  const w = MK.info.waveforms.find((x) => x.track === i + 1);
  const r = await fetch(`/api/marks/wave?clip_id=${encodeURIComponent(MK.clipId)}&file=${encodeURIComponent(w.file)}`);
  if (!r.ok) throw new Error(`waveform ${w.file}: ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  // u8 peaks (|sample| >> 7) at w.rate per second, regrouped into the editor's
  // [lo, hi] buckets so drawing, normalizing and talk-hunting work unchanged.
  const n = MK.buckets || Math.max(3000, Math.round(S.meta.dur * 10));
  const per = (S.meta.dur / n) * w.rate;
  const out = new Array(n);
  for (let b = 0; b < n; b++) {
    const a = Math.floor(b * per);
    const z = Math.min(buf.length, Math.max(a + 1, Math.floor((b + 1) * per)));
    let hi = 0;
    for (let k = a; k < z; k++) if (buf[k] > hi) hi = buf[k];
    const v = hi << 7;
    out[b] = [-v, v];
  }
  S.peaks[i] = out;
}

function savedLanes() {
  try {
    const v = JSON.parse(localStorage.getItem("marks.lanes") || "null");
    return Array.isArray(v) ? v.filter((i) => Number.isInteger(i) && i >= 0 && i < E.nAudio) : [];
  } catch { return []; }
}

function saveLanes() {
  const on = E.tracks.map((t, i) => (!t.hidden ? i : -1)).filter((i) => i >= 0);
  try { localStorage.setItem("marks.lanes", JSON.stringify(on)); } catch {}
}

async function initLanes() {
  const want = new Set(savedLanes());
  if (!want.size) want.add(marksMicTrack());
  E.tracks.forEach((t, i) => { t.hidden = !want.has(i); });
  const missing = [...want].filter((i) => !haveWaveform(i));
  const fromPhone = missing.filter(hasPublished);
  const fromFile = missing.filter((i) => !hasPublished(i));
  await Promise.all(fromPhone.map((i) => loadPublished(i).catch((e) => {
    fromFile.push(i);
    console.warn(e);
  })));
  recomputePeakMax();
  initHunt();
  syncTimelineHeight();
  redrawTimeline();
  renderMinimap();
  LANE_KEY = "";
  renderLaneChips();
  if (fromFile.length) generateWaveforms(fromFile);       // unawaited: lanes fill in when ready
}

let LANE_KEY = "";
function renderLaneChips() {
  if (E.mode !== "mark") return;
  const key = E.tracks.map((t, i) => `${t.hidden ? 0 : 1}${haveWaveform(i) ? 1 : 0}${E.peaksBusy.has(i) ? 1 : 0}`).join("") + MK.info?.on_phone;
  if (key === LANE_KEY) return;
  LANE_KEY = key;
  const box = $("laneChips");
  box.replaceChildren();
  for (let i = 0; i < E.nAudio; i++) {
    const t = E.tracks[i];
    const busy = E.peaksBusy.has(i);
    const on = !t.hidden && (haveWaveform(i) || busy);
    const b = btn(marksLaneLabel(i), "lane-chip" + (on ? " on" : "") + (busy ? " busy" : ""), () => toggleLane(i));
    b.style.setProperty("--c", TRACK_COLORS[i % TRACK_COLORS.length]);
    b.setAttribute("aria-pressed", String(on));
    b.title = busy ? "Drawing this waveform…"
      : on ? "Hide this waveform"
      : haveWaveform(i) || hasPublished(i) ? "Show this waveform"
      : `Show this waveform (drawing it takes about ${estPeakSecs(1)}s, once)`;
    box.append(b);
  }
  $("laneNote").textContent = E.peaksBusy.size ? "drawing the waveform from the recording…" : "";
}

async function toggleLane(i) {
  const t = E.tracks[i];
  const shown = !t.hidden && haveWaveform(i);
  if (shown) {
    if (!visibleTracks().some((x) => x !== i)) {
      marksMsg("One waveform always stays on.");
      return;
    }
    t.hidden = true;
  } else if (!t.hidden && E.peaksBusy.has(i)) {
    return;
  } else if (haveWaveform(i)) {
    t.hidden = false;
  } else if (hasPublished(i)) {
    t.hidden = false;
    try {
      await loadPublished(i);
      recomputePeakMax();
    } catch (e) {
      t.hidden = true;
      marksMsg("Couldn't load that waveform: " + e.message);
    }
  } else {
    if (E.peaksBusy.size) {
      marksMsg("Another waveform is still being drawn. Try this one when it's done.");
      return;
    }
    t.hidden = false;
    generateWaveforms([i]);
  }
  saveLanes();
  syncTimelineHeight();
  redrawTimeline();
  renderMinimap();
  renderLaneChips();
}

/* ================= state: load, poll, save ================= */

function stateQuery() {
  return MK.clipId ? `clip_id=${encodeURIComponent(MK.clipId)}` : `path=${encodeURIComponent(MK.path)}`;
}

async function refreshState(force) {
  const seq = MK.seq;
  const st = await api(`/api/marks/state?${stateQuery()}${force ? "" : `&since=${encodeURIComponent(MK.sig || "")}`}`);
  // A save landed while this was in flight; its own answer is newer than this.
  if (seq !== MK.seq || !mkLive()) return;
  applyState(st);
}

// The phone (and the tags list) changing things shows up here. Skipped while
// a marker is being moved or edited, so nothing shifts under the mouse; the
// signature stays old, so the next poll after picks it up.
async function pollMarks() {
  if (!markActive() || MK.polling || document.hidden) return;
  if (MK.drag || MK.span || MK.ed || MK.saving) return;
  MK.polling = true;
  try {
    await refreshState(false);
    if ($("mkMsg").dataset.offline) marksMsg("");
  } catch (e) {
    marksMsg("Can't reach the markers right now: " + e.message);
    $("mkMsg").dataset.offline = "1";
  } finally {
    MK.polling = false;
  }
}

function applyState(st) {
  if (!st) return;
  if (st.same) { MK.sig = st.sig; return; }
  MK.sig = st.sig;
  if (st.clip_id) MK.clipId = st.clip_id;
  if (st.info) {
    const was = MK.info?.on_phone;
    MK.info = st.info;
    if (was !== st.info.on_phone) { renderFoot(); LANE_KEY = ""; }
  }
  MK.tags = st.tags || [];
  MK.markers = st.markers || [];
  if (MK.selected && !markerById(MK.selected)) MK.selected = null;
  renderMarks();
  if (E.hosted) scMarkersFromPlayer(st);     // script.js: its list shows a new marker at once
}

async function saveMarker(body) {
  MK.seq++;
  MK.saving++;
  try {
    const res = await post("/api/marks/marker", { clip_id: MK.clipId, path: MK.clipId ? null : MK.path, ...body });
    applyState(res.state);
    return res.marker;
  } finally {
    MK.saving--;
  }
}

async function deleteMarker(id) {
  MK.seq++;
  MK.saving++;
  try {
    const res = await post("/api/marks/marker/delete", { clip_id: MK.clipId, id });
    applyState(res.state);
    return res.deleted;
  } finally {
    MK.saving--;
  }
}

/* ================= undo / redo =================
   Each step remembers the marker before and after as saved files, so undoing
   puts the file back exactly (or deletes it, for an add). */

/* Changes and undo/redo run one after another, in the order they were asked
   for: Delete then a quick Ctrl+Z must undo that delete (not whatever came
   before it, because the delete hadn't finished saving yet). */
let CHAIN = Promise.resolve();
function inOrder(fn) {
  const run = CHAIN.then(fn, fn);
  CHAIN = run.catch(() => {});
  return run;
}

// Not "pushUndo": every script here shares one global scope, and a second
// pushUndo silently replaced the Cut editor's, so Cut's undo did nothing.
function pushMarkUndo(label, before, after) {
  // `at` says which list changed last, for Ctrl+Z beside the segments.
  const entry = { label, before, after, at: Date.now() };
  MK.undo.push(entry);
  if (MK.undo.length > 100) MK.undo.shift();
  MK.redo = [];
  return entry;
}

async function historyStep(from, to) {
  if (to) await saveMarker({ restore: to });
  else if (from) await deleteMarker(from.id);
}

async function undoMark(only) {
  const e = MK.undo[MK.undo.length - 1];
  if (!e || (only && e !== only)) { if (!only) marksMsg("Nothing to undo."); return; }
  MK.undo.pop();
  try {
    await historyStep(e.after, e.before);
    e.at = Date.now();
    MK.redo.push(e);
    marksMsg(`Undid: ${e.label}`);
  } catch (err) {
    marksMsg(`Couldn't undo: ${err.message}`);
  }
}

async function redoMark() {
  const e = MK.redo.pop();
  if (!e) { marksMsg("Nothing to redo."); return; }
  try {
    await historyStep(e.before, e.after);
    e.at = Date.now();
    MK.undo.push(e);
    marksMsg(`Redid: ${e.label}`);
  } catch (err) {
    marksMsg(`Couldn't redo: ${err.message}`);
  }
}

/* ================= panel: list, filter, footer, message ================= */

function marksMsg(text, action, ms) {
  const box = $("mkMsg");
  delete box.dataset.offline;
  clearTimeout(MK.msgTimer);
  if (!text) { box.hidden = true; return; }
  box.replaceChildren(el("span", null, text));
  if (action) box.append(btn(action.label, "btn ghost small", () => { box.hidden = true; action.run(); }));
  box.hidden = false;
  MK.msgTimer = setTimeout(() => { box.hidden = true; }, ms || (action ? 7000 : 4000));
}

function renderMarks() {
  renderList();
  renderFilter();
  renderFlags();
  renderMiniTicks();
}

function suffixChips(m) {
  const box = el("span", "mk-sfx");
  for (const t of m.tags) {
    if (!t.suffix) continue;
    const x = el("span", t.deleted ? "sfx gone" : "sfx", t.suffix);
    tintTag(x, t);
    box.append(x);
  }
  return box;
}

function renderList() {
  if (E.hosted) scSyncSel();          // script.js: its list shows the same pick
  const box = $("mkList");
  const shown = MK.markers.filter(passes);
  $("mkCount").textContent = !MK.markers.length ? ""
    : MK.filter.size ? `${shown.length} of ${MK.markers.length}` : String(MK.markers.length);
  box.replaceChildren();
  if (!MK.markers.length) {
    const k = keyLabel(MK.keys.mark ?? "M") || "+ Marker";
    box.append(el("div", "empty-seg", `No markers yet. Press ${k} at a moment worth keeping.`));
    return;
  }
  if (!shown.length) box.append(el("div", "empty-seg", "No markers with those tags."));
  for (const m of shown) {
    const row = el("div", "mk-row" + (m.id === MK.selected ? " sel" : "") + (m.id === MK.nearId ? " near" : ""));
    row.dataset.id = m.id;
    row.style.setProperty("--mc", colorHex(m.color));
    row.title = m.name ? `In Premiere: ${m.name}` : "No note or tags yet";
    row.append(el("span", "mk-time", fmtTime(m.t, true)));
    const note = el("span", m.note ? "mk-note" : "mk-note dim", m.note || "No note");
    const r = regionOf(m);
    if (r) {
      const len = el("span", "mk-len", fmtLen(r[1] - r[0]));
      len.title = `Clip ${fmtTime(r[0], true)} to ${fmtTime(r[1], true)}`;
      note.prepend(len);
    }
    row.append(note);
    row.append(suffixChips(m));
    const edit = btn("Edit", "mk-edit", (ev) => { ev.stopPropagation(); openEditor(m.id); });
    row.append(edit);
    row.addEventListener("click", () => selectMarker(m.id, true));
    row.addEventListener("dblclick", () => openEditor(m.id));
    box.append(row);
  }
}

function renderFilter() {
  const b = $("mkFilterBtn");
  b.textContent = MK.filter.size ? `Filter · ${MK.filter.size}` : "Filter";
  b.classList.toggle("on", MK.filter.size > 0);
  b.setAttribute("aria-expanded", String(MK.filterOpen));
  const box = $("mkFilterChips");
  box.hidden = !MK.filterOpen;
  if (!MK.filterOpen) return;
  box.replaceChildren();
  // The tags on this recording's markers, plus any picked ones, in list order.
  const seen = new Map();
  let untagged = false;
  for (const m of MK.markers) {
    if (!m.tags.length) untagged = true;
    for (const t of m.tags) if (!seen.has(t.id)) seen.set(t.id, t);
  }
  for (const id of MK.filter) {
    const t = MK.tags.find((x) => x.id === id);
    if (t && !seen.has(id)) seen.set(id, t);
  }
  const order = (t) => { const i = MK.tags.findIndex((x) => x.id === t.id); return i < 0 ? 1e9 : i; };
  const chip = (id, name, suffix, t) => {
    const c = btn("", "mk-chip", () => {
      if (MK.filter.has(id)) MK.filter.delete(id); else MK.filter.add(id);
      renderMarks();
    });
    c.setAttribute("aria-pressed", String(MK.filter.has(id)));
    c.append(el("span", null, name));
    if (suffix) c.append(el("span", "sfx", suffix));
    tintTag(c, t);
    return c;
  };
  for (const t of [...seen.values()].sort((a, b) => order(a) - order(b))) box.append(chip(t.id, t.name, t.suffix, t));
  if (untagged || MK.filter.has(NO_TAG)) box.append(chip(NO_TAG, "No tag"));
  if (!box.children.length) box.append(el("span", "dim mk-small", "No tags on these markers yet."));
  if (MK.filter.size) box.append(btn("Clear", "mk-chip mk-chip-clear", () => { MK.filter.clear(); renderMarks(); }));
}

$("mkFilterBtn").addEventListener("click", () => {
  MK.filterOpen = !MK.filterOpen;
  renderFilter();
});

// The phone, under the list and (in a recording's workspace) in its header.
function renderFoot() {
  const f = $("mkFoot");
  const head = $("wsPhone");
  f.replaceChildren();
  head.replaceChildren();
  if (MK.info?.on_phone) {
    f.append(el("span", "mk-where ok", "On your phone"));
    const v = MK.info.vod || {};
    if (v.title) f.append(el("span", "dim mk-small", ` · ${v.title}`));
    head.append(el("span", "pc-badge ok", "On phone"));
  } else {
    f.append(el("span", "mk-where", "PC only"));
    f.append(btn("Send to phone…", "btn ghost small", () => openPhoneModal(MK.path)));
    head.append(btn("Send to phone…", "btn ghost small", () => openPhoneModal(MK.path)));
  }
  head.hidden = !(E.mode === "cut" && E.marks);
}

function selectMarker(id, seek) {
  const m = markerById(id);
  if (!m) return;
  MK.selected = id;
  if (seek) seekTo(m.t);
  renderList();
  renderFlags();
  renderMiniTicks();
  revealRow(id);
}

// Scroll the marker list (only the list, never the page) so a marker's row is
// in view, centered when it has to move. In the Script tab, its list.
function revealRow(id) {
  if (E.hosted) scReveal(id);         // script.js
  revealIn($("mkList"), id);
}

function revealIn(box, id) {
  const row = box.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!row) return;
  const b = box.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  if (r.top >= b.top && r.bottom <= b.bottom) return;
  box.scrollTo({ top: box.scrollTop + (r.top - b.top) - (b.height - r.height) / 2, behavior: "smooth" });
}

function seekTo(t) {
  t = clamp(t, 0, S.meta.dur);
  vid.currentTime = t;
  if (t < E.viewStart || t > E.viewEnd) ensureVisible(t, t);
}

function seekBy(d) {
  seekTo(vid.currentTime + d);
}

function jumpMarker(dir) {
  const list = MK.markers.filter(passes);
  if (!list.length) return;
  const t = vid.currentTime;
  const tol = vid.paused ? 0.05 : 0.4;
  const m = dir > 0 ? list.find((x) => x.t > t + tol) : [...list].reverse().find((x) => x.t < t - tol);
  if (m) selectMarker(m.id, true);
}

/* ================= flags on the timeline and minimap ================= */

const FLAGS = new Map();        // id -> element, reused so a drag never loses its element
const BANDS = new Map();        // id -> a marker's clip region band

// A marker's clip region as [start, end] in recording time, or null. Saved as
// pre / post (seconds before and after the marker), so it moves with the
// marker; while it or the marker is being dragged, the live values.
function regionOf(m) {
  const sp = MK.span && MK.span.id === m.id ? MK.span : m;
  const pre = sp.pre || 0;
  const post = sp.post || 0;
  if (!(pre > 0 || post > 0)) return null;
  const t = MK.drag && MK.drag.id === m.id ? MK.drag.at : m.t;
  return [Math.max(0, t - pre), Math.min(S.meta?.dur ?? Infinity, t + post)];
}

const fmtLen = (sec) => (sec < 60 ? `${sec.toFixed(1)}s` : fmtTime(sec));

function regionEdge(side) {
  const e = el("div", "mregion-edge");
  e.dataset.side = side;
  e.title = side === "pre" ? "Drag to move where the clip starts" : "Drag to move where the clip ends";
  return e;
}

function renderFlags() {
  const layer = $("markLayer");
  if (!mkShown() || !S.meta) { layer.replaceChildren(); FLAGS.clear(); BANDS.clear(); return; }
  const span = viewSpan();
  const keep = new Set();
  for (const m of MK.markers) {
    const moving = MK.drag && MK.drag.id === m.id;
    const t = moving ? MK.drag.at : m.t;
    const r = regionOf(m);
    const near = (a, b) => b >= E.viewStart - span * 0.02 && a <= E.viewEnd + span * 0.02;
    if (!moving && !near(t, t) && !(r && near(r[0], r[1]))) continue;
    keep.add(m.id);
    let b = BANDS.get(m.id);
    if (r) {
      if (!b) {
        b = el("div", "mregion");
        b.dataset.id = m.id;
        b.append(regionEdge("pre"), regionEdge("post"));
        layer.prepend(b);              // under the flags
        BANDS.set(m.id, b);
      }
      b.className = "mregion" + (passes(m) ? "" : " dim") + (m.id === MK.selected ? " sel" : "");
      b.style.left = xOfT(r[0]) + "px";
      b.style.width = Math.max(2, xOfT(r[1]) - xOfT(r[0])) + "px";
      b.style.setProperty("--mc", colorHex(m.color));
    } else if (b) {
      b.remove();
      BANDS.delete(m.id);
    }
    let f = FLAGS.get(m.id);
    if (!f) {
      f = el("div", "mflag");
      f.dataset.id = m.id;
      f.append(el("div", "mflag-head"));
      layer.append(f);
      FLAGS.set(m.id, f);
    }
    f.className = "mflag" + (m.id === MK.selected ? " sel" : "") + (passes(m) ? "" : " dim")
      + (moving ? " moving" : "") + (m.id === MK.nearId ? " near" : "");
    f.style.left = xOfT(t) + "px";
    f.style.setProperty("--mc", colorHex(m.color));
    const sfx = m.tags.filter((x) => x.suffix).map((x) => x.suffix).join(" ");
    const sizing = MK.span && MK.span.id === m.id;
    f.firstChild.textContent = moving ? fmtTime(t, true) : sizing ? (r ? fmtLen(r[1] - r[0]) : "0s") : sfx;
    f.title = `${fmtTime(m.t, true)}${m.note ? " · " + m.note : ""}${sfx ? " · " + sfx : ""}` +
      (r ? `\nClip ${fmtTime(r[0], true)} to ${fmtTime(r[1], true)} (${fmtLen(r[1] - r[0])})` : "") +
      "\nDrag to move it, alt+drag to set its clip, double-click to edit";
  }
  for (const [id, f] of FLAGS) {
    if (!keep.has(id)) { f.remove(); FLAGS.delete(id); }
  }
  for (const [id, b] of BANDS) {
    if (!keep.has(id)) { b.remove(); BANDS.delete(id); }
  }
}

function renderMiniTicks() {
  const box = $("miniMarks");
  box.replaceChildren();
  if (!mkShown() || !S.meta) return;
  const full = S.meta.dur || 1;
  for (const m of MK.markers) {
    const t = MK.drag && MK.drag.id === m.id ? MK.drag.at : m.t;
    const r = regionOf(m);
    if (r) {
      const band = el("div", "mtick-region" + (passes(m) ? "" : " dim"));
      band.style.left = `${(r[0] / full) * 100}%`;
      band.style.width = `${((r[1] - r[0]) / full) * 100}%`;
      band.style.setProperty("--mc", colorHex(m.color));
      box.append(band);
    }
    const tick = el("div", "mtick" + (passes(m) ? "" : " dim") + (m.id === MK.selected ? " sel" : ""));
    tick.style.left = `${(t / full) * 100}%`;
    tick.style.setProperty("--mc", colorHex(m.color));
    box.append(tick);
  }
}

// Press a flag: a click selects it and jumps there; dragging it moves the
// marker (playback pauses meanwhile and resumes after). Esc while dragging
// puts it back. The timeline's own scrub never sees these presses.
$("markLayer").addEventListener("pointerdown", (ev) => {
  const edge = ev.target.closest(".mregion-edge");
  const f = edge ? null : ev.target.closest(".mflag");
  if ((!f && !edge) || ev.button !== 0 || !mkShown()) return;
  ev.stopPropagation();
  ev.preventDefault();
  const m = markerById((edge ? edge.parentElement : f).dataset.id);
  if (!m) return;
  if (edge || ev.altKey) {
    regionDrag(ev, m, edge ? edge.dataset.side : null, edge || f);
    return;
  }
  f.setPointerCapture(ev.pointerId);
  // Pressing a flag picks its marker in the list too, scrolled into view.
  MK.selected = m.id;
  renderList();
  renderFlags();
  renderMiniTicks();
  revealRow(m.id);
  const x0 = ev.clientX;
  let dragging = false;
  let done = false;
  const onMove = (mv) => {
    if (!dragging) {
      if (Math.abs(mv.clientX - x0) < 4) return;
      dragging = true;
      MK.drag = { id: m.id, from: m.t, at: m.t, resume: !vid.paused, raw: m.raw };
      vid.pause();
      MK.selected = m.id;
    }
    if (!MK.drag) return;       // Esc cancelled it
    MK.drag.at = clamp(tOfEvent(mv), 0, S.meta.dur);
    renderFlags();
    renderMiniTicks();
  };
  const finish = () => {
    if (done) return;
    done = true;
    f.removeEventListener("pointermove", onMove);
    f.removeEventListener("pointerup", finish);
    f.removeEventListener("lostpointercapture", finish);
    if (!dragging) selectMarker(m.id, true);
    else dropMarker(false);
  };
  f.addEventListener("pointermove", onMove);
  f.addEventListener("pointerup", finish);
  f.addEventListener("lostpointercapture", finish);
});

$("markLayer").addEventListener("dblclick", (ev) => {
  const f = ev.target.closest(".mflag");
  if (f) openEditor(f.dataset.id);
});

async function dropMarker(cancel) {
  const d = MK.drag;
  MK.drag = null;
  if (!d) return;
  if (cancel || Math.abs(d.at - d.from) < 0.01) {
    renderFlags();
    renderMiniTicks();
    if (d.resume) vid.play().catch(() => {});
    return;
  }
  const local = markerById(d.id);
  if (local) {
    local.t = d.at;                   // shows at the new spot while it saves
    MK.markers.sort((a, b) => a.t - b.t);
  }
  renderMarks();
  revealRow(d.id);                    // where it landed in the list
  await inOrder(async () => {
    try {
      const m = await saveMarker({ id: d.id, t: d.at });
      const entry = pushMarkUndo("move marker", d.raw, m);
      marksMsg(`Marker moved to ${fmtTime(m.timestamp, true)}`, { label: "Undo", run: () => inOrder(() => undoMark(entry)) });
      revealRow(d.id);                // again: the list redrew, and the message took some of its height
    } catch (e) {
      marksMsg("Couldn't move it: " + e.message);
      refreshState(true).catch(() => {});
    }
  });
  if (d.resume) vid.play().catch(() => {});
}

/* ================= clip regions =================
   LosslessCut-style: a marker can carry a clip, from a little before it to a
   little after. Alt+drag its flag: left of the marker sets where the clip
   starts, right of it where it ends. Then drag either edge of the band, or
   press I / O at the playhead with the marker selected. Exported from the
   Export box as lossless cuts; in Premiere it's a range marker. */

function regionDrag(ev, m, side, node) {
  node.setPointerCapture(ev.pointerId);
  MK.selected = m.id;
  renderList();
  revealRow(m.id);
  MK.span = { id: m.id, pre: m.pre || 0, post: m.post || 0, raw: m.raw, resume: !vid.paused, moved: false };
  vid.pause();
  renderFlags();
  const onMove = (mv) => {
    const sp = MK.span;
    if (!sp) return;                  // Esc cancelled it
    const t = clamp(tOfEvent(mv), 0, S.meta.dur);
    const which = side || (t < m.t ? "pre" : "post");
    if (which === "pre") sp.pre = Math.max(0, m.t - t);
    else sp.post = Math.max(0, t - m.t);
    sp.moved = true;
    renderFlags();
    renderMiniTicks();
  };
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    node.removeEventListener("pointermove", onMove);
    node.removeEventListener("pointerup", finish);
    node.removeEventListener("lostpointercapture", finish);
    dropSpan(false);
  };
  node.addEventListener("pointermove", onMove);
  node.addEventListener("pointerup", finish);
  node.addEventListener("lostpointercapture", finish);
}

async function dropSpan(cancel) {
  const sp = MK.span;
  MK.span = null;
  if (!sp) return;
  const m = markerById(sp.id);
  const same = m && Math.abs(sp.pre - (m.pre || 0)) < 0.01 && Math.abs(sp.post - (m.post || 0)) < 0.01;
  if (cancel || !sp.moved || !m || same) {
    renderFlags();
    renderMiniTicks();
  } else {
    await setRegion(m, sp.pre, sp.post, sp.raw);
  }
  if (sp.resume) vid.play().catch(() => {});
}

async function setRegion(m, pre, post, raw, label = "set clip") {
  m.pre = pre;                        // shows at once while it saves
  m.post = post;
  renderMarks();
  await inOrder(async () => {
    try {
      const saved = await saveMarker({ id: m.id, pre, post });
      const entry = pushMarkUndo(label, raw, saved);
      const now = markerById(m.id);
      const r = now && regionOf(now);
      const undo = { label: "Undo", run: () => inOrder(() => undoMark(entry)) };
      marksMsg(r ? `Clip ${fmtTime(r[0], true)} to ${fmtTime(r[1], true)} (${fmtLen(r[1] - r[0])})` : "Clip removed", undo);
      revealRow(m.id);
    } catch (e) {
      marksMsg("Couldn't set the clip: " + e.message);
      refreshState(true).catch(() => {});
    }
  });
}

// I / O: the selected marker's clip starts / ends at the playhead.
function regionAtPlayhead(side) {
  const m = markerById(MK.selected || MK.nearId);
  if (!m) { marksMsg("Pick a marker first: click its flag or its row."); return; }
  const p = vid.currentTime;
  if (side === "pre" && p > m.t + 1e-3) { marksMsg("A clip starts before its marker. Put the playhead left of it."); return; }
  if (side === "post" && p < m.t - 1e-3) { marksMsg("A clip ends after its marker. Put the playhead right of it."); return; }
  setRegion(m, side === "pre" ? m.t - p : m.pre || 0, side === "post" ? p - m.t : m.post || 0, m.raw,
    side === "pre" ? "set clip start" : "set clip end");
}

/* ================= exporting clips =================
   Every picked marker's clip, cut from the recording with no re-encode (the
   Cut tab's lossless export, LosslessCut's way), into the Stage 1 folder under
   the recording's name, each named like its marker in Premiere. */

function exportable() {
  return MK.markers.filter((m) => regionOf(m));
}

function openExport(onlyId) {
  const list = exportable();
  MK.exportSel = new Set(onlyId ? [onlyId] : list.filter(passes).map((m) => m.id));
  const stem = (MK.name || "").replace(/\.[^.]+$/, "");
  $("mkExDest").textContent = `${S.config?.stage1_dir || "Stage 1 folder"}/${stem}`;
  for (const id of ["mkExDone", "mkExErr"]) $(id).hidden = true;
  renderExport();
  $("mkExportModal").hidden = false;
}

function closeExport() {
  if (MK.exporting) return;           // let it finish; the box shows the progress
  $("mkExportModal").hidden = true;
}

function renderExport() {
  const box = $("mkExList");
  box.replaceChildren();
  const list = exportable();
  const without = MK.markers.length - list.length;
  $("mkExNote").textContent = without
    ? `${without} marker${without === 1 ? " has" : "s have"} no clip yet (alt+drag a flag, or I / O).`
    : "";
  if (!list.length) box.append(el("div", "empty-seg", "No marker has a clip yet. Alt+drag a flag on the timeline to give it one."));
  for (const m of list) {
    const r = regionOf(m);
    const row = el("label", "mk-ex-row");
    row.style.setProperty("--mc", colorHex(m.color));
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = MK.exportSel.has(m.id);
    cb.addEventListener("change", () => {
      if (cb.checked) MK.exportSel.add(m.id); else MK.exportSel.delete(m.id);
      renderExportFoot();
    });
    row.append(cb, el("span", "mk-time", fmtTime(r[0], true)), el("span", "mk-len", fmtLen(r[1] - r[0])),
      el("span", m.name ? "mk-note" : "mk-note dim", m.name || "no note: named by its time"));
    box.append(row);
  }
  renderExportFoot();
}

function renderExportFoot() {
  const list = exportable();
  const n = list.filter((m) => MK.exportSel.has(m.id)).length;
  $("mkExAll").checked = n > 0 && n === list.length;
  $("mkExAll").indeterminate = n > 0 && n < list.length;
  $("mkExGo").textContent = n === 1 ? "Export 1 clip" : `Export ${n} clips`;
  $("mkExGo").disabled = !n || MK.exporting;
}

async function runExport() {
  const picked = exportable().filter((m) => MK.exportSel.has(m.id));
  if (!picked.length || MK.exporting) return;
  MK.exporting = true;
  renderExportFoot();
  for (const id of ["mkExDone", "mkExErr"]) $(id).hidden = true;
  $("mkExProg").hidden = false;
  try {
    const res = await post("/api/export/batch", {
      session_id: S.sessionId,
      mode: "lossless",
      segments: picked.map((m) => {
        const r = regionOf(m);
        return { name: m.name || "", in_s: r[0], out_s: r[1] };
      }),
    });
    const job = await pollJob(res.job_id, (f) => {
      $("mkExFill").style.width = Math.round(f * 100) + "%";
      $("mkExPct").textContent = Math.round(f * 100) + "%";
    });
    const r = job.result || {};
    $("mkExDone").textContent = `Saved ${r.count} of ${r.total}` +
      (r.failed && r.failed.length ? ` · ${r.failed.length} failed: ${r.failed.map((x) => `${x.name} (${x.error})`).join(", ")}` : "");
    $("mkExDone").hidden = false;
  } catch (e) {
    $("mkExErr").textContent = "Export failed: " + e.message;
    $("mkExErr").hidden = false;
  } finally {
    MK.exporting = false;
    $("mkExProg").hidden = true;
    $("mkExFill").style.width = "0%";
    renderExportFoot();
  }
}

$("mkExportBtn").addEventListener("click", () => openExport());
$("mkExClose").addEventListener("click", closeExport);
$("mkExportModal").addEventListener("click", (ev) => { if (ev.target === $("mkExportModal")) closeExport(); });
$("mkExportModal").addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); closeExport(); }
});
$("mkExAll").addEventListener("change", (ev) => {
  MK.exportSel = new Set(ev.target.checked ? exportable().map((m) => m.id) : []);
  renderExport();
});
$("mkExGo").addEventListener("click", runExport);
$("mkExFolder").addEventListener("click", () =>
  post("/api/marks/export-folder", { path: MK.path }).catch((e) => {
    $("mkExErr").textContent = e.message;
    $("mkExErr").hidden = false;
  }));

/* ================= adding, the note box ================= */

// Like the phone: the marker exists as soon as you press the key, playback
// pauses, and the note box opens. Closing it carries on playing.
async function addMarker() {
  if (MK.ed || MK.adding) return;
  MK.adding = true;
  const t = vid.currentTime;
  const resume = !vid.paused;
  vid.pause();
  try {
    const m = await inOrder(() => saveMarker({ t }));
    pushMarkUndo("add marker", null, m);
    MK.selected = m.id;
    openEditor(m.id, { isNew: true, resume });
  } catch (e) {
    marksMsg("Couldn't add the marker: " + e.message);
    if (resume) vid.play().catch(() => {});
  } finally {
    MK.adding = false;
  }
}

$("mkAddBtn").addEventListener("click", (ev) => { ev.currentTarget.blur(); addMarker(); });

function edChips() {
  return [...MK.ed.extra, ...MK.tags];
}

function openEditor(id, opts = {}) {
  const m = markerById(id);
  if (!m || MK.ed) return;
  MK.ed = {
    id, isNew: !!opts.isNew, resume: !!opts.resume, before: m.raw,
    picked: new Set(m.tags.map((t) => t.id)),
    extra: m.tags.filter((t) => t.deleted),          // deleted from the list, still on this marker
    color: m.color || "",
    clearClip: false,
  };
  MK.selected = id;
  $("mkEdTitle").textContent = `Marker at ${fmtTime(m.t, true)}`;
  $("mkEdNote").value = m.note || "";
  $("mkEdErr").hidden = true;
  $("mkEdNew").hidden = true;
  $("mkEdSave").disabled = false;
  renderEdTags();
  renderEdColor();
  renderEdClip();
  $("mkEditModal").hidden = false;
  placeEditor();
  const note = $("mkEdNote");
  note.focus();
  note.setSelectionRange(note.value.length, note.value.length);
  renderList();
  renderFlags();
}

function renderEdTags() {
  const box = $("mkEdTags");
  box.replaceChildren();
  if (!MK.ed) return;
  edChips().forEach((t, k) => {
    const c = btn("", "mk-chip", () => {
      if (MK.ed.picked.has(t.id)) MK.ed.picked.delete(t.id); else MK.ed.picked.add(t.id);
      renderEdTags();
      $("mkEdNote").focus();
    });
    c.setAttribute("aria-pressed", String(MK.ed.picked.has(t.id)));
    if (k < 9) c.append(el("span", "mk-num", String(k + 1)));
    c.append(el("span", null, t.name));
    if (t.suffix) c.append(el("span", "sfx", t.suffix));
    tintTag(c, t);
    if (t.deleted) c.title = "This tag was deleted from your list; this marker still has it.";
    box.append(c);
  });
  box.append(btn("+ New tag", "mk-chip mk-chip-add", () => {
    $("mkEdNewName").value = "";
    $("mkEdNewSuffix").value = "";
    $("mkEdErr").hidden = true;
    $("mkEdNew").hidden = false;
    $("mkEdNewName").focus();
  }));
}

/* The note box moves: drag its title bar. It opens where it was left (this
   browser remembers), kept on screen; double-click the title bar to put it
   back in the middle. */
const ED_POS = "marks.notePos";

function editorCard() {
  return $("mkEditModal").querySelector(".modal-card");
}

function placeEditor() {
  const card = editorCard();
  let pos = null;
  try { pos = JSON.parse(localStorage.getItem(ED_POS) || "null"); } catch {}
  if (!pos || typeof pos.x !== "number" || typeof pos.y !== "number") {
    card.classList.remove("placed");
    card.style.left = card.style.top = "";
    return;
  }
  card.classList.add("placed");
  const r = card.getBoundingClientRect();
  const { innerWidth, innerHeight } = card.ownerDocument.defaultView;      // the Script pop-out's, when it's there
  card.style.left = clamp(pos.x, 0, Math.max(0, innerWidth - r.width)) + "px";
  card.style.top = clamp(pos.y, 0, Math.max(0, innerHeight - 60)) + "px";   // the title bar stays reachable
}

const edHead = editorCard().querySelector(".mk-ed-head");
edHead.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0 || ev.target.closest("button")) return;
  ev.preventDefault();                 // no text selection, and the note keeps its cursor
  const card = editorCard();
  const r = card.getBoundingClientRect();
  card.classList.add("placed");
  card.style.left = r.left + "px";
  card.style.top = r.top + "px";
  const dx = ev.clientX - r.left;
  const dy = ev.clientY - r.top;
  edHead.setPointerCapture(ev.pointerId);
  const { innerWidth, innerHeight } = card.ownerDocument.defaultView;
  const onMove = (mv) => {
    card.style.left = clamp(mv.clientX - dx, 0, Math.max(0, innerWidth - r.width)) + "px";
    card.style.top = clamp(mv.clientY - dy, 0, Math.max(0, innerHeight - 60)) + "px";
  };
  const onUp = () => {
    edHead.removeEventListener("pointermove", onMove);
    edHead.removeEventListener("pointerup", onUp);
    edHead.removeEventListener("lostpointercapture", onUp);
    try {
      localStorage.setItem(ED_POS, JSON.stringify({ x: parseFloat(card.style.left), y: parseFloat(card.style.top) }));
    } catch {}
  };
  edHead.addEventListener("pointermove", onMove);
  edHead.addEventListener("pointerup", onUp);
  edHead.addEventListener("lostpointercapture", onUp);
});
edHead.addEventListener("dblclick", (ev) => {
  if (ev.target.closest("button")) return;
  try { localStorage.removeItem(ED_POS); } catch {}
  placeEditor();
});

function renderEdClip() {
  const box = $("mkEdClip");
  box.replaceChildren();
  const m = MK.ed && markerById(MK.ed.id);
  if (!m) return;
  const r = regionOf(m);
  if (!r || MK.ed.clearClip) {
    const k = (a) => keyLabel(MK.keys[a] ?? actionDefault(a)) || "–";
    box.append(el("span", "dim", MK.ed.clearClip ? "The clip goes when you save."
      : `No clip. Alt+drag the flag on the timeline, or press ${k("regionIn")} / ${k("regionOut")} at the playhead.`));
    return;
  }
  box.append(el("span", "mk-ed-range", `${fmtTime(r[0], true)} to ${fmtTime(r[1], true)} · ${fmtLen(r[1] - r[0])}`));
  box.append(btn("Remove", "btn ghost small", () => { MK.ed.clearClip = true; renderEdClip(); $("mkEdNote").focus(); }));
  box.append(btn("Export…", "btn ghost small", async () => {
    const id = MK.ed.id;
    await inOrder(() => closeEditor(true));
    if (!MK.ed) openExport(id);
  }));
}

function renderEdColor() {
  if (!MK.ed) return;
  $("mkEdColor").replaceChildren(swatches(MK.ed.color, (id) => {
    MK.ed.color = id;
    renderEdColor();
    $("mkEdNote").focus();
  }, "Marker color"));
}

function toggleEdChip(k) {
  const t = edChips()[k];
  if (!t || !MK.ed) return;
  if (MK.ed.picked.has(t.id)) MK.ed.picked.delete(t.id); else MK.ed.picked.add(t.id);
  renderEdTags();
}

async function closeEditor(save) {
  const ed = MK.ed;
  if (!ed) return;
  if (save) {
    const m = markerById(ed.id);
    const note = $("mkEdNote").value.trim().replace(/\s+/g, " ");
    const ids = edChips().filter((t) => ed.picked.has(t.id)).map((t) => t.id);
    const before = m ? m.tags.map((t) => t.id).sort().join("|") : "";
    if (!m || note !== (m.note || "") || before !== [...ids].sort().join("|") || ed.color !== (m.color || "") || ed.clearClip) {
      $("mkEdSave").disabled = true;
      try {
        const saved = await saveMarker({ id: ed.id, note, tag_ids: ids, color: ed.color,
          ...(ed.clearClip ? { pre: 0, post: 0 } : {}) });
        // A new marker's first note belongs to its "add", so one undo removes it.
        const top = MK.undo[MK.undo.length - 1];
        if (ed.isNew && top && top.label === "add marker" && top.after?.id === ed.id) top.after = saved;
        else pushMarkUndo("edit marker", ed.before, saved);
      } catch (e) {
        $("mkEdErr").textContent = "Couldn't save: " + e.message;
        $("mkEdErr").hidden = false;
        $("mkEdSave").disabled = false;
        return;
      }
    }
  }
  MK.ed = null;
  $("mkEdNote").blur();             // the keys go back to the editor at once
  $("mkEditModal").hidden = true;
  renderMarks();
  if (ed.resume) vid.play().catch(() => {});
}

async function addTagFromEditor() {
  const err = $("mkEdErr");
  err.hidden = true;
  try {
    const res = await post("/api/marks/tags", {
      action: "add", name: $("mkEdNewName").value, suffix: $("mkEdNewSuffix").value,
    });
    MK.tags = res.tags;
    if (MK.ed) MK.ed.picked.add(res.tag_id);
    $("mkEdNew").hidden = true;
    renderEdTags();
    $("mkEdNote").focus();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

$("mkEdSave").addEventListener("click", () => inOrder(() => closeEditor(true)));
$("mkEdCancel").addEventListener("click", () => closeEditor(false));
$("mkEdNewAdd").addEventListener("click", addTagFromEditor);
$("mkEditModal").addEventListener("click", (ev) => {
  if (ev.target === $("mkEditModal")) inOrder(() => closeEditor(true));     // like the phone: tapping away keeps it
});
$("mkEditModal").addEventListener("keydown", (ev) => {
  const inNew = ev.target === $("mkEdNewName") || ev.target === $("mkEdNewSuffix");
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    if (inNew) { $("mkEdNew").hidden = true; $("mkEdNote").focus(); }
    else closeEditor(false);
    return;
  }
  if (ev.altKey && /^Digit[1-9]$/.test(ev.code)) {
    ev.preventDefault();
    toggleEdChip(Number(ev.code.slice(5)) - 1);
    return;
  }
  if (ev.key === "Enter") {
    if (ev.target === $("mkEdNewName")) { ev.preventDefault(); $("mkEdNewSuffix").focus(); return; }
    if (ev.target === $("mkEdNewSuffix")) { ev.preventDefault(); addTagFromEditor(); return; }
    if (ev.target.tagName === "BUTTON") return;
    ev.preventDefault();
    inOrder(() => closeEditor(true));
  }
});
$("mkEdDelete").addEventListener("click", () => inOrder(async () => {
  const ed = MK.ed;
  if (!ed) return;
  const m = markerById(ed.id);
  try {
    const gone = await deleteMarker(ed.id);
    MK.ed = null;
    $("mkEdNote").blur();             // the keys go back to the editor at once
    $("mkEditModal").hidden = true;
    const entry = pushMarkUndo("delete marker", gone, null);
    marksMsg(`Marker at ${fmtTime(m ? m.t : gone.timestamp, true)} deleted`, { label: "Undo", run: () => inOrder(() => undoMark(entry)) });
    renderMarks();
    if (ed.resume) vid.play().catch(() => {});
  } catch (e) {
    $("mkEdErr").textContent = "Couldn't delete: " + e.message;
    $("mkEdErr").hidden = false;
  }
}));

async function deleteSelected() {
  const m = markerById(MK.selected);
  if (!m) return;
  MK.selected = null;
  await inOrder(async () => {
    try {
      const gone = await deleteMarker(m.id);
      const entry = pushMarkUndo("delete marker", gone, null);
      marksMsg(`Marker at ${fmtTime(m.t, true)} deleted`, { label: "Undo", run: () => inOrder(() => undoMark(entry)) });
    } catch (e) {
      marksMsg("Couldn't delete: " + e.message);
    }
  });
}

/* ================= tags ================= */
// Same list as the phone's Tags sheet. Markers point at a tag's id, so a
// rename or new suffix shows on every marker, on the phone and in every CSV.

function openTagsModal() {
  MK.editingTag = null;
  $("mkTagsErr").hidden = true;
  renderTagsModal();
  $("mkTagsModal").hidden = false;
  $("mkTagName").focus();
}

function closeTagsModal() {
  $("mkTagsModal").hidden = true;
  MK.editingTag = null;
}

function tagsErr(msg) {
  $("mkTagsErr").textContent = msg || "";
  $("mkTagsErr").hidden = !msg;
}

async function tagAction(body) {
  tagsErr("");
  try {
    const res = await post("/api/marks/tags", body);
    MK.tags = res.tags;
    MK.editingTag = null;
    renderTagsModal();
    await refreshState(true);      // the markers' names change with their tags
    return res;
  } catch (e) {
    tagsErr(e.message);
    return null;
  }
}

function renderTagsModal() {
  const box = $("mkTagsList");
  box.replaceChildren();
  if (!MK.tags.length) {
    box.append(el("div", "empty-seg", "No tags yet. Add your first one above."));
    return;
  }
  for (const t of MK.tags) {
    if (t.id === MK.editingTag) { box.append(tagEditRow(t)); continue; }
    const row = el("div", "mk-tag-row");
    row.title = "Click to rename it or change its suffix or color";
    const sfx = el("span", "sfx", t.suffix);
    tintTag(sfx, t);
    row.append(el("span", "mk-tag-name", t.name), sfx);
    const del = btn("Delete", "btn ghost small pc-remove", async (ev) => {
      ev.stopPropagation();
      if (!confirm(`Delete the tag "${t.name}" (${t.suffix})?\n\nMarkers that already have it keep it.`)) return;
      await tagAction({ action: "delete", id: t.id });
    });
    row.append(del);
    row.addEventListener("click", () => {
      MK.editingTag = t.id;
      tagsErr("");
      renderTagsModal();
      const input = box.querySelector(".mk-tag-edit input");
      if (input) { input.focus(); input.select(); }
    });
    box.append(row);
  }
}

function tagEditRow(t) {
  const row = el("div", "mk-tag-edit");
  const name = el("input");
  name.type = "text";
  name.maxLength = 40;
  name.value = t.name;
  name.setAttribute("aria-label", "Tag name");
  const suffix = el("input", "mk-suffix-in");
  suffix.type = "text";
  suffix.maxLength = 12;
  suffix.value = t.suffix;
  suffix.spellcheck = false;
  suffix.setAttribute("aria-label", "Suffix");
  let color = t.color || "";
  const colors = el("div", "mk-tag-colors");
  const paint = () => colors.replaceChildren(el("span", "dim mk-small", "Color"), swatches(color, (id) => {
    color = id;
    paint();
  }, "Tag color"));
  paint();
  const save = async () => {
    if (name.value.trim() === t.name && suffix.value.trim().toUpperCase() === t.suffix && color === (t.color || "")) {
      MK.editingTag = null;
      renderTagsModal();
      return;
    }
    const res = await tagAction({ action: "edit", id: t.id, name: name.value, suffix: suffix.value, color });
    if (res) marksMsg(`${name.value.trim()} updated on every marker that has it`);
  };
  const cancel = () => { MK.editingTag = null; tagsErr(""); renderTagsModal(); };
  for (const input of [name, suffix]) {
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); if (input === name) suffix.focus(); else save(); }
      if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); cancel(); }
    });
  }
  row.append(name, suffix, btn("Save", "btn primary small", save), btn("Cancel", "btn ghost small", cancel));
  row.append(colors);
  row.append(el("div", "dim mk-small mk-tag-edit-note", "Changes it on every marker with this tag. Its color only colors the tag."));
  return row;
}

$("mkTagsBtn").addEventListener("click", openTagsModal);
$("mkTagsClose").addEventListener("click", closeTagsModal);
$("mkTagsModal").addEventListener("click", (ev) => { if (ev.target === $("mkTagsModal")) closeTagsModal(); });
$("mkTagsModal").addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); closeTagsModal(); }
});
$("mkTagName").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") { ev.preventDefault(); $("mkTagSuffix").focus(); }
});
$("mkTagsForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const res = await tagAction({ action: "add", name: $("mkTagName").value, suffix: $("mkTagSuffix").value });
  if (res) {
    $("mkTagName").value = "";
    $("mkTagSuffix").value = "";
    $("mkTagName").focus();
  }
});

/* ================= speed ================= */
// The button (and S) steps 1x -> your speed (2x to start) -> 4x -> 1x; the
// arrow next to it picks your speed. Same idea as the phone's button. L
// (Premiere's play key) also steps up a notch each press while playing.

function applyRate() {
  vid.defaultPlaybackRate = MK.rate;
  vid.playbackRate = MK.rate;
  if (!vid.paused) startSources();      // the window mixer's tracks follow
}

function setRate(r) {
  MK.rate = r;
  applyRate();
  renderSpeed();
  if (r >= 3) checkHardwareDecode();
}

/* 4x on a 60 fps recording means decoding 240 frames a second, which takes
   the graphics card. With Chrome's "Use graphics acceleration when
   available" off it decodes on the processor, plays a couple of seconds,
   freezes to catch up, and repeats (Aaron's Chrome, 2026-10-07: 160 to 230 a
   second). So: picking 3x or more on a browser without it says how to turn
   it on, and three stalls within 10 s at that speed drop it to 2x. */
const HW_FIX = "In Chrome: Settings > System > turn on \"Use graphics acceleration when available\" and relaunch (Edge has it on already).";
let hwDecode = null;           // null: not asked yet; then true / false

async function checkHardwareDecode() {
  if (hwDecode === null) {
    try {
      const info = await navigator.mediaCapabilities.decodingInfo({
        type: "file",
        video: { contentType: 'video/mp4; codecs="avc1.640033"', width: vid.videoWidth || 1920,
          height: vid.videoHeight || 1080, bitrate: 45e6, framerate: fps() },
      });
      hwDecode = !!info.powerEfficient;
    } catch {
      hwDecode = true;           // can't tell: say nothing
    }
    if (!hwDecode) marksMsg(`${fmtRate(MK.rate)} may freeze every couple of seconds: this browser is decoding the video ` +
      `without the graphics card. ${HW_FIX}`, null, 12000);
  }
}

const FAST_STALLS = [];
function fastStall() {
  if (MK.rate < 3) return;
  const now = performance.now();
  FAST_STALLS.push(now);
  while (now - FAST_STALLS[0] > 10000) FAST_STALLS.shift();
  if (FAST_STALLS.length < 3) return;
  FAST_STALLS.length = 0;
  const was = MK.rate;
  setRate(2);
  marksMsg(`${fmtRate(was)} kept freezing (the video can't be decoded that fast here), so it's at 2x.` +
    (hwDecode === false ? ` ${HW_FIX}` : ""), null, 12000);
}

function cycleSpeed() {
  setRate(MK.rate === 1 ? MK.altRate : MK.rate < FAST ? FAST : 1);
}

function renderSpeed() {
  const b = $("mkSpeed");
  b.textContent = fmtRate(MK.rate);
  b.classList.toggle("on", MK.rate !== 1);
  const next = MK.rate === 1 ? MK.altRate : MK.rate < FAST ? FAST : 1;
  b.title = `Play at ${fmtRate(next)} (it goes 1x, ${fmtRate(MK.altRate)}, 4x)`;
  for (const o of $("mkSpeedMenu").querySelectorAll("[data-rate]")) {
    o.setAttribute("aria-checked", String(Number(o.dataset.rate) === MK.altRate));
  }
}

function closeSpeedMenu() {
  $("mkSpeedMenu").hidden = true;
  $("mkSpeedPick").setAttribute("aria-expanded", "false");
}

$("mkSpeed").addEventListener("click", (ev) => { ev.currentTarget.blur(); cycleSpeed(); });
$("mkSpeedPick").addEventListener("click", (ev) => {
  ev.stopPropagation();
  ev.currentTarget.blur();
  const menu = $("mkSpeedMenu");
  menu.hidden = !menu.hidden;
  $("mkSpeedPick").setAttribute("aria-expanded", String(!menu.hidden));
});
for (const o of $("mkSpeedMenu").querySelectorAll("[data-rate]")) {
  o.addEventListener("click", (ev) => {
    ev.stopPropagation();
    MK.altRate = Number(o.dataset.rate);
    setRate(MK.altRate);
    closeSpeedMenu();
    savePrefs({ alt_rate: MK.altRate });
    $("kbdHints").textContent = editorHints();
  });
}
document.addEventListener("click", (ev) => {
  if (!$("mkSpeedMenu").hidden && !ev.target.closest(".speed-ctl")) closeSpeedMenu();
});

/* ================= hotkeys ================= */
// Premiere's where there is one (M marker, Shift+M / Ctrl+Shift+M next and
// previous marker, J K L shuttle, = - \ zoom, I / O); every one can be
// changed in the Hotkeys box (the Markers tab of a recording, or Settings),
// saved next to config.json. The cutting and editing keys are in the same
// box, as their own set; in a recording's workspace both sets are live and
// marksClaims() decides the few keys they share. The Script tab's own keys
// (script.js runs them) are a set too, but its player takes the markers' keys,
// so those two share.

const MK_ACTIONS = [
  { id: "play", label: "Play / pause", key: "Space", group: "Playback" },
  { id: "playFwd", label: "Play, then faster each press (up to 4x)", key: "L", group: "Playback" },
  { id: "pause", label: "Pause", key: "K", group: "Playback" },
  { id: "shuttleBack", label: "Back 5 seconds (browsers can't play backwards)", key: "J", group: "Playback" },
  { id: "speed", label: "Speed: 1x, your speed, 4x, round again", key: "S", group: "Playback" },
  { id: "back1", label: "Back 1 second", key: "Left", group: "Playback" },
  { id: "fwd1", label: "Forward 1 second", key: "Right", group: "Playback" },
  { id: "back5", label: "Back 5 seconds", key: "Shift+Left", group: "Playback" },
  { id: "fwd5", label: "Forward 5 seconds", key: "Shift+Right", group: "Playback" },
  { id: "frameBack", label: "Back 1 frame", key: ",", group: "Playback" },
  { id: "frameFwd", label: "Forward 1 frame", key: ".", group: "Playback" },
  { id: "mark", label: "Add a marker (pauses and opens the note box)", key: "M", group: "Markers" },
  { id: "nextMarker", label: "Next marker", key: "Shift+M", group: "Markers" },
  { id: "prevMarker", label: "Previous marker", key: "Ctrl+Shift+M", group: "Markers" },
  { id: "edit", label: "Edit the selected marker", key: "Enter", group: "Markers" },
  { id: "del", label: "Delete the selected marker", key: "Delete", group: "Markers" },
  { id: "undo", label: "Undo", key: "Ctrl+Z", group: "Markers" },
  { id: "redo", label: "Redo", key: "Ctrl+Shift+Z", group: "Markers" },
  { id: "regionIn", label: "The selected marker's clip starts at the playhead", key: "I", group: "Markers" },
  { id: "regionOut", label: "The selected marker's clip ends at the playhead", key: "O", group: "Markers" },
  { id: "exportClips", label: "Export clips (Premiere's Export Media key)", key: "Ctrl+M", group: "Markers" },
  { id: "zoomIn", label: "Zoom in", key: "=", group: "Timeline" },
  { id: "zoomOut", label: "Zoom out", key: "-", group: "Timeline" },
  { id: "zoomFit", label: "Show the whole recording", key: "\\", group: "Timeline" },
  { id: "talkPrev", label: "Previous talking part", key: "Shift+A", group: "Timeline" },
  { id: "talkNext", label: "Next talking part", key: "Shift+D", group: "Timeline" },
];

// Script (script.js runs them; see SC_RUN there).
const SC_ACTIONS = [
  { id: "sc.beat", label: "New beat (a But / Therefore pair after the one you're in)", key: "G", group: "But / Therefore" },
];

// Cutting a recording and editing a clip (editor.js runs them; see CUT_RUN there).
const CUT_ACTIONS = [
  { id: "cut.play", label: "Play / pause", key: "Space", group: "Playback" },
  { id: "cut.back1", label: "Back 1 second", key: "Left", group: "Playback" },
  { id: "cut.fwd1", label: "Forward 1 second", key: "Right", group: "Playback" },
  { id: "cut.back5", label: "Back 5 seconds", key: "Shift+Left", group: "Playback" },
  { id: "cut.fwd5", label: "Forward 5 seconds", key: "Shift+Right", group: "Playback" },
  { id: "cut.frameBack", label: "Back 1 frame", key: ",", group: "Playback" },
  { id: "cut.frameFwd", label: "Forward 1 frame", key: ".", group: "Playback" },
  { id: "cut.in", label: "Set the in point", key: "I", group: "Segments" },
  { id: "cut.in2", label: "Set the in point (second key)", key: "[", group: "Segments" },
  { id: "cut.out", label: "Set the out point", key: "O", group: "Segments" },
  { id: "cut.out2", label: "Set the out point (second key)", key: "]", group: "Segments" },
  { id: "cut.newSeg", label: "New segment", key: "N", group: "Segments" },
  { id: "cut.undo", label: "Undo", key: "Ctrl+Z", group: "Segments" },
  { id: "cut.redo", label: "Redo", key: "Ctrl+Shift+Z", group: "Segments" },
  { id: "cut.redo2", label: "Redo (second key)", key: "Ctrl+Y", group: "Segments" },
  { id: "cut.talkPrev", label: "Previous talking part", key: "Shift+A", group: "Talking parts" },
  { id: "cut.talkNext", label: "Next talking part", key: "Shift+D", group: "Talking parts" },
  { id: "cut.talkSeg", label: "Talking part at the playhead into a segment", key: "Shift+S", group: "Talking parts" },
];

const KEY_SETS = [
  { name: "Markers", actions: MK_ACTIONS },
  { name: "Script", actions: SC_ACTIONS, with: "Markers" },
  { name: "Cutting and editing", actions: CUT_ACTIONS },
];
const ALL_ACTIONS = KEY_SETS.flatMap((set) => set.actions.map((a) => ({ ...a, set: set.name })));
const actionDefault = (id) => (ALL_ACTIONS.find((a) => a.id === id) || {}).key || "";
// Two sets live on the same screen, where one key can only do one thing.
const keysShared = (a, b) => a === b ||
  KEY_SETS.some((k) => (k.name === a && k.with === b) || (k.name === b && k.with === a));
const fps = () => S.meta?.source_info?.fps || 60;

const MK_RUN = {
  play: () => togglePlay(),
  playFwd: () => {
    if (vid.paused) { vid.play().catch(() => {}); return; }
    const next = SPEEDS.find((r) => r > MK.rate + 1e-6);
    if (next) setRate(next);
  },
  pause: () => vid.pause(),
  shuttleBack: () => seekBy(-5),
  speed: () => cycleSpeed(),
  back1: () => seekBy(-1),
  fwd1: () => seekBy(1),
  back5: () => seekBy(-5),
  fwd5: () => seekBy(5),
  frameBack: () => seekBy(-1 / fps()),
  frameFwd: () => seekBy(1 / fps()),
  mark: () => addMarker(),
  nextMarker: () => jumpMarker(1),
  prevMarker: () => jumpMarker(-1),
  edit: () => {
    const id = MK.selected || MK.nearId;
    if (id) openEditor(id);
  },
  del: () => deleteSelected(),
  undo: () => inOrder(() => undoMark()),
  redo: () => inOrder(() => redoMark()),
  regionIn: () => regionAtPlayhead("pre"),
  regionOut: () => regionAtPlayhead("post"),
  exportClips: () => openExport(),
  zoomIn: () => zoomAtPlayhead(0.5),
  zoomOut: () => zoomAtPlayhead(2),
  zoomFit: () => { setView(0, S.meta.dur); redrawTimeline(); },
  talkPrev: () => jumpRegion(-1),
  talkNext: () => jumpRegion(1),
};

function zoomAtPlayhead(factor) {
  const t = vid.currentTime;
  zoomBy(factor, t >= E.viewStart && t <= E.viewEnd ? t : undefined);
}

// Physical keys, so Shift+, is "Shift+," rather than "<" and the layout of the
// keyboard doesn't matter.
const CODE_NAMES = {
  Space: "Space", ArrowLeft: "Left", ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down",
  Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Semicolon: ";", Quote: "'", Backquote: "`",
  BracketLeft: "[", BracketRight: "]", Minus: "-", Equal: "=", Enter: "Enter", NumpadEnter: "Enter",
  Delete: "Delete", Backspace: "Backspace", Tab: "Tab", Home: "Home", End: "End",
  PageUp: "PageUp", PageDown: "PageDown", Insert: "Insert",
  NumpadAdd: "Num+", NumpadSubtract: "Num-", NumpadMultiply: "Num*", NumpadDivide: "Num/",
  NumpadDecimal: "Num.",
};
const SHOWN = { Left: "←", Right: "→", Up: "↑", Down: "↓" };

function comboOf(ev) {
  if (["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock"].includes(ev.key)) return null;
  let k = CODE_NAMES[ev.code];
  if (!k) {
    const m = /^(?:Key([A-Z])|Digit(\d)|Numpad(\d)|(F\d{1,2}))$/.exec(ev.code || "");
    k = m ? (m[1] || m[2] || (m[3] && `Num${m[3]}`) || m[4]) : (ev.key.length === 1 ? ev.key.toUpperCase() : ev.key);
  }
  if (k === "Escape") return "Escape";
  return [ev.ctrlKey || ev.metaKey ? "Ctrl" : "", ev.altKey ? "Alt" : "", ev.shiftKey ? "Shift" : "", k]
    .filter(Boolean).join("+");
}

function keyLabel(combo) {
  if (!combo) return "";
  return combo.split("+").map((p) => SHOWN[p] || p).join("+").replace(/\+\+$/, "++");
}

function rebuildKeys() {
  MK.byCombo = new Map();
  MK.cutByCombo = new Map();
  MK.scByCombo = new Map();
  for (const [actions, map] of [[MK_ACTIONS, MK.byCombo], [CUT_ACTIONS, MK.cutByCombo], [SC_ACTIONS, MK.scByCombo]]) {
    for (const a of actions) {
      const c = MK.keys[a.id] ?? a.key;
      if (c) map.set(c, a.id);
    }
  }
}

// The Cut / Edit tabs' action for a key press, if any (editor.js asks).
function cutAction(ev) {
  const combo = comboOf(ev);
  return combo ? MK.cutByCombo.get(combo) || null : null;
}

// The Script tab's (script.js asks).
function scAction(ev) {
  const combo = comboOf(ev);
  return combo ? MK.scByCombo?.get(combo) || null : null;
}

async function loadPrefs() {
  try {
    const p = await api("/api/marks/prefs");
    MK.keys = p.keys || {};
    MK.altRate = p.alt_rate || 2;
  } catch {
    MK.keys = {};
  }
  rebuildKeys();
}

async function savePrefs(body) {
  try {
    await post("/api/marks/prefs", body);
  } catch (e) {
    marksMsg("Couldn't save that setting: " + e.message);
  }
}

document.addEventListener("keydown", (ev) => {
  if (!markActive() || MK.capture) return;
  // Esc closes this tab's boxes wherever the focus ended up (a re-render can
  // drop it on the page); inside them, their own handlers already took it.
  if (ev.key === "Escape") {
    if (!$("mkExportModal").hidden) { ev.preventDefault(); closeExport(); return; }
    if (!$("mkTagsModal").hidden) { ev.preventDefault(); closeTagsModal(); return; }
    if (!$("mkKeysModal").hidden) { ev.preventDefault(); closeKeysModal(); return; }
    if (!$("mkEditModal").hidden) { ev.preventDefault(); closeEditor(false); return; }
  }
  if (document.querySelector(".modal:not([hidden])")) return;   // the dialogs handle their own keys
  if (typingIn(document.activeElement)) return;
  const combo = comboOf(ev);
  if (!combo) return;
  if (combo === "Escape") {
    if (MK.drag) { ev.preventDefault(); dropMarker(true); }
    else if (MK.span) { ev.preventDefault(); dropSpan(true); }
    else if (!$("mkSpeedMenu").hidden) closeSpeedMenu();
    else if (MK.selected) { MK.selected = null; renderMarks(); }
    return;
  }
  // A recording's workspace: the Cut keys run the rest (editor.js).
  if (E.mode === "cut" && !marksClaims(ev)) return;
  const action = MK.byCombo.get(combo);
  if (!action) return;
  ev.preventDefault();
  // A clicked button keeps focus, and Space/Enter would press it again.
  if (document.activeElement?.tagName === "BUTTON") document.activeElement.blur();
  if (ev.repeat && ["mark", "edit", "del", "undo", "redo", "speed", "playFwd", "play"].includes(action)) return;
  MK_RUN[action]();
});

/* Hotkeys box. Click a key, press the new one. */

function openKeysModal() {
  MK.capture = null;
  $("mkKeysNote").textContent = "";
  renderKeysModal();
  $("mkKeysModal").hidden = false;
}

function closeKeysModal() {
  MK.capture = null;
  $("mkKeysModal").hidden = true;
  if (E.active) $("kbdHints").textContent = editorHints();
  if (markActive()) renderList();
}

function renderKeysModal() {
  const box = $("mkKeysList");
  box.replaceChildren();
  let set = null;
  let group = null;
  for (const a of ALL_ACTIONS) {
    if (a.set !== set) {
      set = a.set;
      group = null;
      box.append(el("div", "mk-keys-set", set));
    }
    if (a.group !== group) {
      group = a.group;
      box.append(el("div", "mk-keys-group", group));
    }
    const combo = MK.keys[a.id] ?? a.key;
    const row = el("div", "mk-key-row");
    row.append(el("span", "mk-key-label", a.label));
    const k = btn(MK.capture === a.id ? "Press a key…" : keyLabel(combo) || "none",
      "mk-key" + (MK.capture === a.id ? " capturing" : "") + (combo ? "" : " unset"), () => {
        MK.capture = a.id;
        $("mkKeysNote").textContent = "";
        renderKeysModal();
      });
    k.title = "Click, then press the new key";
    row.append(k);
    row.append(btn("×", "mk-key-clear", () => setKey(a.id, "")));
    row.lastChild.title = "No key for this";
    row.lastChild.disabled = !combo;
    box.append(row);
  }
}

function setKey(id, combo) {
  let note = "";
  const set = (ALL_ACTIONS.find((a) => a.id === id) || {}).set;
  if (combo) {
    for (const a of ALL_ACTIONS) {
      if (a.id !== id && keysShared(a.set, set) && (MK.keys[a.id] ?? a.key) === combo) {
        MK.keys[a.id] = "";
        note = `${keyLabel(combo)} was on "${a.label}"${a.set === set ? "" : ` (${a.set})`}, which has no key now.`;
      }
    }
  }
  MK.keys[id] = combo;
  MK.capture = null;
  rebuildKeys();
  renderKeysModal();
  $("mkKeysNote").textContent = note;
  savePrefs({ keys: MK.keys });
}

window.addEventListener("keydown", (ev) => {
  if (!MK.capture || $("mkKeysModal").hidden) return;
  ev.preventDefault();
  ev.stopPropagation();
  const combo = comboOf(ev);
  if (!combo) return;                     // a modifier on its own: wait for the key
  if (combo === "Escape") {
    MK.capture = null;
    renderKeysModal();
    return;
  }
  setKey(MK.capture, combo);
}, true);

$("mkKeysBtn").addEventListener("click", openKeysModal);
$("mkKeysClose").addEventListener("click", closeKeysModal);
$("mkKeysModal").addEventListener("click", (ev) => { if (ev.target === $("mkKeysModal")) closeKeysModal(); });
$("mkKeysModal").addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !MK.capture) { ev.preventDefault(); ev.stopPropagation(); closeKeysModal(); }
});
$("mkKeysReset").addEventListener("click", () => {
  MK.keys = {};
  MK.capture = null;
  rebuildKeys();
  renderKeysModal();
  $("mkKeysNote").textContent = "Back to the defaults.";
  savePrefs({ keys: {} });
});

/* ================= playback log =================
   Each time the video runs dry while marking (the browser pauses picture and
   sound to catch up), what it had at that moment goes to the clip editor's
   marks_playback.log: how far ahead it had loaded, frames decoded and
   dropped, the speed, and samples from the seconds before. Loaded-ahead near
   zero means the file isn't arriving fast enough; plenty loaded but stalling
   means decoding can't keep up. Pauses from a seek don't count. */
const PB = { samples: [], seekAt: 0, stallAt: 0, stall: null, timer: 0 };

function pbAhead() {
  const t = vid.currentTime;
  for (let i = 0; i < vid.buffered.length; i++) {
    if (vid.buffered.start(i) <= t + 0.1 && vid.buffered.end(i) >= t) return +(vid.buffered.end(i) - t).toFixed(2);
  }
  return 0;
}

function pbSnap() {
  const q = vid.getVideoPlaybackQuality ? vid.getVideoPlaybackQuality() : {};
  return { at: Math.round(performance.now()), t: +vid.currentTime.toFixed(2), rate: vid.playbackRate, ahead: pbAhead(),
    ready: vid.readyState, frames: q.totalVideoFrames, dropped: q.droppedVideoFrames };
}

vid.addEventListener("seeking", () => { PB.seekAt = performance.now(); });
vid.addEventListener("play", () => {
  clearInterval(PB.timer);
  PB.samples = [];
  PB.timer = setInterval(() => {
    if (vid.paused || !mkLive()) return;
    PB.samples.push(pbSnap());
    if (PB.samples.length > 12) PB.samples.shift();
  }, 250);
});
vid.addEventListener("pause", () => clearInterval(PB.timer));
vid.addEventListener("waiting", () => {
  if (!mkLive() || vid.paused || performance.now() - PB.seekAt < 1500) return;
  PB.stall = { start: pbSnap(), before: PB.samples.slice() };
  fastStall();
});
vid.addEventListener("playing", () => {
  const st = PB.stall;
  PB.stall = null;
  if (!st || !mkLive()) return;
  post("/api/marks/playback-log", {
    when: new Date().toISOString(), browser: navigator.userAgent, file: MK.name,
    stalled_ms: Math.round(performance.now() - st.start.at), start: st.start, end: pbSnap(), before: st.before,
  }).catch(() => {});
});

/* ================= where you left off ================= */
// Per recording, in this browser only: a convenience, like the phone's.

function savePos() {
  if (!MK.path || !S.meta || !mkLive()) return;
  try {
    const all = JSON.parse(localStorage.getItem("marks.pos") || "{}");
    all[MK.path] = vid.currentTime;
    const keys = Object.keys(all);
    if (keys.length > 40) delete all[keys[0]];
    localStorage.setItem("marks.pos", JSON.stringify(all));
  } catch {}
}

function restorePos() {
  try {
    const t = JSON.parse(localStorage.getItem("marks.pos") || "{}")[MK.path];
    if (typeof t === "number" && t > 0 && t < S.meta.dur) vid.currentTime = t;
  } catch {}
}

window.addEventListener("beforeunload", savePos);

// The Cut and Edit tabs use the same saved keys, so they load with the page.
loadPrefs();
