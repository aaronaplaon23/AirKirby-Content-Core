/* Clip Editor -- editor screen.
   Crop boxes are stored NORMALIZED (0..1 of the source frame), so the proxy
   resolution never affects export accuracy. Ratio math works because the
   stage div has the exact aspect ratio of the source video.

   Audio preview: proxy video is silent; the 4 extracted tracks play through
   Web Audio (one GainNode per track) kept in sync with the video element. */

const E = {
  active: false,
  mode: "cut",          // mirrors S.mode: "cut" (stage 1) | "edit" (stage 2) | "live" (horizontal)
  layout: "landscape",
  crops: {},            // role -> {x,y,w,h} normalized to the SOURCE frame
  divider: 0.35,        // stacked: facecam fraction of output height
  mainScale: 1,         // portrait: size of the centered main crop
  outH: 1920,           // portrait: 1920 (9:16), 1350 (4:5) or 1080 (1:1)
  blurBg: true,         // portrait: blurred cover-fill plate vs flat black
  facecam: false,       // portrait: composite the facecam crop on top
  // Overlays are normalized to the OUTPUT frame, not the source, because they
  // are placed on the composed result. One setting therefore reads the same in
  // landscape and portrait.
  faceBox: { x: 0.05, y: 0.62, w: 0.28 },
  // `w` matches faceBox so one drag routine handles both; it's sent to the
  // server as `scale`, which is what the exporter's contract calls it.
  // Defaults to filling the frame -- the art is a full 1080x1920 plate, not a
  // corner badge, so 100% is the resting state.
  watermark: { enabled: false, x: 0, y: 0, w: 1 },
  wmAspect: 0.5625,     // from the PNG, so the drag box matches the real art
  wmExists: false,
  tracks: [],           // [{enabled, solo, volume}]
  inS: 0,
  outS: 0,
  raf: 0,
  nAudio: 0,
  viewStart: 0,          // timeline zoom window, in seconds
  viewEnd: 0,            // a full-VOD session can be hours long, so the
                          // timeline maps this window to pixels, not [0,dur]
  segments: [],         // [{id, name, inS, outS}] -- persisted to the session
  selectedSeg: null,
  peakMax: [],          // per-track loudest sample, for waveform normalization
  peaksBusy: new Set(), // tracks currently being generated
  sourceBacked: false,  // playing the recording itself, nothing extracted
  window: null,         // {start, dur, tracks} of the loaded mixer window
  mixerBusy: false,
  hunt: null,           // talk-region detection state -- see HUNT below
  undo: [],             // segment-list snapshots, newest last
  redo: [],
  hosted: false,        // the Script tab has borrowed the player + timeline (script.js)
  marks: false,         // cut mode on a recording: its workspace, markers beside the segments
};

/* A recording's workspace: what's drawn on the timeline. Each one off hides
   that layer and the controls that only serve it. Remembered in this browser. */
const SHOW = { markers: true, talk: true, twitch: true };
try { Object.assign(SHOW, JSON.parse(localStorage.getItem("workspace.show") || "{}")); } catch {}
const talkShown = () => !E.marks || SHOW.talk;

// Where the editor is on screen: its own screen, or (mark mode) the Script
// tab's workspace, which borrows the video and the timeline panel.
const editorShown = () => !$("screen-editor").hidden
  || (E.hosted && !$("screen-script").hidden && !$("scWork").hidden);

// Waveform display only. Normalizing scales each track to its own loudest
// peak, so a quiet mic lane stays readable next to loud gameplay.
const WAVE = { normalize: true, gain: 1 };

const AE = {              // audio engine
  ctx: null,
  master: null,           // volume slider, after every track's gain
  gains: [],
  buffers: [],
  sources: null,
  startedCtx: 0,
  startedVid: 0,
  driftTimer: 0,
  ready: false,
};

const vid = $("vid");
const OUT_W = { landscape: 1920, portrait: 1080, stacked: 1080 };
const OUT_H = { landscape: 1080, portrait: 1920, stacked: 1920 };

/* Portrait can deliver 4:5 (1080x1350) or 1:1 (1080x1080) instead of full
   9:16, so its output height comes from state, not the table. Everything
   normalized to the output frame -- watermark, facecam placement, guides --
   reads it through here. */
const OUT_HEIGHTS = [1920, 1350, 1080];
// Only the real frame heights; a preset saved before 4:5 existed has no out_h
// at all and lands on full 9:16.
function cleanOutH(v) { v = Number(v); return OUT_HEIGHTS.includes(v) ? v : 1920; }
// The timeline editor's frame belongs to the edit, not a piece: a vertical
// edit is 1080 wide at its ratio whatever each piece's layout, so a stacked
// part of a 4:5 video stacks into 1350.
const seqVertical = () => E.mode === "live" && S.format === "vertical";
function outW() { return E.mode === "live" ? (seqVertical() ? 1080 : 1920) : OUT_W[E.layout]; }
function outHpx() {
  if (E.mode === "live") return seqVertical() ? E.outH : 1080;
  return E.layout === "portrait" ? E.outH : OUT_H[E.layout];
}
function outRatio() { return outW() / outHpx(); }

/* On a portrait frame the main crop fills a band the frame's width: 607.5
   tall at 100% (a 16:9 crop) and taller with Main size. It used to keep
   growing past the frame, and since it's always centered, the top and bottom
   got cut evenly off a MAIN box that still showed the whole picture, so no
   placement could bring the bottom back. Main size now stops where the band
   fills the frame, and the MAIN box takes the band's shape, so what it frames
   on the source is exactly what is seen. */
const MAIN_BAND = 1080 * 9 / 16;
// No flat 300% cap: on 9:16 that stopped the band at 1822 of 1920, so a clip
// that is already vertical could never fill the frame.
function mainScaleMax() { return E.outH / MAIN_BAND; }
function mainRatio() { return 1080 / (MAIN_BAND * E.mainScale); }

/* Blur and FaceCam Overlay merged into one "portrait" layout with toggles, and
   Portrait Full was dropped outright. Presets and queued clips saved before
   that still name the old keys, so they are translated on the way in. */
const LEGACY_LAYOUTS = {
  blur:    { layout: "portrait", blurBg: true,  facecam: false },
  facecam: { layout: "portrait", blurBg: false, facecam: true },
  full:    { layout: "portrait", blurBg: false, facecam: false },
};
const TRACK_COLORS = ["#4cc2ff", "#b07cff", "#ffd166", "#6ee7a0", "#ff9e7d", "#7de3ff"];

/* ================= init / teardown ================= */

async function initEditor() {
  E.active = true;
  E.mode = S.mode;
  E.layout = "landscape";
  E.crops = {};
  E.divider = 0.35;
  E.mainScale = 1;
  E.outH = 1920;
  E.blurBg = true;
  E.facecam = false;
  E.faceBox = { x: 0.05, y: 0.62, w: 0.28 };
  E.watermark = { enabled: false, x: 0, y: 0, w: 1 };
  E.wmTouched = false;
  E.inS = 0;
  E.outS = S.meta.dur;
  // A source-backed session opens on the whole recording; the region picker's
  // "shorter window" is now just where the timeline is parked.
  E.viewStart = S.viewInit?.start ?? 0;
  E.viewEnd = Math.min(S.meta.dur, (S.viewInit?.start ?? 0) + (S.viewInit?.dur ?? S.meta.dur));
  S.viewInit = null;
  E.nAudio = S.meta.source_info.audio_streams.length;
  // hidden is display-only: it collapses the waveform lane, never the audio.
  // A hidden track still exports, so hiding can't silently drop a stem.
  E.tracks = Array.from({ length: E.nAudio },
    () => ({ enabled: true, solo: false, volume: 1, hidden: false }));
  // No extracted per-track audio means the mixer is opt-in for a window.
  E.sourceBacked = !!S.meta.source_backed;
  E.window = null;
  E.mixerBusy = false;

  const cut = E.mode === "cut";
  // The Script tab's player: the whole recording, marked rather than cut.
  const mark = E.mode === "mark";
  const edit = E.mode === "edit";
  // A stage 1 clip edited horizontally for AirKirbyLIVE: the Program monitor,
  // the music library and a sequence timeline (sequence.js) replace the rest.
  const live = E.mode === "live";
  // A recording's workspace: cutting with its markers beside the segments.
  const work = cut && E.marks;
  // Stage 1 has no layout/crop/preview; stage 2 has no segment list.
  // The timeline editor (live) makes both formats: the look panel, presets
  // and the source's crop boxes are the vertical editor's, set per piece of
  // the timeline. Horizontal pieces only have the landscape crop.
  const vertical = live && S.format === "vertical";
  $("outputPanel").hidden = !(edit || live);
  $("layoutRow").hidden = !(edit || live);
  $("presetBar").hidden = !(edit || vertical);    // stage 1 has no look to preset
  $("cropLayer").hidden = !(edit || live);
  $("segmentsPanel").hidden = !cut;
  $("exportPanel").hidden = !edit;
  $("lookTarget").hidden = !live;
  $("layoutTabs").hidden = live && !vertical;
  document.querySelector('#layoutTabs [data-layout="landscape"]').hidden = vertical;
  $("srcCanvas").hidden = !live;
  vid.classList.toggle("behind", live);           // the source canvas shows the sequence's frame
  $("outputPanel").querySelector(".panel-title").firstChild.textContent = live ? "Program " : "Output preview ";
  $("timelinePanel").hidden = live;
  $("musicPanel").hidden = $("seqPanel").hidden = $("liveExportPanel").hidden = !live;
  $("screen-editor").classList.toggle("live", live);
  $("ioCtl").hidden = mark;
  $("mkTransport").hidden = !(mark || work);
  $("laneRow").hidden = !mark;
  // Its Script tab shows once it's known a script uses it (script.js, scWorkspaceLink).
  $("wsTabs").hidden = true;
  $("showCtl").hidden = !work;
  $("wsPhone").hidden = !work;
  // Show > Talk replaces the row's own shading switch in the workspace.
  $("huntRow").querySelector(".hunt-show").hidden = work;
  // Hunting drives segment-making, so it rides with the segments panel:
  // stage 2 is trimming one already-cut clip and has nothing to hunt through.
  // Marking keeps the talk jumps (finding moments) but has no segments.
  $("huntMark").hidden = !cut;
  if (mark) E.segments = [];
  applyShow();
  // Every key here can be changed in Settings > Hotkeys (marks.js keeps them).
  $("kbdHints").textContent = editorHints();

  const si = S.meta.source_info;
  if (edit || live) {
    // The name renames on double-click, and that's what Export uses by default.
    const nm = phoneEl("span", "editor-clip-name", S.clip.name);
    clipRenameOn(nm, () => S.clip, clipRenamed);
    $("editorTitle").replaceChildren(nm, ` · ${fmtTime(S.meta.dur)}${live ? ` · ${S.format}` : ""}`);
  } else {
    $("editorTitle").textContent = `${S.recording.name} · ${fmtTime(S.meta.dur)}`;
  }
  $("srcRes").textContent = `${si.width}x${si.height} @ ${Math.round(si.fps)}fps`;
  $("sourceStage").style.aspectRatio = `${si.width} / ${si.height}`;
  // The stage's width cap reads this (style.css): without it a height-capped
  // stage came out wider than the video, and the crop boxes, which are placed
  // as fractions of the stage, sat off the picture they crop.
  $("sourceStage").style.setProperty("--src-ar", si.width / si.height);
  monZoomReset();               // a new clip opens at fit
  $("timeTotal").textContent = fmtTime(S.meta.dur);

  // Stage 1 plays the stream-copied region; stage 2 streams the clip itself.
  vid.src = S.meta.media
    ? `/sessions/${S.sessionId}/${S.meta.media}`
    : `/api/media?path=${encodeURIComponent(S.meta.src)}`;
  await new Promise((res, rej) => {
    vid.onloadedmetadata = res;
    // Stage 1 plays the recording as-is, so an exotic codec fails here rather
    // than being papered over by a re-encode. Aaron's OBS output (H.264/AAC in
    // MKV or MP4) is verified playable; say what to do if something else isn't.
    vid.onerror = () => rej(new Error(
      E.sourceBacked
        ? "this browser can't play the recording directly (codec or container " +
          "unsupported). Cut a short region from it first, or re-encode it."
        : "video failed to load"));
  });

  // Lanes need real height to read like Premiere's; scale with track count.
  syncTimelineHeight();
  // S.peaks is sparse -- a track is null until its waveform is generated.
  if (!Array.isArray(S.peaks) || S.peaks.length !== E.nAudio) {
    S.peaks = Array.from({ length: E.nAudio }, (_, i) => S.peaks?.[i] ?? null);
  }
  E.peaksBusy = new Set();
  recomputePeakMax();
  E.hunt = null;       // never carry the previous recording's regions over
  initHunt();          // no-op unless this session already has the mic lane

  setLayout("landscape", true);
  buildAudioRows();
  updateWaveGenCount();
  drawWaveforms();
  renderMinimap();
  updateZoomLabel();
  if (cut) {
    await loadSegments();
    if (typeof initClips === "function") initClips();    // clips.js; loads in the background
  } else if (edit || live) {
    $("presetNote").textContent = "";
    // Watermark first: presets refuse to enable art that isn't on disk, so
    // E.wmExists has to be known before a preset can be applied.
    await loadWatermark();
    $("wmChk").checked = false;
    $("wmSizeWrap").hidden = true;
    syncMainScale();            // back to 100%, and the 9:16 slider range
    $("ratioSelect").value = "1920";
    $("blurBgChk").checked = true;
    $("facecamChk").checked = false;
    $("guideSelect").value = guideMode;
    renderGuides();
    if (edit) setAddBtnMode(false);       // every clip opens on "add", not "run the queue"
    await Promise.all([loadPresets(), edit ? loadExportQueue() : null]);
    renderOutOverlays();
  }
  updateInOutUI();
  updateExportSummary();
  refreshExports();
  for (const id of ["exportDone", "exportError", "batchDone", "batchError"]) $(id).hidden = true;

  // Audio. A source-backed session has no extracted tracks, so preview runs
  // on the video element's own audio until a window mixer is loaded.
  AE.ready = false;
  stopSources();
  if (E.sourceBacked) {
    vid.muted = false;
    $("playBtn").textContent = "Play";
    $("playBtn").disabled = false;
  } else if (live) {
    vid.muted = true;           // sequence.js decodes only the tracks it plays
  } else {
    vid.muted = true;
    $("playBtn").textContent = "Loading audio…";
    $("playBtn").disabled = true;
    await loadAudio();
    $("playBtn").textContent = "Play";
    $("playBtn").disabled = false;
  }
  updateMixerUI();

  cancelAnimationFrame(E.raf);
  rafLoop();

  // Stage 2 only: stage 1 is a whole VOD, where auto-generating anything means
  // a minute of ffmpeg on a lane that may never be looked at. Marking picks
  // its own lanes (the phone's waveforms when the clip has them).
  if (edit) autoGenerateWaveform();
  if (mark || work) await initMarks();
  if (work) scWorkspaceLink(MK.clipId);
  if (live) await initSequence();
}

// Everything already showing the old name picks up the new one, unless it was
// named by hand: the server renamed a queued export the same way.
function clipRenamed(old, name) {
  if (old === name) return;
  $("crumb").textContent = name;
  for (const i of EXPORT_QUEUE) if (normPath(i.path) === normPath(S.clip?.path) && i.name === old) i.name = name;
  renderExportQueue();
  if (E.mode === "live") sqRenderQueue();
  if (E.mode === "live" && $("liveName").value.trim() === old) $("liveName").value = name;
}

function teardownEditor() {
  if (!E.active) return;
  if (typeof teardownClips === "function") teardownClips();
  if (E.mode === "mark" || E.marks) teardownMarks();
  if (E.mode === "live") teardownSequence();
  E.active = false;
  E.marks = false;
  $("wsTabs").hidden = $("showCtl").hidden = $("wsPhone").hidden = true;
  cancelAnimationFrame(E.raf);
  stopSources();
  clearInterval(AE.driftTimer);
  AE.ready = false;
  AE.buffers = [];
  E.window = null;
  vid.pause();
  vid.muted = true;         // next session decides for itself
  vid.removeAttribute("src");
  vid.load();
}
window.teardownEditor = teardownEditor;

/* ================= a recording's workspace ================= */

// Show > Markers / Talk / Twitch clips. Markers off: no flags, no Markers tab,
// no + Marker, and their keys go quiet; Talk off: no shading, no talk row.
function applyShow() {
  const work = E.mode === "cut" && E.marks;
  for (const b of $("showCtl").querySelectorAll(".show-chip")) {
    b.setAttribute("aria-pressed", String(!!SHOW[b.dataset.show]));
  }
  $("huntRow").hidden = E.mode === "edit" || !talkShown();
  $("clipLayer").hidden = work && !SHOW.twitch;
  $("paneMarksTab").hidden = !(work && SHOW.markers);
  $("mkAddBtn").hidden = work && !SHOW.markers;
  if (work && !SHOW.markers && TC.pane === "marks") showPane("segs");
}

document.querySelectorAll("#showCtl .show-chip").forEach((b) => b.addEventListener("click", () => {
  const what = b.dataset.show;
  SHOW[what] = !SHOW[what];
  try { localStorage.setItem("workspace.show", JSON.stringify(SHOW)); } catch {}
  b.blur();
  if (what === "markers" && !SHOW.markers) MK.selected = null;   // I / O are the segment's again
  applyShow();
  if (!E.active) return;
  if (what === "markers") {
    marksRedraw();
    renderMarks();
    $("kbdHints").textContent = editorHints();
  } else if (what === "talk") {
    drawWaveforms();
    renderMinimap();
  }
}));

/* ================= crop boxes ================= */

function srcAspect() {
  return S.meta.source_info.width / S.meta.source_info.height;
}

// pixel aspect ratio (w/h) each box must keep, per role
function roleRatio(role) {
  switch (role) {
    case "landscape": return 16 / 9;
    case "facecamMain": return mainRatio();
    case "stackTop": return 1080 / (outHpx() * E.divider);
    case "stackBottom": return 1080 / (outHpx() * (1 - E.divider));
    // Square by request. The output overlay box inherits the same ratio, so
    // the facecam reads as a square in the finished frame too.
    case "facecamFace": return 1;
  }
}

// biggest centered box of pixel-ratio r that fits the frame (normalized)
function fitBox(r) {
  const A = srcAspect();
  let w, h;
  if (r >= A) { w = 1; h = A / r; } else { w = r / A; h = 1; }
  return { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
}

function defaultBox(role) {
  if (role === "stackTop" || role === "facecamFace") {
    const r = roleRatio(role);
    const w = 0.35;
    const h = Math.min(1, w * srcAspect() / r);
    return { x: 0.03, y: 0.05, w, h };
  }
  return fitBox(roleRatio(role));
}

// The portrait roles still read "facecam*" because presets and the export
// queue were written against those names before the merge; renaming them would
// orphan every saved crop for nothing.
function activeRoles() {
  if (E.layout === "portrait") {
    return E.facecam ? ["facecamMain", "facecamFace"] : ["facecamMain"];
  }
  return {
    landscape: ["landscape"],
    stacked: ["stackTop", "stackBottom"],
  }[E.layout];
}

const ROLE_TAG = {
  landscape: "CROP", stackTop: "FACECAM", stackBottom: "GAMEPLAY",
  facecamMain: "MAIN", facecamFace: "FACECAM",
};
const ROLE_CLASS = { stackTop: "top", stackBottom: "bottom", facecamFace: "top" };

function renderCropBoxes() {
  const layer = $("cropLayer");
  layer.innerHTML = "";
  for (const role of activeRoles()) {
    if (!E.crops[role]) E.crops[role] = defaultBox(role);
    const el = document.createElement("div");
    el.className = "crop-box " + (ROLE_CLASS[role] || "");
    el.dataset.role = role;
    el.innerHTML = `<div class="tag">${ROLE_TAG[role]}</div>` +
      ["nw", "ne", "sw", "se"].map((c) => `<div class="grip ${c}" data-grip="${c}"></div>`).join("");
    layer.appendChild(el);
    positionBox(el, E.crops[role]);
    bindBoxDrag(el, role);
  }
}

function positionBox(el, b) {
  el.style.left = b.x * 100 + "%";
  el.style.top = b.y * 100 + "%";
  el.style.width = b.w * 100 + "%";
  el.style.height = b.h * 100 + "%";
}

function bindBoxDrag(el, role) {
  el.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    const grip = ev.target.dataset.grip;
    const stage = $("srcZoom").getBoundingClientRect();     // as zoomed (Alt+scroll)
    const start = { ...E.crops[role] };
    const x0 = ev.clientX, y0 = ev.clientY;
    const r = roleRatio(role);          // pixel ratio == display ratio (uniform scale)
    const A = srcAspect();
    const MIN_W = 0.06;
    el.setPointerCapture(ev.pointerId);

    const onMove = (mv) => {
      const dx = (mv.clientX - x0) / stage.width;
      const dy = (mv.clientY - y0) / stage.height;
      const b = E.crops[role];
      if (!grip) {                       // move
        b.x = clamp(start.x + dx, 0, 1 - start.w);
        b.y = clamp(start.y + dy, 0, 1 - start.h);
      } else {                           // resize, ratio locked, anchored at opposite corner
        const anchorX = grip.includes("w") ? start.x + start.w : start.x;
        const anchorY = grip.includes("n") ? start.y + start.h : start.y;
        const px = clamp((mv.clientX - stage.left) / stage.width, 0, 1);
        let w = Math.abs(px - anchorX);
        // clamp by frame bounds on both axes (h tied to w via ratio)
        const maxWx = grip.includes("w") ? anchorX : 1 - anchorX;
        const maxHy = grip.includes("n") ? anchorY : 1 - anchorY;
        const maxWfromH = maxHy * r / A;   // h = w*A/r  ->  w = h*r/A
        w = clamp(w, MIN_W, Math.min(maxWx, maxWfromH));
        const h = w * A / r;
        b.w = w; b.h = h;
        b.x = grip.includes("w") ? anchorX - w : anchorX;
        b.y = grip.includes("n") ? anchorY - h : anchorY;
      }
      positionBox(el, b);
      lookEdited();
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
  });
}

function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }

// Main size or the ratio changed the band's shape: keep the MAIN box's height
// and center and re-derive its width, giving up height only if it would run
// off the sides.
function refitMainBox() {
  const b = E.crops.facecamMain;
  if (!b) return;
  const r = mainRatio(), A = srcAspect();
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  b.w = b.h * r / A;
  if (b.w > 1) { b.w = 1; b.h = A / r; }
  b.x = clamp(cx - b.w / 2, 0, 1 - b.w);
  b.y = clamp(cy - b.h / 2, 0, 1 - b.h);
}

// A look saved before the MAIN box took the band's shape has a 16:9 box and a
// Main size that may zoom past the frame. Shrink the box to the part that was
// actually seen, which renders the same frame, and pull Main size back to the
// band that part fills.
function conformMainBox() {
  const b = E.crops.facecamMain;
  if (!b) return;
  const r = b.w * srcAspect() / b.h;
  const w = 1080 * Math.max(1, E.mainScale * r * 9 / 16);
  const h = w / r;
  const fx = 1080 / w, fy = Math.min(1, E.outH / h);
  E.mainScale = clamp(Math.min(h, E.outH) / MAIN_BAND, 1, mainScaleMax());
  b.x += b.w * (1 - fx) / 2;
  b.y += b.h * (1 - fy) / 2;
  b.w *= fx;
  b.h *= fy;
}

/* ---- a look as data: one piece of the timeline editor carries one ----
   In the shape presets and the exporter use (main_scale, blur_bg...). The
   frame (ratio) and watermark are the edit's, not a piece's. */

function lookOfE() {
  return { layout: E.layout, crops: JSON.parse(JSON.stringify(E.crops)), divider: E.divider,
           main_scale: E.mainScale, blur_bg: E.blurBg, facecam: E.facecam, face_box: { ...E.faceBox } };
}

// Onto the look panel and the crop boxes. A vertical edit's pieces are
// portrait or stacked; a horizontal one's are a landscape crop.
function lookToE(l) {
  l = l || {};
  E.crops = JSON.parse(JSON.stringify(l.crops || {}));
  E.divider = typeof l.divider === "number" ? l.divider : 0.35;
  E.mainScale = Math.max(1, Number(l.main_scale) || 1);
  E.blurBg = l.blur_bg !== false;
  E.facecam = !!l.facecam;
  E.faceBox = { x: 0.05, y: 0.62, w: 0.28, ...(l.face_box || {}) };
  $("dividerSlider").value = Math.round(E.divider * 100);
  $("dividerVal").textContent = Math.round(E.divider * 100) + "%";
  $("blurBgChk").checked = E.blurBg;
  $("facecamChk").checked = E.facecam;
  syncMainScale();
  refitMainBox();
  const lay = !seqVertical() ? "landscape" : l.layout === "stacked" ? "stacked" : "portrait";
  setLayout(lay, true);       // rebuilds the crop boxes (filling any missing) and the overlays
  drawPreview();
}

// A piece's look against the edit's frame as it is now: a new ratio caps
// Main size lower and changes the stacked boxes' shapes, so pieces the look
// panel isn't on are brought into line the way it would do it.
function conformLook(l) {
  if (!l?.crops) return;
  const A = srcAspect();
  l.main_scale = clamp(Number(l.main_scale) || 1, 1, mainScaleMax());
  const m = l.crops.facecamMain;
  if (m) {
    const r = 1080 / (MAIN_BAND * l.main_scale);
    const cx = m.x + m.w / 2, cy = m.y + m.h / 2;
    m.w = m.h * r / A;
    if (m.w > 1) { m.w = 1; m.h = A / r; }
    m.x = clamp(cx - m.w / 2, 0, 1 - m.w);
    m.y = clamp(cy - m.h / 2, 0, 1 - m.h);
  }
  const div = typeof l.divider === "number" ? l.divider : 0.35;
  for (const [role, share] of [["stackTop", div], ["stackBottom", 1 - div]]) {
    const b = l.crops[role];
    if (!b) continue;
    const r = 1080 / (outHpx() * share);
    b.h = clamp(b.w * A / r, 0.02, 1);
    b.w = b.h * r / A;
    b.x = clamp(b.x, 0, 1 - b.w);
    b.y = clamp(b.y, 0, 1 - b.h);
  }
}

// The slider tops out where the band fills the frame, which moves with the ratio.
function syncMainScale() {
  const max = mainScaleMax();
  E.mainScale = clamp(E.mainScale, 1, max);
  $("mainScaleSlider").max = Math.ceil(max * 100);
  $("mainScaleSlider").value = Math.round(E.mainScale * 100);
  $("mainScaleVal").textContent = Math.round(E.mainScale * 100) + "%";
}

/* ================= layout ================= */

function setLayout(layout, force) {
  // A preset or a queued clip can name a layout that no longer exists; land it
  // somewhere real rather than on an undefined output size.
  if (LEGACY_LAYOUTS[layout]) layout = LEGACY_LAYOUTS[layout].layout;
  if (!OUT_W[layout]) layout = "landscape";
  if (E.layout === layout && !force) return;
  E.layout = layout;
  document.querySelectorAll("#layoutTabs button").forEach((b) =>
    b.classList.toggle("active", b.dataset.layout === layout));
  $("dividerRow").hidden = layout !== "stacked";
  $("mainScaleRow").hidden = layout !== "portrait";
  // A vertical timeline edit has one ratio for every piece, stacked ones too.
  $("ratioRow").hidden = E.mode === "live" ? !seqVertical() : layout !== "portrait";
  $("portraitOpts").hidden = layout !== "portrait";
  // Crops first: renderCropBoxes creates any missing box, and syncOutFrame's
  // overlay pass sizes the facecam placement from that box's aspect.
  renderCropBoxes();
  syncOutFrame();
  updateExportSummary();
}

// Everything that depends on the output frame's size and aspect. Split out of
// setLayout because the ratio picker changes the frame without changing layout.
function syncOutFrame() {
  $("outRes").textContent = `${outW()}x${outHpx()}`;
  const cv = $("preview");
  if (E.layout === "landscape") { cv.width = 960; cv.height = 540; }
  else { cv.width = 540; cv.height = Math.round(540 / outRatio()); }
  monZoom("out", 1);             // the frame changed shape: back to fit
  refitWatermarkIfUntouched();   // frame aspect changed
  renderOutOverlays();
  renderGuides();                // guide insets are per output aspect
}

// A look control changed. In the timeline editor that edit belongs to the
// piece the look panel is on (sequence.js keeps it, with undo).
function lookEdited() {
  if (E.mode === "live" && typeof seqLookEdited === "function") seqLookEdited();
}

$("blurBgChk").addEventListener("change", (e) => {
  E.blurBg = e.target.checked;
  lookEdited();
  drawPreview();
  updateExportSummary();
});

// Turning the facecam on adds a second crop box to the source and its
// placement box to the preview, so both layers get rebuilt.
$("facecamChk").addEventListener("change", (e) => {
  E.facecam = e.target.checked;
  renderCropBoxes();
  lookEdited();
  renderOutOverlays();
  drawPreview();
  updateExportSummary();
});

$("mainScaleSlider").addEventListener("input", (e) => {
  // The top step can overshoot the exact fill (178% for 1:1's 177.8%).
  E.mainScale = Math.min(parseInt(e.target.value, 10) / 100, mainScaleMax());
  $("mainScaleVal").textContent = e.target.value + "%";
  refitMainBox();
  renderCropBoxes();
  lookEdited();
  drawPreview();
  updateExportSummary();
});

// 4:5 and 1:1 keep the same 1080 width -- the frame gets shorter, so the
// background is what's trimmed, unless Main size had the band taller than the
// new frame, in which case it comes down to fill it exactly.
$("ratioSelect").addEventListener("change", (e) => {
  E.outH = cleanOutH(e.target.value);
  syncMainScale();
  refitMainBox();
  renderCropBoxes();
  syncOutFrame();
  lookEdited();
  drawPreview();
  updateExportSummary();
});

$("wmChk").addEventListener("change", (e) => {
  E.watermark.enabled = e.target.checked && E.wmExists;
  $("wmSizeWrap").hidden = !E.watermark.enabled;
  renderOutOverlays();
  lookEdited();
  drawPreview();
  updateExportSummary();
});

$("wmScale").addEventListener("input", (e) => {
  E.watermark.w = parseInt(e.target.value, 10) / 100;
  E.wmTouched = true;
  renderOutOverlays();
  lookEdited();
  drawPreview();
});

document.querySelectorAll("#layoutTabs button").forEach((b) =>
  b.addEventListener("click", () => { setLayout(b.dataset.layout); lookEdited(); }));

$("dividerSlider").addEventListener("input", (e) => {
  E.divider = parseInt(e.target.value, 10) / 100;
  $("dividerVal").textContent = e.target.value + "%";
  // ratios changed: keep each box's width, re-derive height, re-clamp
  for (const role of ["stackTop", "stackBottom"]) {
    const b = E.crops[role];
    if (!b) continue;
    const r = roleRatio(role);
    b.h = clamp(b.w * srcAspect() / r, 0.02, 1);
    b.w = b.h * r / srcAspect();       // if h clamped, pull w back to ratio
    b.x = clamp(b.x, 0, 1 - b.w);
    b.y = clamp(b.y, 0, 1 - b.h);
  }
  renderCropBoxes();
  lookEdited();
});

/* ================= output preview (canvas) ================= */

function drawPreview() {
  // Stage 1 hides the output panel entirely and never populates E.crops, so
  // this both drew nothing and threw on E.crops.<role> every animation frame.
  if (E.mode === "cut" || $("outputPanel").hidden) return;
  const cv = $("preview");
  const ctx = cv.getContext("2d");
  // Horizontal mode plays its cuts on two players taking turns.
  const v = E.mode === "live" ? seqVideo() : vid;
  if (!v) {
    if (E.mode === "live") drawSourceFrame(null);
    // A gap on the timeline renders black.
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, cv.width, cv.height);
    seqDrawOverlays(ctx, cv, null);
    seqDrawIntro(ctx, cv);
    drawWatermarkPreview(ctx, cv);
    seqDrawTexts(ctx, cv);
    return;
  }
  if (v.readyState < 2) return;
  // The timeline editor draws each moment with the look of the piece under
  // the playhead; everything else draws the one look being edited.
  const K = E.mode === "live" ? seqLookNow() : E;
  if (E.mode === "live") drawSourceFrame(v);
  const vw = v.videoWidth, vh = v.videoHeight;
  const px = (b) => [b.x * vw, b.y * vh, b.w * vw, b.h * vh];
  ctx.clearRect(0, 0, cv.width, cv.height);

  if (K.layout === "landscape") {
    ctx.drawImage(v, ...px(K.crops.landscape), 0, 0, cv.width, cv.height);
  } else if (K.layout === "stacked") {
    const hTop = Math.round(cv.height * K.divider);
    ctx.drawImage(v, ...px(K.crops.stackTop), 0, 0, cv.width, hTop);
    ctx.drawImage(v, ...px(K.crops.stackBottom), 0, hTop, cv.width, cv.height - hTop);
  } else if (K.layout === "portrait") {
    // Mirrors build_video_filter's "portrait" branch: a background that is
    // either a blurred cover-fill of the source or flat black, the main crop
    // centered on it at mainScale, and an optional facecam on top.
    if (K.blurBg) {
      const scale = Math.max(cv.width / vw, cv.height / vh);
      const bw = vw * scale, bh = vh * scale;
      ctx.filter = "blur(9px)";
      ctx.drawImage(v, 0, 0, vw, vh, (cv.width - bw) / 2, (cv.height - bh) / 2, bw, bh);
      ctx.filter = "none";
    } else {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, cv.width, cv.height);
    }
    // Same width rule as build_video_filter: frame-width for a box in the
    // band's shape, wider (zoomed past the sides) for an old 16:9 one.
    const [mx, my, mw, mh] = px(K.crops.facecamMain);
    const dw = cv.width * Math.max(1, K.mainScale * (mw / mh) * 9 / 16);
    const dh = dw * (mh / mw);
    ctx.drawImage(v, mx, my, mw, mh,
      (cv.width - dw) / 2, (cv.height - dh) / 2, dw, dh);

    if (K.facecam && K.crops.facecamFace) {
      const [fx, fy, fw, fh2] = px(K.crops.facecamFace);
      const fdw = cv.width * K.faceBox.w;
      const fdh = fdw * (fh2 / fw);
      ctx.drawImage(v, fx, fy, fw, fh2,
        K.faceBox.x * cv.width, K.faceBox.y * cv.height, fdw, fdh);
    }
  }
  // Overlays: parts of this same frame, on the tracks just above the video.
  if (E.mode === "live") seqDrawOverlays(ctx, cv, v);
  if (E.mode === "live") seqDrawIntro(ctx, cv);
  drawWatermarkPreview(ctx, cv);
  // Text goes on top of everything, as on its track above the rest.
  seqDrawTexts(ctx, cv);
}

// The timeline's Source panel: whichever of its two players is on screen,
// drawn here so the crop boxes sit over the frame actually playing (the
// editor's own video element is only one of the two). Black in a gap.
function drawSourceFrame(v) {
  const cv = $("srcCanvas");
  if (!v) {
    const c = cv.getContext("2d");
    c.fillStyle = "#000";
    c.fillRect(0, 0, cv.width, cv.height);
    return;
  }
  if (cv.width !== v.videoWidth / 2) { cv.width = v.videoWidth / 2; cv.height = v.videoHeight / 2; }
  cv.getContext("2d").drawImage(v, 0, 0, cv.width, cv.height);
}

/* ================= zooming the monitors =================
   Alt+scroll over the Source or Program monitor zooms it in and out around
   the pointer, like the timeline's Alt+scroll (Aaron's ask, 2026-12-17).
   Zoomed in, a middle-button drag pans, and the percent that shows in the
   panel's title puts it back to fit. What scales is the stage with its boxes
   on it (crops, texts, overlays), so every box drag, which measures against
   the box's on-screen rect, stays right at any zoom. The parent clips it:
   #sourceStage for #srcZoom, #previewWrap for #previewStage. */
const MON_MAX = 8;
const MON = {};

function monSetup(key, view, stage, title) {
  const m = MON[key] = { z: 1, x: 0, y: 0, stage, badge: document.createElement("button") };
  m.badge.type = "button";
  m.badge.className = "mon-zoom";
  m.badge.title = "Zoomed in (Alt+scroll; middle-drag moves it). Click to fit.";
  m.badge.hidden = true;
  m.badge.addEventListener("click", (e) => { e.stopPropagation(); e.currentTarget.blur(); monZoom(key, 1); });
  title.appendChild(m.badge);
  view.addEventListener("wheel", (ev) => {
    if (!ev.altKey) return;
    ev.preventDefault();
    const delta = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
    if (!delta) return;
    const r = stage.getBoundingClientRect();            // as zoomed now
    const nz = clamp(m.z * Math.exp(-delta * 0.0015), 1, MON_MAX);
    // The stage point under the pointer stays under it.
    const lx = (ev.clientX - r.left) / m.z, ly = (ev.clientY - r.top) / m.z;
    monZoom(key, nz, m.x + lx * (m.z - nz), m.y + ly * (m.z - nz));
  }, { passive: false });
  // Middle-drag pans. Capture phase, so a box under the pointer never sees it.
  view.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 1 || m.z <= 1) return;
    ev.preventDefault();
    ev.stopPropagation();
    const x0 = ev.clientX, y0 = ev.clientY, sx = m.x, sy = m.y;
    view.setPointerCapture(ev.pointerId);
    view.classList.add("mon-panning");
    const move = (mv) => monZoom(key, m.z, sx + mv.clientX - x0, sy + mv.clientY - y0);
    const up = () => {
      view.classList.remove("mon-panning");
      view.removeEventListener("pointermove", move);
      view.removeEventListener("pointerup", up);
      view.removeEventListener("lostpointercapture", up);
    };
    view.addEventListener("pointermove", move);
    view.addEventListener("pointerup", up);
    view.addEventListener("lostpointercapture", up);
  }, true);
  // Windows starts autoscroll on a middle press; a zoomed monitor pans instead.
  view.addEventListener("mousedown", (ev) => { if (ev.button === 1 && m.z > 1) ev.preventDefault(); });
}

// Zoom `key`'s monitor to z (1 = fit), its top-left moved by x, y (px). The
// frame always covers the stage's own box, so no black creeps in at an edge.
function monZoom(key, z, x = 0, y = 0) {
  const m = MON[key];
  if (!m) return;
  if (z <= 1.001) { z = 1; x = 0; y = 0; }
  const w = m.stage.offsetWidth, h = m.stage.offsetHeight;
  m.z = z;
  m.x = clamp(x, w * (1 - z), 0);
  m.y = clamp(y, h * (1 - z), 0);
  m.stage.style.transformOrigin = "0 0";
  m.stage.style.transform = z === 1 ? "" : `translate(${m.x}px, ${m.y}px) scale(${z})`;
  m.badge.hidden = z === 1;
  m.badge.textContent = `${Math.round(z * 100)}%`;
}

function monZoomReset() { for (const key of Object.keys(MON)) monZoom(key, 1); }

monSetup("src", $("sourceStage"), $("srcZoom"), document.querySelector(".source-panel > .panel-title"));
monSetup("out", $("previewWrap"), $("previewStage"), document.querySelector("#outputPanel > .panel-title"));

/* ================= output overlays (watermark + facecam placement) =========
   These sit on the COMPOSED frame, so they are normalized to the output and
   dragged on the preview rather than on the source. */

const WM_IMG = new Image();
let wmLoaded = false;
WM_IMG.onload = () => { wmLoaded = true; };

function drawWatermarkPreview(ctx, cv) {
  if (!E.watermark.enabled || !wmLoaded) return;
  const w = cv.width * E.watermark.w;
  const h = w / (E.wmAspect || 4);
  ctx.drawImage(WM_IMG, E.watermark.x * cv.width, E.watermark.y * cv.height, w, h);
}

// Biggest centered placement that still fits the current output frame. On a
// portrait layout a 1080x1920 plate lands at exactly 100% and fills it; on
// landscape the same art fits to height instead of spilling off the frame.
function fitWatermarkBox() {
  const outAspect = outRatio();
  const w = Math.min(1, (E.wmAspect || 0.5625) / outAspect);
  const h = (w * outAspect) / (E.wmAspect || 0.5625);
  return { x: (1 - w) / 2, y: (1 - h) / 2, w };
}

// Re-fit only while Aaron hasn't placed it himself, so switching layouts keeps
// a default sensible but never stomps a deliberate position.
function refitWatermarkIfUntouched() {
  if (E.wmTouched) return;
  const b = fitWatermarkBox();
  E.watermark.x = b.x; E.watermark.y = b.y; E.watermark.w = b.w;
  const sl = $("wmScale");
  if (sl) sl.value = Math.round(b.w * 100);
}

async function loadWatermark() {
  try {
    const info = await api("/api/watermark");
    E.wmExists = !!info.exists;
    E.wmAspect = info.aspect || 0.5625;
    E.wmTouched = false;
    refitWatermarkIfUntouched();
    if (info.exists) {
      wmLoaded = false;
      WM_IMG.src = "/api/watermark/image?v=" + Date.now();
    }
    $("wmStatus").textContent = info.exists ? "" : "no watermark.png in assets/";
    $("wmChk").disabled = !info.exists;
    if (!info.exists) E.watermark.enabled = false;
  } catch {
    E.wmExists = false;
    $("wmChk").disabled = true;
  }
}

// Boxes on the output preview. Height is derived from the box's own aspect,
// so only x/y/w are ever stored.
// Fraction of a loose box that must stay on frame, so it can always be
// grabbed and dragged back.
const OUT_BOX_MIN_VIS = 0.1;

function outBoxes() {
  const list = [];
  if (E.layout === "portrait" && E.facecam) {
    const c = E.crops.facecamFace;
    const aspect = c ? (c.w * srcAspect()) / c.h : 1;
    list.push({ key: "face", tag: "FACECAM", box: E.faceBox, aspect, cls: "face" });
  }
  if (E.watermark.enabled && E.wmExists) {
    list.push({ key: "wm", tag: "WATERMARK", box: E.watermark,
                aspect: E.wmAspect || 0.5625, cls: "wm", loose: true });
  }
  return list;
}

function renderOutOverlays() {
  const layer = $("outLayer");
  if (!layer) return;
  layer.innerHTML = "";
  const outAspect = outRatio();
  for (const o of outBoxes()) {
    const el = document.createElement("div");
    el.className = "out-box " + o.cls;
    el.innerHTML = `<div class="tag">${o.tag}</div><div class="grip se" data-grip="se"></div>`;
    layer.appendChild(el);
    positionOutBox(el, o, outAspect);
    bindOutBoxDrag(el, o, outAspect);
  }
}

// h as a fraction of output height = w * outAspect / boxAspect
function outBoxH(o, outAspect) { return (o.box.w * outAspect) / o.aspect; }

/* ================= framing guides =========================================
   Display only -- nothing here reaches an export. A Reel is delivered 9:16 but
   the home feed crops it to 4:5, so the part that actually gets seen is a
   smaller box inside the frame being composed. Same idea for a portrait clip
   that will also be posted square. */

const GUIDES = {
  "4:5":  { r: 4 / 5,   label: "4:5 FEED" },
  "1:1":  { r: 1,       label: "1:1" },
  "16:9": { r: 16 / 9,  label: "16:9" },
};

// Remembered across clips: the framing rule doesn't change per clip, and
// re-picking it on every open would be the kind of friction it exists to save.
// Clamped on read so a stale value can't leave the select and the overlay
// disagreeing about what's switched on.
let guideMode = localStorage.getItem("guideMode") || "";
if (guideMode !== "all" && !GUIDES[guideMode]) guideMode = "";

function renderGuides() {
  const layer = $("guideLayer");
  if (!layer) return;
  const keys = guideMode === "all" ? Object.keys(GUIDES)
             : GUIDES[guideMode] ? [guideMode] : [];
  const outAspect = outRatio();
  layer.innerHTML = keys.map((k) => {
    // Biggest centered box of this ratio that still fits the output frame.
    const g = GUIDES[k];
    const w = Math.min(1, g.r / outAspect);
    const h = (w * outAspect) / g.r;
    return `<div class="guide-box" style="left:${(1 - w) / 2 * 100}%;` +
      `top:${(1 - h) / 2 * 100}%;width:${w * 100}%;height:${h * 100}%">` +
      `<span>${g.label}</span></div>`;
  }).join("");
}

$("guideSelect").addEventListener("change", (e) => {
  guideMode = e.target.value;
  localStorage.setItem("guideMode", guideMode);
  renderGuides();
});

function positionOutBox(el, o, outAspect) {
  el.style.left = o.box.x * 100 + "%";
  el.style.top = o.box.y * 100 + "%";
  el.style.width = o.box.w * 100 + "%";
  el.style.height = outBoxH(o, outAspect) * 100 + "%";
}

function bindOutBoxDrag(el, o, outAspect) {
  el.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    const grip = ev.target.dataset.grip;
    const stage = $("outLayer").getBoundingClientRect();
    const start = { ...o.box };
    const x0 = ev.clientX, y0 = ev.clientY;
    el.setPointerCapture(ev.pointerId);

    const onMove = (mv) => {
      const dx = (mv.clientX - x0) / stage.width;
      const dy = (mv.clientY - y0) / stage.height;
      if (grip) {
        // Resize from the top-left anchor, keeping the box's aspect.
        const w = clamp(start.w + dx, 0.05, 1 - o.box.x);
        const h = (w * outAspect) / o.aspect;
        o.box.w = h > 1 - o.box.y ? ((1 - o.box.y) * o.aspect) / outAspect : w;
      } else {
        const h = outBoxH(o, outAspect);
        if (o.loose) {
          // The watermark is a full-frame plate, so clamping it inside the
          // frame pins it at 0,0 and it cannot move at all. Let it run off the
          // edges instead, keeping a sliver on frame so it stays grabbable.
          const keepX = Math.max(0.02, o.box.w * OUT_BOX_MIN_VIS);
          const keepY = Math.max(0.02, h * OUT_BOX_MIN_VIS);
          o.box.x = clamp(start.x + dx, keepX - o.box.w, 1 - keepX);
          o.box.y = clamp(start.y + dy, keepY - h, 1 - keepY);
        } else {
          o.box.x = clamp(start.x + dx, 0, 1 - o.box.w);
          o.box.y = clamp(start.y + dy, 0, 1 - h);
        }
      }
      positionOutBox(el, o, outAspect);
      lookEdited();
      if (o.key === "wm") {
        E.wmTouched = true;      // stop auto-refitting on layout change
        $("wmScale").value = Math.round(o.box.w * 100);
      }
      drawPreview();
      updateExportSummary();
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
  });
}

/* ================= audio engine ================= */

/* Decode per-track audio into the mixer.
   `files` maps track index -> URL. On a region/stage 2 session that is every
   track of the whole clip; on a source-backed session it is only the tracks
   of the extracted window, because a full-VOD track cannot be decoded at all
   (Chrome throws EncodingError on ~2GB of float32). */
async function loadAudioFrom(files) {
  if (!AE.ctx) AE.ctx = new AudioContext();
  stopSources();
  AE.gains.forEach((g) => g.disconnect());
  AE.gains = [];
  AE.buffers = [];
  if (!AE.master) {
    AE.master = AE.ctx.createGain();       // the volume slider; the track gains stay the mix
    AE.master.connect(AE.ctx.destination);
  }
  AE.master.gain.value = volGain();
  for (let i = 0; i < E.nAudio; i++) {
    const g = AE.ctx.createGain();
    g.connect(AE.master);
    AE.gains.push(g);
  }
  applyGains();
  await Promise.all(Object.entries(files).map(([i, url]) =>
    fetch(url)
      .then((r) => r.arrayBuffer())
      .then((ab) => AE.ctx.decodeAudioData(ab))
      .then((buf) => { AE.buffers[i] = buf; })
  ));
  AE.ready = true;
  clearInterval(AE.driftTimer);
  AE.driftTimer = setInterval(driftCheck, 800);
}

function loadAudio() {
  const files = {};
  for (let i = 0; i < E.nAudio; i++) files[i] = `/sessions/${S.sessionId}/track${i}.m4a`;
  return loadAudioFrom(files);
}

/* ================= volume =================
   How loud playback is here, nothing more: exports use each track's own
   volume. The video's own sound and the window mixer both follow it.
   Remembered in this browser; mute isn't, so the editor never opens silent. */
const VOL = { v: 1, muted: false };
try {
  const saved = parseFloat(localStorage.getItem("clipEditor.volume"));
  if (saved >= 0 && saved <= 1) VOL.v = saved;
} catch {}

// A square curve, so the slider's middle sounds about half as loud.
const volGain = () => (VOL.muted ? 0 : VOL.v * VOL.v);

const SPEAKER_ICONS = {
  on: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/><path d="M19 6a8.5 8.5 0 0 1 0 12"/>',
  low: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>',
  off: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9l5 6"/><path d="M22 9l-5 6"/>',
};

function applyVolume() {
  vid.volume = volGain();
  if (AE.master) AE.master.gain.value = volGain();
  const silent = VOL.muted || VOL.v === 0;
  $("volBtn").querySelector("svg").innerHTML = SPEAKER_ICONS[silent ? "off" : VOL.v < 0.5 ? "low" : "on"];
  $("volBtn").setAttribute("aria-label", VOL.muted ? "Unmute" : "Mute");
  $("volBtn").title = VOL.muted ? "Unmute" : "Mute";
  $("volBtn").classList.toggle("on", VOL.muted);
  $("volSlider").value = String(Math.round(VOL.v * 100));
  $("volSlider").style.setProperty("--fill", `${VOL.muted ? 0 : VOL.v * 100}%`);
}

$("volSlider").addEventListener("input", (e) => {
  VOL.v = Number(e.target.value) / 100;
  VOL.muted = false;
  applyVolume();
  try { localStorage.setItem("clipEditor.volume", String(VOL.v)); } catch {}
});
// Let go of the slider and the keys go back to the editor (Space plays again).
$("volSlider").addEventListener("change", (e) => e.target.blur());
$("volBtn").addEventListener("click", (e) => {
  e.currentTarget.blur();
  VOL.muted = !VOL.muted;
  applyVolume();
});
applyVolume();

function applyGains() {
  const anySolo = E.tracks.some((t) => t.solo);
  E.tracks.forEach((t, i) => {
    const audible = t.enabled && (!anySolo || t.solo);
    if (AE.gains[i]) AE.gains[i].gain.value = audible ? t.volume : 0;
  });
  if (E.mode === "live") seqTracksChanged();
}

function startSources() {
  if (!AE.ready || E.mode === "live") return;
  stopSources();
  const t0 = AE.ctx.currentTime + 0.03;
  const off = vid.currentTime;
  // Window buffers start at E.window.start, not at 0, so the read position
  // has to be rebased or every track plays from the wrong place.
  const base = E.window ? E.window.start : 0;
  AE.sources = AE.buffers.map((buf, i) => {
    if (!buf) return null;
    const src = AE.ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = vid.playbackRate;     // the Markers tab's speed button
    src.connect(AE.gains[i]);
    const local = off - base;
    if (local >= 0 && local < buf.duration) src.start(t0, local);
    return src;
  }).filter(Boolean);
  AE.startedCtx = t0;
  AE.startedVid = off;
}

function stopSources() {
  if (AE.sources) for (const s of AE.sources) { try { s.stop(); } catch {} }
  AE.sources = null;
}

function driftCheck() {
  if (!E.active || E.mode === "live" || vid.paused || !AE.sources) return;
  const expected = AE.startedVid + (AE.ctx.currentTime - AE.startedCtx) * vid.playbackRate;
  if (Math.abs(vid.currentTime - expected) > 0.08) startSources();
}

vid.addEventListener("play", () => { if (AE.ctx) AE.ctx.resume(); startSources(); $("playBtn").textContent = "Pause"; });
vid.addEventListener("pause", () => { stopSources(); $("playBtn").textContent = "Play"; });
vid.addEventListener("seeked", () => { if (!vid.paused) startSources(); });

/* ================= audio UI ================= */

function trackLabel(i) {
  if (E.mode === "mark") return marksLaneLabel(i);     // knows 4- vs 5-track recordings
  const cfg = S.config.tracks[i];
  const title = S.meta.source_info.audio_streams[i]?.title;
  return cfg ? cfg.label : (title || `Track ${i + 1}`);
}

function buildAudioRows() {
  const wrap = $("audioRows");
  wrap.innerHTML = "";
  E.tracks.forEach((t, i) => {
    const row = document.createElement("div");
    row.className = "audio-row";
    const obs = S.config.tracks[i] ? `T${S.config.tracks[i].obs_track}` : "";
    row.innerHTML =
      `<div class="swatch" style="background:${TRACK_COLORS[i % TRACK_COLORS.length]}"></div>` +
      `<div class="tlabel">${trackLabel(i)}<small>${obs}</small></div>` +
      `<button class="tbtn wave" title="Draw this track's waveform on the timeline">Wave</button>` +
      `<button class="tbtn hide" title="Hide this waveform lane (display only)">H</button>` +
      `<button class="tbtn mute" title="Mute (affects export)">M</button>` +
      `<button class="tbtn solo" title="Solo (preview only)">S</button>` +
      `<input type="range" min="0" max="200" value="${t.volume * 100}">` +
      `<div class="vol">100%</div>`;
    const [waveBtn, hideBtn, muteBtn, soloBtn] = row.querySelectorAll("button");
    const slider = row.querySelector("input");
    const volLbl = row.querySelector(".vol");
    // Generating is the one action here that costs real time, so it says how
    // long up front rather than just spinning.
    waveBtn.addEventListener("click", () => {
      if (haveWaveform(i) || E.peaksBusy.has(i)) return;
      generateWaveforms([i]);
    });
    hideBtn.addEventListener("click", () => {
      // Hiding the last lane is allowed now -- the timeline collapses to its
      // strip instead of breaking, and this modal is how you bring it back.
      t.hidden = !t.hidden;
      hideBtn.classList.toggle("on", t.hidden);
      row.classList.toggle("lane-hidden", t.hidden);
      syncTimelineHeight();
      redrawTimeline();   // lanes moved, so bands/handles re-lay out too
    });
    muteBtn.addEventListener("click", () => {
      t.enabled = !t.enabled;
      muteBtn.classList.toggle("on", !t.enabled);
      row.classList.toggle("muted", !t.enabled);
      applyGains(); updateExportSummary();
    });
    soloBtn.addEventListener("click", () => {
      t.solo = !t.solo;
      soloBtn.classList.toggle("on", t.solo);
      applyGains();
    });
    slider.addEventListener("input", () => {
      t.volume = slider.value / 100;
      volLbl.textContent = slider.value + "%";
      applyGains(); updateExportSummary();
    });
    wrap.appendChild(row);
  });
  syncAudioRowState();
}

// Push E.tracks back onto the rendered rows. Used after a preset is applied,
// where state changes without the rows being rebuilt.
function syncAudioRowState() {
  const rows = $("audioRows").children;
  E.tracks.forEach((t, i) => {
    const row = rows[i];
    if (!row) return;
    const [waveBtn, hideBtn, muteBtn, soloBtn] = row.querySelectorAll("button");
    const slider = row.querySelector("input");
    // Wave button doubles as this track's waveform status.
    const busy = E.peaksBusy.has(i), has = haveWaveform(i);
    waveBtn.classList.toggle("on", has);
    waveBtn.classList.toggle("busy", busy);
    waveBtn.disabled = has || busy;
    waveBtn.textContent = busy ? "…" : has ? "Wave" : "Wave";
    waveBtn.title = busy ? "Generating this waveform…"
      : has ? "Waveform ready -- use H to hide the lane"
      : `Generate this track's waveform (about ${estPeakSecs(1)}s)`;
    hideBtn.classList.toggle("on", !!t.hidden);
    muteBtn.classList.toggle("on", !t.enabled);
    soloBtn.classList.toggle("on", !!t.solo);
    row.classList.toggle("muted", !t.enabled);
    row.classList.toggle("lane-hidden", !!t.hidden);
    slider.value = Math.round(t.volume * 100);
    row.querySelector(".vol").textContent = Math.round(t.volume * 100) + "%";
  });
}

/* ================= waveform generation =================
   Waveforms are built on demand, per track. Generating all of them on session
   open measured ~22s on a 97-minute VOD, for lanes that mostly go unread --
   so the editor opens with empty lanes and Aaron picks what's worth the wait
   (a single track is ~4.5s of that). */

// Nearly all of the per-track cost is the ffmpeg decode, which scales with
// duration, not track count. Rounded from ~4.5s per 97 minutes measured on P:.
function estPeakSecs(nTracks) {
  const mins = (S.meta?.dur || 0) / 60;
  return Math.max(1, Math.round(nTracks * mins * 0.046));
}

function recomputePeakMax() {
  E.peakMax = S.peaks.map((peaks) => {
    if (!peaks) return 32768;
    let m = 0;
    for (const [lo, hi] of peaks) m = Math.max(m, Math.abs(lo), Math.abs(hi));
    return m || 32768;
  });
}

function haveWaveform(t) {
  return Array.isArray(S.peaks[t]) && S.peaks[t].length > 0;
}

// The toolbar button's badge: how many lanes are actually drawn. It's the one
// bit of mixer state worth seeing without opening the modal, because an empty
// lane looks like a bug until you know it just hasn't been generated.
function updateWaveGenCount() {
  const ready = S.peaks.filter((p) => p && p.length).length;
  $("waveGenCount").textContent = `${ready}/${E.nAudio}`;
}

function openAudioModal() {
  if (!E.active) return;
  syncAudioRowState();     // wave buttons reflect whatever landed since last open
  updateMixerUI();
  $("audioModal").hidden = false;
}

function closeAudioModal() {
  // Never close out from under a running generate -- its progress bar is in here.
  if (E.peaksBusy.size) return;
  $("audioModal").hidden = true;
}

$("audioOpenBtn").addEventListener("click", openAudioModal);
$("audioClose").addEventListener("click", closeAudioModal);
// Click the backdrop to dismiss, but not a click inside the card.
$("audioModal").addEventListener("click", (e) => {
  if (e.target === $("audioModal")) closeAudioModal();
});

/* Stage 2 opens with one waveform already drawn. Cutting a clip is cutting to
   speech, so the mic lane is the one that gets read on every single clip --
   generating it by hand each time was pure friction. A stage 1 clip's tracks
   are already extracted and short, so this is well under a second. */

// Matched on OBS track number, not lane index, so re-ordering config.tracks
// can never point this at the wrong stem. A clip carrying a single mixed
// stream uses that one, since it's the only waveform there is.
function autoWaveTrack() {
  // Marking knows the recording's real layout (older ones have 4 tracks).
  if (E.mode === "mark" || E.marks) return marksMicTrack();
  const want = S.config?.auto_waveform_obs_track;
  if (!want) return null;
  const idx = (S.config.tracks || []).findIndex((t) => t.obs_track === want);
  if (idx >= 0 && idx < E.nAudio) return idx;
  return E.nAudio === 1 ? 0 : null;
}

// Unawaited on purpose: the editor is usable while the lane fills in, and a
// failure just leaves the lane empty with the reason in the popover.
function autoGenerateWaveform() {
  const t = autoWaveTrack();
  if (t == null || haveWaveform(t)) return;
  generateWaveforms([t]);
}

async function generateWaveforms(tracks) {
  if (!tracks.length || E.peaksBusy.size) return;

  const err = $("waveGenError");
  err.hidden = true;
  tracks.forEach((t) => E.peaksBusy.add(t));
  syncAudioRowState();      // the track's Wave button shows it's working
  syncTimelineHeight();     // and its lane opens up to hold the progress text
  $("waveGenProg").hidden = false;
  $("waveGenStatus").textContent = `0 of ${tracks.length}`;
  $("waveGenFill").style.width = "0%";
  drawWaveforms();          // repaint lanes as "generating…"

  const sid = S.sessionId;
  try {
    const res = await post(`/api/session/${sid}/peaks`, { tracks });
    await pollJob(res.job_id, (p) => {
      $("waveGenFill").style.width = Math.round(p * 100) + "%";
      $("waveGenStatus").textContent = `${Math.round(p * tracks.length)} of ${tracks.length}`;
    });
    // The editor may have moved on to another session while this ran.
    if (!E.active || S.sessionId !== sid) return;
    S.peaks = await api(`/api/session/${sid}/peaks`);
    recomputePeakMax();
    initHunt();          // mic lane may have just landed -- (re)detect talk
    syncTimelineHeight();   // the new lane is real now, not a placeholder
    drawWaveforms();
    renderMinimap();
    updateWaveGenCount();
  } catch (e) {
    err.textContent = "Couldn't generate: " + e.message;
    err.hidden = false;
  } finally {
    tracks.forEach((t) => E.peaksBusy.delete(t));
    $("waveGenProg").hidden = true;
    syncAudioRowState();
    updateWaveGenCount();
    // A failed run leaves no lane behind, so the strip has to re-measure.
    if (E.active && S.sessionId === sid) { syncTimelineHeight(); redrawTimeline(); }
  }
}

/* ================= window mixer =================
   A source-backed session plays the recording's own audio through the video
   element, which gets you one track. To mute/solo the individual OBS tracks
   you extract the stretch you're actually working on -- short enough for the
   browser to decode, which a whole VOD is not. */

const MAX_WINDOW = 600;    // mirrors MAX_WINDOW_SECONDS on the server

function updateMixerUI() {
  const panel = $("mixerState");
  if (!panel) return;
  if (!E.sourceBacked) { panel.hidden = true; return; }
  panel.hidden = false;
  const btn = $("loadMixerBtn");
  if (E.window) {
    const { start, dur } = E.window;
    panel.querySelector(".mixer-msg").textContent =
      `Mixing ${fmtTime(start)} – ${fmtTime(start + dur)}`;
    panel.classList.add("on");
    btn.textContent = "Re-load for this view";
  } else {
    panel.querySelector(".mixer-msg").textContent =
      "Playing the recording's own audio. Load a window to mute/solo tracks.";
    panel.classList.remove("on");
    btn.textContent = "Load mixer for this view";
  }
  const span = Math.min(viewSpan(), MAX_WINDOW);
  $("mixerHint").textContent = `current view ${fmtTime(span)}` +
    (viewSpan() > MAX_WINDOW ? ` (capped at ${MAX_WINDOW / 60} min -- zoom in for less)` : "");
}

async function loadWindowMixer() {
  if (!E.sourceBacked || E.mixerBusy) return;
  const btn = $("loadMixerBtn");
  const err = $("mixerError");
  const tracks = E.tracks.map((_, i) => i);
  const start = Math.max(0, E.viewStart);
  const dur = Math.min(viewSpan(), MAX_WINDOW, S.meta.dur - start);
  if (dur <= 0) return;

  E.mixerBusy = true;
  err.hidden = true;
  btn.disabled = true;
  const wasPlaying = !vid.paused;
  vid.pause();
  btn.textContent = "Extracting…";

  const sid = S.sessionId;
  try {
    const res = await post(`/api/session/${sid}/window`, { start, dur, tracks });
    await pollJob(res.job_id, (p) => {
      btn.textContent = `Extracting… ${Math.round(p * 100)}%`;
    });
    if (!E.active || S.sessionId !== sid) return;

    const files = {};
    for (const i of res.tracks) files[i] = `/sessions/${sid}/win_t${i}.m4a?w=${Date.now()}`;
    await loadAudioFrom(files);
    E.window = { start: res.start, dur: res.dur, tracks: res.tracks };
    // Web Audio owns playback now; leaving the element unmuted would double
    // every track that also exists in the container's first stream.
    vid.muted = true;
    if (vid.currentTime < res.start || vid.currentTime > res.start + res.dur) {
      vid.currentTime = res.start;
    }
    if (wasPlaying) vid.play().catch(() => {});
  } catch (e) {
    err.textContent = "Couldn't load the mixer: " + e.message;
    err.hidden = false;
  } finally {
    E.mixerBusy = false;
    btn.disabled = false;
    updateMixerUI();
  }
}

// Dropping back to native audio is the escape hatch when the playhead has
// wandered outside the extracted window.
function unloadWindowMixer() {
  stopSources();
  clearInterval(AE.driftTimer);
  AE.ready = false;
  AE.buffers = [];
  E.window = null;
  vid.muted = false;
  updateMixerUI();
}

$("loadMixerBtn")?.addEventListener("click", loadWindowMixer);
$("dropMixerBtn")?.addEventListener("click", unloadWindowMixer);

/* ================= timeline ================= */

/* One lane per track, drawn a column at a time so every pixel shows the true
   min/max of the buckets behind it -- no aliasing gaps at any zoom. */
// Indices of tracks whose waveform lane is showing. Hiding is display-only,
// so this drives lane layout and nothing about the mix or the export.
/* Which lanes the timeline draws.

   Only tracks with a generated waveform: an empty lane saying "no waveform" is
   noise on a five-track recording where Aaron usually generates one. Generating
   a track's waveform is what puts its lane on the timeline (the Wave button in
   the audio modal), and H still hides a generated one. */
function visibleTracks() {
  return E.tracks
    .map((t, i) => (!t.hidden && haveWaveform(i) ? i : -1))
    .filter((i) => i >= 0);
}

// Lanes still being generated keep a row so the "generating…" message has
// somewhere to land, and so lanes don't jump around as each one finishes.
function timelineLanes() {
  const vis = visibleTracks();
  const busy = [...E.peaksBusy].filter((i) => !E.tracks[i]?.hidden && !haveWaveform(i));
  return [...new Set([...vis, ...busy])].sort((a, b) => a - b);
}

/* With nothing generated the timeline collapses to a thin strip: the playhead,
   in/out handles and segment bands still live on it, so it can't go away
   entirely, but it shouldn't reserve height for lanes that aren't drawn. */
function syncTimelineHeight() {
  const n = E.tracks.length ? timelineLanes().length : 0;
  // Under the Script tab's three columns the timeline is a strip: shorter lanes.
  const [per, min] = E.hosted ? [34, 68] : [48, 120];
  $("timeline").style.height = (n ? Math.max(min, n * per) : 46) + "px";
}

/* Detected talk shaded behind every lane, full canvas height, so a glance at
   the timeline reads as "these stripes are where I said something". Drawn
   before the lanes so waveforms stay on top and fully legible.

   Adjacent regions are coalesced in PIXEL space first: zoomed out on a 4h VOD
   there can be thousands of regions inside a few hundred pixels, and filling
   each one separately both costs time and smears into a solid block. */
function drawTalkBands(ctx, W, H) {
  const h = E.hunt;
  if (!h || !h.show || !talkShown() || !h.regions.length) return;
  ctx.save();
  ctx.fillStyle = "rgba(255,209,102,.13)";   // --t2 (mic) at low alpha
  let runA = null, runB = null;
  for (const r of h.regions) {
    if (r.end < E.viewStart) continue;
    if (r.start > E.viewEnd) break;          // regions are in time order
    const a = Math.max(xOfT(r.start), 0);
    const b = Math.min(xOfT(r.end), W);
    if (b <= a) continue;
    const w = Math.max(b - a, 1);
    if (runA !== null && a <= runB + 1) {
      runB = Math.max(runB, a + w);          // touching on screen: extend
    } else {
      if (runA !== null) ctx.fillRect(runA, 0, runB - runA, H);
      runA = a; runB = a + w;
    }
  }
  if (runA !== null) ctx.fillRect(runA, 0, runB - runA, H);
  ctx.restore();
}

// Same bands on the minimap, so the overview shows where the talking is
// clustered across the whole recording without zooming in.
function drawMiniTalkBands(ctx, W, H) {
  const h = E.hunt;
  if (!h || !h.show || !talkShown() || !h.regions.length) return;
  const full = S.meta.dur || 1;
  ctx.save();
  ctx.fillStyle = "rgba(255,209,102,.20)";
  let runA = null, runB = null;
  for (const r of h.regions) {
    const a = (r.start / full) * W;
    const w = Math.max(((r.end - r.start) / full) * W, 1);
    if (runA !== null && a <= runB + 1) {
      runB = Math.max(runB, a + w);
    } else {
      if (runA !== null) ctx.fillRect(runA, 0, runB - runA, H);
      runA = a; runB = a + w;
    }
  }
  if (runA !== null) ctx.fillRect(runA, 0, runB - runA, H);
  ctx.restore();
}

// A canvas's sharpness: its own window's scaling (the Script tab's pop-out
// can be on a monitor with another).
const cvDpr = (cv) => cv.ownerDocument.defaultView?.devicePixelRatio || devicePixelRatio || 1;

function drawWaveforms() {
  const cv = $("waveCanvas");
  const rect = cv.parentElement.getBoundingClientRect();
  const dpr = cvDpr(cv);
  const W = Math.round(rect.width), H = Math.round(rect.height);
  if (W < 2 || H < 2) return;
  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  drawTalkBands(ctx, W, H);
  // Every zoom, pan and follow comes through here, so the ruler, the scroll
  // bar and the markers' flags move with the waveform without each caller
  // knowing about them.
  renderRuler();
  positionScrollbar();
  $("rulerHead").style.left = xOfT(vid.currentTime) + "px";
  if (mkLive()) marksRedraw();

  // Lanes are laid out over the VISIBLE tracks, so hiding one closes its gap
  // instead of leaving a hole. `row` is the slot, `t` stays the track index so
  // colors, peaks and normalization keep pointing at the right track.
  const vis = timelineLanes();
  if (!vis.length) return;      // nothing generated: strip stays empty
  const rowH = H / vis.length;

  vis.forEach((t, row) => {
    const peaks = S.peaks[t];
    const top = rowH * row;
    const mid = top + rowH / 2;
    const half = (rowH / 2) * 0.86;
    const color = TRACK_COLORS[t % TRACK_COLORS.length];
    // Cap the normalize boost: without it a near-silent lane gets amplified
    // until room noise looks as loud as gameplay.
    const norm = WAVE.normalize ? Math.min(32768 / E.peakMax[t], 20) : 1;
    const scale = norm * WAVE.gain;

    // lane plate, alternating so tracks read as separate rows. Keyed to the
    // slot, not the track, so striping stays correct when a lane is hidden.
    ctx.fillStyle = row % 2 ? "rgba(255,255,255,.030)" : "rgba(255,255,255,.014)";
    ctx.fillRect(0, top, W, rowH);

    ctx.strokeStyle = "rgba(255,255,255,.09)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid + 0.5); ctx.lineTo(W, mid + 0.5);          // zero line
    ctx.moveTo(0, top + rowH - 0.5); ctx.lineTo(W, top + rowH - 0.5);  // divider
    ctx.stroke();

    if (!peaks || !peaks.length) {
      // Not generated yet. The lane still occupies its row so segment bands,
      // the playhead and in/out handles stay aligned with the tracks.
      const msg = E.peaksBusy.has(t) ? "generating waveform…" : "no waveform";
      ctx.font = '500 10.5px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = E.peaksBusy.has(t) ? "rgba(255,255,255,.55)" : "rgba(255,255,255,.30)";
      ctx.fillText(msg, 9, mid + 3.5);
    } else {
      const buckets = peaks.length;
      // px -> time within the zoomed [viewStart,viewEnd] window -> bucket index
      // within the full-duration peaks array. At full zoom-out this reduces to
      // the original px/W mapping.
      const span = viewSpan();
      const dur = S.meta.dur || 1;
      ctx.fillStyle = color;
      for (let px = 0; px < W; px++) {
        const t0 = E.viewStart + (px / W) * span;
        const t1 = E.viewStart + ((px + 1) / W) * span;
        const b0 = clamp(Math.floor((t0 / dur) * buckets), 0, buckets - 1);
        const b1 = clamp(Math.ceil((t1 / dur) * buckets), b0 + 1, buckets);
        let lo = 0, hi = 0;
        for (let b = b0; b < b1; b++) {
          if (peaks[b][0] < lo) lo = peaks[b][0];
          if (peaks[b][1] > hi) hi = peaks[b][1];
        }
        const yTop = mid - clamp((hi / 32768) * scale, -1, 1) * half;
        const yBot = mid - clamp((lo / 32768) * scale, -1, 1) * half;
        ctx.fillRect(px, yTop, 1, Math.max(yBot - yTop, 1));
      }
    }

    // track name chip, so a lane is identifiable without counting rows
    const label = trackLabel(t).toUpperCase();
    ctx.font = '700 9.5px "Segoe UI", system-ui, sans-serif';
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = "rgba(6,8,12,.78)";
    ctx.fillRect(0, top, tw + 14, 15);
    ctx.fillStyle = peaks && peaks.length ? color : "rgba(255,255,255,.40)";
    ctx.fillText(label, 7, top + 11);
  });
}

/* Coarse always-full-duration overview strip. Its highlighted rectangle IS
   the zoomed timeline's [viewStart,viewEnd] window; dragging it pans without
   changing zoom, which is how you cross a multi-hour VOD without scrolling
   through it a screen-width at a time. Tracks are merged into one envelope
   -- this is for "where am I", not a mixing reference. */
function renderMinimap() {
  const cv = $("miniCanvas");
  const rect = cv.parentElement.getBoundingClientRect();
  const dpr = cvDpr(cv);
  const W = Math.round(rect.width), H = Math.round(rect.height);
  if (W < 2 || H < 2 || !S.peaks?.length) return;
  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  drawMiniTalkBands(ctx, W, H);

  // Only generated tracks contribute. With none the strip stays empty but
  // still works as a pan target -- the viewport rect is what you drag.
  const ready = S.peaks.filter((p) => p && p.length);
  if (ready.length) {
    const buckets = ready[0].length;
    ctx.fillStyle = "rgba(150,160,255,.5)";
    for (let px = 0; px < W; px++) {
      const b0 = Math.floor((px * buckets) / W);
      const b1 = Math.max(b0 + 1, Math.floor(((px + 1) * buckets) / W));
      let hi = 0;
      for (const peaks of ready) {
        for (let b = b0; b < b1 && b < buckets; b++) {
          if (-peaks[b][0] > hi) hi = -peaks[b][0];
          if (peaks[b][1] > hi) hi = peaks[b][1];
        }
      }
      const h = Math.max((hi / 32768) * (H * 0.42), 1);
      ctx.fillRect(px, H / 2 - h, 1, h * 2);
    }
  }
  positionMiniViewport();
}

function positionMiniViewport() {
  if (!S.meta) return;
  const w = $("minimap").getBoundingClientRect().width;
  const full = S.meta.dur || 1;
  $("miniViewport").style.left = (E.viewStart / full) * w + "px";
  $("miniViewport").style.width = Math.max((viewSpan() / full) * w, 3) + "px";
}

function miniTimeAt(ev) {
  const r = $("minimap").getBoundingClientRect();
  return clamp((ev.clientX - r.left) / r.width, 0, 1) * (S.meta.dur || 0);
}

$("minimap").addEventListener("pointerdown", (ev) => {
  const mm = $("minimap");
  mm.setPointerCapture(ev.pointerId);
  const panTo = (center) => { setView(center - viewSpan() / 2, center + viewSpan() / 2); redrawTimeline(); };
  panTo(miniTimeAt(ev));
  const onMove = (mv) => panTo(miniTimeAt(mv));
  const onUp = () => {
    mm.removeEventListener("pointermove", onMove);
    mm.removeEventListener("pointerup", onUp);
  };
  mm.addEventListener("pointermove", onMove);
  mm.addEventListener("pointerup", onUp);
});

$("waveNorm").addEventListener("change", (e) => {
  WAVE.normalize = e.target.checked;
  if (E.active) drawWaveforms();
});
$("waveGain").addEventListener("input", (e) => {
  WAVE.gain = parseInt(e.target.value, 10) / 100;
  if (E.active) drawWaveforms();
});

/* Hunt controls. The slider is 5..600 -> 0.005..0.600 threshold; detection is
   fast enough (13ms on a 4h VOD) to run straight off `input`, so the timeline
   updates as the slider moves rather than on release. */
$("huntThresh").addEventListener("input", (e) => {
  if (!E.hunt) return;
  E.hunt.threshold = parseInt(e.target.value, 10) / 1000;
  refreshHunt();
});
// Remembered across sessions, since mic gain is fairly stable per setup and
// re-tuning the slider on every VOD would be friction.
$("huntThresh").addEventListener("change", () => {
  if (E.hunt) localStorage.setItem("huntThreshold", String(E.hunt.threshold));
});
$("huntPrev").addEventListener("click", () => jumpRegion(-1));
$("huntNext").addEventListener("click", () => jumpRegion(1));
$("huntMark").addEventListener("click", () => segmentFromRegion());
$("huntShow").addEventListener("change", (e) => {
  if (!E.hunt) return;
  E.hunt.show = e.target.checked;
  drawWaveforms();
  renderMinimap();
});

window.addEventListener("resize", () => {
  if (E.active) { drawWaveforms(); updateInOutUI(); renderSegBands(); renderMinimap(); }
});

function tlWidth() { return $("timeline").getBoundingClientRect().width; }
function viewSpan() { return E.viewEnd - E.viewStart; }

// px -> time now goes through the zoom window, not [0, dur]. Every caller
// (playhead, handles, seg bands, click-to-seek) gets zoom for free through
// these two functions.
function xOfT(t) { return ((t - E.viewStart) / viewSpan()) * tlWidth(); }
function tOfEvent(ev) {
  const r = $("timeline").getBoundingClientRect();
  return E.viewStart + clamp((ev.clientX - r.left) / r.width, 0, 1) * viewSpan();
}

// The only place that's allowed to change E.viewStart/viewEnd -- clamps span
// to [2s, full duration] and keeps the window inside the VOD, so callers
// (wheel zoom, minimap drag, auto-follow) can't drift it out of bounds.
function setView(start, end) {
  const full = S.meta.dur || 1;
  const minSpan = Math.min(2, full);
  const span = clamp(end - start, minSpan, full);
  E.viewStart = clamp(start, 0, Math.max(0, full - span));
  E.viewEnd = E.viewStart + span;
}

function redrawTimeline() {
  drawWaveforms();
  updateInOutUI();
  renderSegBands();
  positionMiniViewport();
  updateZoomLabel();
  updateMixerUI();     // the mixer window is described in view terms
}

function updateZoomLabel() {
  const x = (S.meta.dur || 1) / viewSpan();
  $("zoomLabel").textContent = (x < 1.05 ? "1" : x.toFixed(x < 10 ? 1 : 0)) + "x";
}

function zoomBy(factor, aroundT) {
  const center = aroundT ?? (E.viewStart + E.viewEnd) / 2;
  const frac = viewSpan() > 0 ? (center - E.viewStart) / viewSpan() : 0.5;
  const newSpan = clamp(viewSpan() * factor, Math.min(2, S.meta.dur || 1), S.meta.dur || 1);
  setView(center - frac * newSpan, center - frac * newSpan + newSpan);
  redrawTimeline();
}

$("zoomInBtn").addEventListener("click", () => zoomBy(0.5));
$("zoomOutBtn").addEventListener("click", () => zoomBy(2));
$("zoomFitBtn").addEventListener("click", () => { setView(0, S.meta.dur); redrawTimeline(); });

/* Wheel over the timeline (and its ruler and scroll bar): plain scroll PANS,
   alt+scroll ZOOMS at the cursor.

   Panning is the common move on a multi-hour VOD -- you're walking along the
   recording far more often than changing zoom level -- so it gets the
   unmodified gesture. Scroll down goes forward, like Premiere, and so does a
   trackpad swipe to the right. Fully zoomed out there is nothing to pan to, so
   it no-ops rather than fighting the clamp in setView. */
function timelineWheel(ev) {
  if (!E.active) return;
  ev.preventDefault();

  // Trackpads report horizontal intent in deltaX; honour it as panning too.
  const delta = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
  if (delta === 0) return;

  if (ev.altKey) {
    const r = $("timeline").getBoundingClientRect();
    const frac = clamp((ev.clientX - r.left) / r.width, 0, 1);
    const cursorT = E.viewStart + frac * viewSpan();
    // Up (negative delta) zooms IN, i.e. shrinks the span.
    zoomBy(Math.exp(delta * 0.0015), cursorT);
    return;
  }

  const span = viewSpan();
  if (span >= (S.meta.dur || 0) - 0.01) return;   // already fully zoomed out
  // One notch of a mouse wheel moves the Settings' share of the visible span
  // (8% to start; it was a fixed 20%, which Aaron found jumped too far). A
  // notch is ~100 px of delta, 3 lines or a page; a trackpad sends many small
  // deltas, so the move follows the delta. Scroll down (delta > 0) moves the
  // view RIGHT, later into the recording.
  const notches = Math.min(3, Math.abs(delta) / (ev.deltaMode === 1 ? 3 : ev.deltaMode === 2 ? 1 : 100));
  const step = span * ((S.config?.timeline_scroll ?? 8) / 100) * notches * (delta > 0 ? 1 : -1);
  setView(E.viewStart + step, E.viewEnd + step);
  redrawTimeline();
}
for (const id of ["timeline", "ruler", "hscroll"]) $(id).addEventListener("wheel", timelineWheel, { passive: false });

/* ================= ruler and scroll bar =================
   Premiere's layout: a time ruler between the overview and the lanes (click
   or drag on it to move the playhead), and a scroll bar under the lanes whose
   thumb is the visible window: drag it to scroll, drag one of its ends to
   zoom. Both follow every zoom and pan through drawWaveforms. */

// [labelled, unlabelled] tick spacing in seconds.
const RULER_STEPS = [[0.1, 0.02], [0.2, 0.05], [0.5, 0.1], [1, 0.2], [2, 0.5], [5, 1], [10, 2], [15, 5],
  [30, 5], [60, 10], [120, 30], [300, 60], [600, 120], [900, 300], [1800, 300], [3600, 600],
  [7200, 1800], [14400, 3600]];

function renderRuler() {
  const cv = $("rulerCanvas");
  const rect = cv.parentElement.getBoundingClientRect();
  const dpr = cvDpr(cv);
  const W = Math.round(rect.width), H = Math.round(rect.height);
  if (W < 2 || H < 2 || !S.meta) return;
  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const span = viewSpan();
  if (!(span > 0)) return;
  const pps = W / span;
  // The closest labels that still fit (a 10-hour label is ~50px wide).
  const [step, minor] = RULER_STEPS.find(([s]) => s * pps >= 90) || RULER_STEPS[RULER_STEPS.length - 1];
  const per = Math.round(step / minor);
  ctx.font = '500 10.5px "Segoe UI", system-ui, sans-serif';
  ctx.textBaseline = "top";
  // Integer tick numbers, so 0.1 s steps never drift into 0.30000000004.
  const last = Math.floor(E.viewEnd / minor + 1e-6);
  for (let i = Math.ceil(E.viewStart / minor - 1e-6); i <= last; i++) {
    const major = i % per === 0;
    const t = i * minor;
    const x = Math.round((t - E.viewStart) * pps);
    ctx.fillStyle = major ? "rgba(255,255,255,.45)" : "rgba(255,255,255,.18)";
    ctx.fillRect(x, H - (major ? 9 : 4), 1, major ? 9 : 4);
    if (major) {
      ctx.fillStyle = "#8b93a3";
      ctx.fillText(step >= 1 ? fmtTime(t) : fmtTime(t, true).slice(0, -1), x + 4, 3);
    }
  }
}

$("ruler").addEventListener("pointerdown", (ev) => {
  if (!E.active || ev.button !== 0) return;
  const ru = $("ruler");
  ru.setPointerCapture(ev.pointerId);
  vid.currentTime = tOfEvent(ev);
  const onMove = (mv) => { vid.currentTime = tOfEvent(mv); };
  const onUp = () => {
    ru.removeEventListener("pointermove", onMove);
    ru.removeEventListener("pointerup", onUp);
  };
  ru.addEventListener("pointermove", onMove);
  ru.addEventListener("pointerup", onUp);
});

const HS_MIN = 30;     // px: the thumb never gets too small to grab by its ends

// The thumb is the view's share of the recording, but never narrower than
// HS_MIN, so its travel is the track minus its width.
function hsGeom() {
  const w = $("hscroll").getBoundingClientRect().width;
  const full = S.meta.dur || 1;
  const span = viewSpan();
  const thumb = Math.min(w, Math.max(HS_MIN, (span / full) * w));
  return { w, full, span, thumb, room: Math.max(0, w - thumb), free: Math.max(0, full - span) };
}

function positionScrollbar() {
  if (!S.meta) return;
  const g = hsGeom();
  $("hsThumb").style.left = (g.free > 0 ? (E.viewStart / g.free) * g.room : 0) + "px";
  $("hsThumb").style.width = g.thumb + "px";
}

$("hscroll").addEventListener("pointerdown", (ev) => {
  if (!E.active || ev.button !== 0) return;
  ev.preventDefault();
  const hs = $("hscroll");
  const g = hsGeom();
  const end = ev.target.closest(".hs-end");
  if (!ev.target.closest("#hsThumb")) {
    // The track either side of the thumb: a page that way, like any scroll bar.
    const r = $("hsThumb").getBoundingClientRect();
    const step = (ev.clientX < r.left ? -1 : 1) * g.span;
    setView(E.viewStart + step, E.viewEnd + step);
    redrawTimeline();
    return;
  }
  hs.setPointerCapture(ev.pointerId);
  hs.classList.add("dragging");
  const x0 = ev.clientX;
  const s0 = E.viewStart, e0 = E.viewEnd;
  const minSpan = Math.min(2, g.full);
  const onMove = (mv) => {
    const dx = mv.clientX - x0;
    if (end) {
      // An end follows the mouse and the other end stays put: a zoom.
      const d = (dx / g.w) * g.full;
      if (end.dataset.end === "l") setView(clamp(s0 + d, 0, e0 - minSpan), e0);
      else setView(s0, clamp(e0 + d, s0 + minSpan, g.full));
    } else {
      const d = g.room > 0 ? (dx / g.room) * g.free : 0;
      setView(s0 + d, e0 + d);
    }
    redrawTimeline();
  };
  const onUp = () => {
    hs.classList.remove("dragging");
    hs.removeEventListener("pointermove", onMove);
    hs.removeEventListener("pointerup", onUp);
    hs.removeEventListener("lostpointercapture", onUp);
  };
  hs.addEventListener("pointermove", onMove);
  hs.addEventListener("pointerup", onUp);
  hs.addEventListener("lostpointercapture", onUp);
});

function updateInOutUI() {
  if (E.mode === "mark") {
    // No in/out when marking: the flags are the only things on the timeline.
    $("handleIn").hidden = $("handleOut").hidden = true;
    $("shadeL").style.width = $("shadeR").style.width = "0px";
    return;
  }
  const w = tlWidth();
  const seg = E.mode === "cut" ? currentSeg() : null;
  const open = !!seg && seg.outS === null;
  const none = E.mode === "cut" && !seg;

  // Handles belong to the selected segment; with nothing selected there is
  // nothing to point at, and an open segment has an in but no out yet.
  $("handleIn").hidden = none;
  $("handleOut").hidden = none || open;
  if (!none) {
    $("handleIn").style.left = Math.max(xOfT(E.inS) - 10, 0) + "px";
    $("handleOut").style.left = Math.min(xOfT(E.outS), w - 10) + "px";
  }

  // The shade used to dim everything outside in/out, which read as "you can't
  // go there" -- but playback is free now and in/out only describe the
  // selected segment. So no shading while a segment is open or unselected.
  const shade = !none && !open;
  $("shadeL").style.width = shade ? xOfT(E.inS) + "px" : "0px";
  $("shadeR").style.width = shade ? (w - xOfT(E.outS)) + "px" : "0px";

  $("inOutLabel").textContent = none
    ? "no segment — press I to start one"
    : open
      ? `${fmtTime(E.inS, true)} → …`
      : `${fmtTime(E.inS, true)} → ${fmtTime(E.outS, true)}`;
  $("setOutBtn").disabled = none;
  updateExportSummary();
}

function bindHandle(el, isIn) {
  el.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    el.setPointerCapture(ev.pointerId);
    // Drag updates the timeline only; the segment is written once on release,
    // so a drag across 20 segments doesn't rebuild the list on every frame.
    const seg = E.mode === "cut" ? currentSeg() : null;
    if (E.mode === "cut" && (!seg || seg.outS === null)) return;  // nothing to drag
    if (seg) pushUndo("move in/out");
    const onMove = (mv) => {
      const t = tOfEvent(mv);
      if (isIn) E.inS = clamp(t, 0, E.outS - 0.2);
      else E.outS = clamp(t, E.inS + 0.2, S.meta.dur);
      updateInOutUI();
      renderSegBands();
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      commitInOut();
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
  });
}
bindHandle($("handleIn"), true);
bindHandle($("handleOut"), false);

$("timeline").addEventListener("pointerdown", (ev) => {
  if (ev.target.classList.contains("handle")) return;
  const tl = $("timeline");
  tl.setPointerCapture(ev.pointerId);
  vid.currentTime = tOfEvent(ev);
  const onMove = (mv) => { vid.currentTime = tOfEvent(mv); };
  const onUp = () => {
    tl.removeEventListener("pointermove", onMove);
    tl.removeEventListener("pointerup", onUp);
  };
  tl.addEventListener("pointermove", onMove);
  tl.addEventListener("pointerup", onUp);
});

/* ================= transport ================= */

function togglePlay() {
  // A source-backed (full-VOD) session has no Web Audio mixer -- a full-length
  // track can't be decoded, so preview runs on the video element's own audio
  // and AE.ready stays false forever. Gating play on AE.ready made the button
  // silently do nothing there, which is the normal way stage 1 is used now.
  // Only a session that is still fetching its per-track audio should block.
  if (!AE.ready && !E.sourceBacked) return;
  if (vid.paused) {
    // Play from wherever the playhead is. In/out mark the selected segment,
    // they don't fence off the recording -- clicking somewhere else on the
    // timeline and hitting play has to work, which is how you find the next
    // moment worth cutting. Loop is the opt-in that does respect the segment.
    vid.play().catch(() => {});   // a pause right after cancels it; nothing to report
  } else {
    vid.pause();
  }
}
$("playBtn").addEventListener("click", togglePlay);
$("setInBtn").addEventListener("click", () => setInPoint(vid.currentTime));
$("setOutBtn").addEventListener("click", () => setOutPoint(vid.currentTime));

vid.addEventListener("timeupdate", () => {
  // Only Loop stops at the out-point now; otherwise playback runs on past the
  // segment the way scrubbing through a VOD should.
  if (!vid.paused && E.mode !== "mark" && E.mode !== "live" && $("loopChk").checked && E.outS > E.inS
      && vid.currentTime >= E.outS && vid.currentTime >= E.inS) {
    vid.currentTime = E.inS;
  }
});

/* Cut and Edit keys. Which key does what lives with the Markers tab's keys
   (marks.js, cutAction), so all of them change in one Hotkeys box. */
const CUT_RUN = {
  "cut.play": () => togglePlay(),
  "cut.back1": () => { vid.currentTime = Math.max(0, vid.currentTime - 1); },
  "cut.fwd1": () => { vid.currentTime = Math.min(S.meta.dur, vid.currentTime + 1); },
  "cut.back5": () => { vid.currentTime = Math.max(0, vid.currentTime - 5); },
  "cut.fwd5": () => { vid.currentTime = Math.min(S.meta.dur, vid.currentTime + 5); },
  "cut.frameBack": () => { vid.currentTime = Math.max(0, vid.currentTime - 1 / (S.meta.source_info.fps || 60)); },
  "cut.frameFwd": () => { vid.currentTime = Math.min(S.meta.dur, vid.currentTime + 1 / (S.meta.source_info.fps || 60)); },
  "cut.in": () => setInPoint(vid.currentTime),
  "cut.in2": () => setInPoint(vid.currentTime),
  "cut.out": () => setOutPoint(vid.currentTime),
  "cut.out2": () => setOutPoint(vid.currentTime),
  "cut.newSeg": () => { if (E.mode === "cut") addSegment(); },
  "cut.undo": () => undo(),
  "cut.redo": () => redo(),
  "cut.redo2": () => redo(),
  // Hunting: shift-chorded by default so they can't collide with the plain
  // letter keys, and clustered on A/D/S for one-handed use.
  "cut.talkPrev": () => jumpRegion(-1),
  "cut.talkNext": () => jumpRegion(1),
  "cut.talkSeg": () => segmentFromRegion(),
};

document.addEventListener("keydown", (ev) => {
  if (!E.active || !editorShown()) return;
  if (E.mode === "mark") return;      // the Script tab's player runs the markers' keys
  if (E.mode === "live") return;      // sequence.js runs the horizontal editor's keys
  if (E.marks && marksClaims(ev)) return;   // a marker key in a recording's workspace
  if (typingIn(document.activeElement)) return;
  if (!$("mkKeysModal").hidden) return;
  const action = cutAction(ev);
  if (!action) return;
  ev.preventDefault();
  if (document.activeElement?.tagName === "BUTTON") document.activeElement.blur();
  CUT_RUN[action]();
});

function rafLoop() {
  if (!E.active) return;
  if (E.mode === "live") {
    seqTick();
    drawPreview();
    E.raf = requestAnimationFrame(rafLoop);
    return;
  }
  const t = vid.currentTime;
  // Zoomed in and playback ran past the edge of the visible window: pan to
  // follow, keeping the same zoom level and a little lead-in room. Without
  // this, playing from an in-point on a long VOD makes the playhead vanish
  // off the right edge the moment it leaves whatever's currently on screen.
  if (!vid.paused && (t < E.viewStart || t > E.viewEnd - 0.05) && viewSpan() < S.meta.dur - 0.01) {
    const span = viewSpan();
    setView(t - span * 0.1, t - span * 0.1 + span);
    drawWaveforms();
    renderSegBands();
    positionMiniViewport();
  }
  $("playhead").style.left = xOfT(t) + "px";
  $("rulerHead").style.left = xOfT(t) + "px";
  $("timeNow").textContent = fmtTime(t, true);
  if (mkLive()) marksTick(t);
  else $("absTime").textContent = "in VOD: " + fmtTime(S.meta.start + t);
  drawPreview();
  E.raf = requestAnimationFrame(rafLoop);
}

/* ================= talk-region hunting =================

   The point of this stage: find the parts of a multi-hour VOD where Aaron
   actually said something, without scrubbing for them. It reads the MIC
   lane's cached peaks -- never the mix, which on gameplay footage is a solid
   wall of game audio and would mark the whole VOD as one region.

   Everything here is pure math over the peaks array already in memory, so
   dragging the threshold re-detects instantly. LosslessCut re-shells
   `ffmpeg silencedetect` on every threshold change, which would be unusable
   on a 4-hour file. */

const HUNT = {
  MIN_REGION_S: 0.4,   // ignore blips: a desk bump is not a sentence
  MERGE_GAP_S: 0.7,    // a breath mid-sentence must not split the region
  PREROLL_S: 0.3,      // jump slightly early so the first word isn't clipped
  PAD_OUT_S: 0.25,     // and let the tail ring out when marking a region
  FLOOR_PCT: 0.20,     // noise floor = 20th percentile of the SOUNDING buckets
  FLOOR_MULT: 2.5,     // default threshold sits this far above that floor
  TALK_FRAC: 0.06,     // ...or this fraction of talk level, whichever is higher
};

// Per-bucket loudness (0..1) for a track, normalized to that track's own peak.
// Mic gain varies session to session, so an absolute threshold would mean
// something different every recording -- everything here is relative.
function huntEnvelope(track) {
  const peaks = S.peaks[track];
  if (!Array.isArray(peaks) || !peaks.length) return null;
  const env = new Float32Array(peaks.length);
  let max = 1;
  for (let i = 0; i < peaks.length; i++) {
    const p = peaks[i];
    const a = Math.max(Math.abs(p[0]), Math.abs(p[1]));
    env[i] = a;
    if (a > max) max = a;
  }
  for (let i = 0; i < env.length; i++) env[i] /= max;
  return env;
}

/* Suggested starting threshold. Derived from the lane's own levels rather than
   a fixed constant, so a session recorded hot and one recorded quiet both open
   with a threshold that already roughly works.

   Measured against real footage: Aaron's mic is gated, so the bottom ~30% of
   buckets are EXACTLY zero and a plain noise-floor percentile returns 0, which
   would leave the threshold pinned at an arbitrary minimum. So the floor is
   measured only over buckets that actually carry signal, and the result is
   anchored to the TALK level (a fraction of the loud end), which is well
   defined whether or not the mic is gated. */
function suggestThreshold(env) {
  const sorted = Float32Array.from(env).sort();
  const at = (p) => sorted[clamp(Math.floor(sorted.length * p), 0, sorted.length - 1)] || 0;
  const loud = at(0.995) || 1;          // Aaron talking, ignoring stray spikes

  // Noise floor over sounding buckets only -- silence from a gate says nothing
  // about how loud the room is when the gate is open.
  let firstSounding = 0;
  while (firstSounding < sorted.length && sorted[firstSounding] <= 0) firstSounding++;
  const soundingSpan = sorted.length - firstSounding;
  const floor = soundingSpan > 0
    ? sorted[firstSounding + Math.floor(soundingSpan * HUNT.FLOOR_PCT)] || 0
    : 0;

  // Whichever is higher: clear of the room noise, or a sensible fraction of
  // talk level. The second term is what carries a gated mic.
  const want = Math.max(floor * HUNT.FLOOR_MULT, loud * HUNT.TALK_FRAC);
  return clamp(want, 0.005, Math.max(0.01, loud * 0.6));
}

/* Threshold crossing -> regions, with the two cleanups that make the output
   usable: short blips dropped, and near-adjacent runs merged so one sentence
   is one region instead of six. */
function detectRegions(env, threshold, dur) {
  if (!env || !env.length || !(dur > 0)) return [];
  const secPerBucket = dur / env.length;
  const runs = [];
  let start = -1;
  for (let i = 0; i < env.length; i++) {
    if (env[i] >= threshold) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      runs.push([start, i]);
      start = -1;
    }
  }
  if (start >= 0) runs.push([start, env.length]);

  const mergeBuckets = HUNT.MERGE_GAP_S / secPerBucket;
  const merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && r[0] - last[1] <= mergeBuckets) last[1] = r[1];
    else merged.push([r[0], r[1]]);
  }

  const minBuckets = HUNT.MIN_REGION_S / secPerBucket;
  const out = [];
  for (const [a, b] of merged) {
    if (b - a < minBuckets) continue;
    out.push({ start: a * secPerBucket, end: b * secPerBucket });
  }
  return out;
}

// Recompute regions from the current track + threshold. Cheap enough to call
// straight from the slider's input event.
function refreshHunt(redraw = true) {
  const h = E.hunt;
  if (!h) { updateHuntUI(); return; }
  h.regions = h.env ? detectRegions(h.env, h.threshold, S.meta.dur) : [];
  // Indexes refer to the old list; a new threshold renumbers everything.
  h.atIndex = null;
  h.anchorAt = null;
  updateHuntUI();
  if (redraw) { drawWaveforms(); renderMinimap(); }
}

/* Called whenever the mic lane's peaks land (auto-generated on open, or
   generated by hand later). Picks up the remembered threshold if there is
   one, otherwise suggests one from this recording's own noise floor. */
function initHunt() {
  const track = autoWaveTrack();
  if (track == null || !haveWaveform(track)) {
    E.hunt = null;
    updateHuntUI();
    return;
  }
  const env = huntEnvelope(track);
  if (!env) { E.hunt = null; updateHuntUI(); return; }
  const remembered = parseFloat(localStorage.getItem("huntThreshold"));
  E.hunt = {
    track,
    env,
    threshold: Number.isFinite(remembered) ? remembered : suggestThreshold(env),
    regions: [],
    atIndex: null,      // which region the last jump landed on
    anchorAt: null,     // and where it parked the playhead, to detect a scrub
    show: E.hunt ? E.hunt.show : true,
  };
  refreshHunt();
}

function huntRegionAt(t) {
  const h = E.hunt;
  if (!h) return null;
  return h.regions.find((r) => t >= r.start && t <= r.end) || null;
}

/* Jump to the next/previous region's start. Pre-roll is subtracted here (not
   baked into the region) so the drawn band still shows where talking really
   begins. */
/* Next/previous talking part.

   Anchored on the region we last jumped to, not on the playhead. Jumping lands
   the playhead PREROLL_S *before* the region start, so a playhead-relative
   search finds that same region again ("next" repeats itself forever), and
   pressing twice quickly is worse still because the seek hasn't committed when
   the second press reads currentTime. Remembering the index sidesteps both.

   The anchor is dropped whenever the playhead moves somewhere we didn't send
   it (a scrub, a click, playback drifting on), so "next" then means next from
   wherever Aaron actually is. */
function jumpRegion(dir) {
  const h = E.hunt;
  if (!h || !h.regions.length) return;

  let i;
  if (Number.isInteger(h.atIndex) && h.regions[h.atIndex] && huntAnchorHolds()) {
    i = h.atIndex + (dir > 0 ? 1 : -1);
  } else {
    // No usable anchor: fall back to the playhead. Bias by the pre-roll so
    // sitting in a region's lead-in still counts as being in that region.
    const t = vid.currentTime + HUNT.PREROLL_S;
    i = dir > 0
      ? h.regions.findIndex((r) => r.start > t + 0.05)
      : (() => {
          let last = -1;
          for (let k = 0; k < h.regions.length; k++) {
            if (h.regions[k].start < t - 0.05) last = k; else break;
          }
          return last;
        })();
  }
  if (i < 0 || i >= h.regions.length) return;

  const target = h.regions[i];
  h.atIndex = i;
  h.anchorAt = Math.max(0, target.start - HUNT.PREROLL_S);
  vid.currentTime = h.anchorAt;
  ensureVisible(target.start, target.end);
  updateHuntUI();
}

// The anchor is only trustworthy while the playhead is still parked where the
// last jump put it. A seek of our own reads back exactly; anything else (scrub,
// playback) has moved on, and half a second of tolerance covers a frame or two
// of drift plus a seek that hasn't committed yet.
function huntAnchorHolds() {
  const h = E.hunt;
  return h && typeof h.anchorAt === "number"
    && Math.abs(vid.currentTime - h.anchorAt) < 0.5;
}

// Turn the region under the playhead into a segment -- the whole hunt loop in
// one key: jump, listen, keep it, jump again.
function segmentFromRegion() {
  const h = E.hunt;
  if (!h || E.mode !== "cut") return;
  const t = vid.currentTime;
  // The playhead usually sits in the pre-roll, just before the region it
  // jumped to, so fall back to a region starting shortly ahead.
  const r = huntRegionAt(t)
    || h.regions.find((x) => x.start >= t - HUNT.PREROLL_S - 0.05 && x.start <= t + 1);
  if (!r) return;
  const seg = {
    id: newSegId(),
    name: `clip ${E.segments.length + 1}`,
    inS: clamp(r.start - HUNT.PREROLL_S, 0, S.meta.dur),
    outS: clamp(r.end + HUNT.PAD_OUT_S, 0, S.meta.dur),
  };
  if (seg.outS - seg.inS < 0.2) return;
  pushUndo("segment from talk");
  E.segments.push(seg);
  selectSegment(seg.id);
  saveSegments();
}

// Pan the timeline to a region when it lands outside the zoom window, mirroring
// what selectSegment does for segments.
function ensureVisible(a, b) {
  if (a >= E.viewStart && b <= E.viewEnd) return;
  const span = Math.max(viewSpan(), (b - a) * 1.6);
  const center = (a + b) / 2;
  setView(center - span / 2, center + span / 2);
  drawWaveforms();
  renderSegBands();
  positionMiniViewport();
  updateZoomLabel();
}

function updateHuntUI() {
  const h = E.hunt;
  const row = $("huntRow");
  if (!row) return;
  const on = !!h;
  row.classList.toggle("disabled", !on);
  $("huntThresh").disabled = !on;
  $("huntPrev").disabled = !on || !h.regions.length;
  $("huntNext").disabled = !on || !h.regions.length;
  $("huntMark").disabled = !on || !h.regions.length || E.mode !== "cut";
  $("huntShow").disabled = !on;
  if (!on) {
    $("huntCount").textContent = "mic waveform needed";
    return;
  }
  $("huntThresh").value = String(Math.round(h.threshold * 1000));
  $("huntShow").checked = h.show;
  const total = h.regions.reduce((a, r) => a + (r.end - r.start), 0);
  $("huntCount").textContent = h.regions.length
    ? `${h.regions.length} parts · ${fmtTime(total)} of talk`
    : "no parts at this threshold";
}

/* ================= undo / redo =================

   Snapshots of the segment list, not a command log. The list is small (tens of
   rows of four scalar fields), the operations are all whole-list edits anyway,
   and a snapshot can't drift out of sync with the thing it's supposed to
   restore the way an inverse-operation stack can.

   Every mutating path calls pushUndo(label) BEFORE it changes anything, so the
   top of the stack is always the state to go back to. */

const UNDO_LIMIT = 100;

function snapshotSegments() {
  return {
    segments: E.segments.map((s) => ({ ...s })),
    selectedSeg: E.selectedSeg,
  };
}

function pushUndo(label) {
  if (E.mode !== "cut") return;          // stage 2 has no segment list
  // `at`: in a recording's workspace, Ctrl+Z undoes whichever list (these or
  // the markers) changed last (marks.js, marksClaims).
  E.undo.push({ label, state: snapshotSegments(), at: Date.now() });
  if (E.undo.length > UNDO_LIMIT) E.undo.shift();
  // A fresh edit invalidates anything that was redoable from here.
  E.redo.length = 0;
  updateUndoUI();
}

function applySnapshot(snap) {
  E.segments = snap.segments.map((s) => ({ ...s }));
  E.selectedSeg = snap.selectedSeg;
  // The selection may point at a segment that no longer exists (undoing an
  // add), so fall back rather than leaving a dangling id.
  if (!E.segments.some((s) => s.id === E.selectedSeg)) {
    E.selectedSeg = E.segments.length ? E.segments[E.segments.length - 1].id : null;
  }
  syncInOutFromSeg();
  renderSegments();
  saveSegments();
}

function undo() {
  if (E.mode !== "cut" || !E.undo.length) return;
  const entry = E.undo.pop();
  E.redo.push({ label: entry.label, state: snapshotSegments(), at: Date.now() });
  applySnapshot(entry.state);
  flashUndo(`Undid: ${entry.label}`);
  updateUndoUI();
}

function redo() {
  if (E.mode !== "cut" || !E.redo.length) return;
  const entry = E.redo.pop();
  E.undo.push({ label: entry.label, state: snapshotSegments(), at: Date.now() });
  applySnapshot(entry.state);
  flashUndo(`Redid: ${entry.label}`);
  updateUndoUI();
}

function resetUndo() {
  E.undo = [];
  E.redo = [];
  updateUndoUI();
}

function updateUndoUI() {
  const u = $("undoBtn"), r = $("redoBtn");
  if (!u || !r) return;
  const off = E.mode !== "cut";
  u.disabled = off || !E.undo.length;
  r.disabled = off || !E.redo.length;
  u.title = E.undo.length ? `Undo: ${E.undo[E.undo.length - 1].label} (ctrl+Z)` : "Nothing to undo";
  r.title = E.redo.length ? `Redo: ${E.redo[E.redo.length - 1].label} (ctrl+shift+Z)` : "Nothing to redo";
}

// Undo is invisible on a long segment list -- a row far off screen can change
// with nothing to see. A brief line says what just happened.
let undoFlashTimer = 0;
function flashUndo(msg) {
  const el = $("undoFlash");
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(undoFlashTimer);
  undoFlashTimer = setTimeout(() => { el.hidden = true; }, 1600);
}

/* ================= segments ================= */

let segSaveTimer = 0;
// True while any export job runs, so a segment edit mid-export can't
// re-enable the Export button renderSegments otherwise sets.
let EXPORT_BUSY = false;

async function loadSegments() {
  try {
    const rows = await api(`/api/session/${S.sessionId}/segments`);
    E.segments = Array.isArray(rows) ? rows : [];
  } catch {
    E.segments = [];
  }
  // No default whole-VOD segment any more: setting an in-point is what
  // creates a segment, so opening with one would mean every session starts
  // with a clip Aaron didn't ask for.
  resetUndo();
  if (E.segments.length) {
    selectSegment(E.segments[0].id);
  } else {
    E.selectedSeg = null;
    syncInOutFromSeg();
    renderSegments();
  }
}

// Segments persist to the session folder, so a reload never loses marked clips.
function saveSegments() {
  clearTimeout(segSaveTimer);
  segSaveTimer = setTimeout(async () => {
    try {
      await api(`/api/session/${S.sessionId}/segments`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(E.segments),
      });
    } catch (e) {
      $("batchError").textContent = "Couldn't save segments: " + e.message;
      $("batchError").hidden = false;
    }
  }, 250);
}

/* Live-segment model (LosslessCut's): segments are the only concept. One is
   always selected, and I/O edit THAT one. This is what makes a segment's
   bounds revisable -- the old snapshot model froze them on creation. */

function currentSeg() {
  return E.segments.find((s) => s.id === E.selectedSeg) || null;
}

function newSegId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function addSegment() {
  pushUndo("add segment");
  const start = clamp(vid.currentTime, 0, Math.max(0, S.meta.dur - 0.5));
  const seg = {
    id: newSegId(),
    name: `clip ${E.segments.length + 1}`,
    inS: start,
    outS: clamp(start + 10, start + 0.2, S.meta.dur),
  };
  E.segments.push(seg);
  selectSegment(seg.id);
  saveSegments();
}

/* In / out point flow (LosslessCut's).

   The segment list is the source of truth; E.inS/E.outS just mirror whichever
   segment is selected, for the handles and the shading. A segment with
   `outS === null` is OPEN: its in-point is set and it's waiting for an out.

   The cycle Aaron asked for:
     set in   -> opens a NEW segment at the playhead (only the in-point shows)
     set out  -> closes the selected segment
     set in   -> opens another new one
   Setting in while a segment is already open MOVES that open in-point rather
   than stacking up empty segments, since that's a correction, not a new clip. */

function openSeg() {
  const seg = currentSeg();
  return seg && seg.outS === null ? seg : null;
}

function setInPoint(t) {
  if (E.mode !== "cut") {              // stage 2 trims one clip, no segments
    E.inS = clamp(t, 0, E.outS - 0.2);
    updateInOutUI();
    return;
  }
  const at = clamp(t, 0, Math.max(0, S.meta.dur - 0.2));
  pushUndo("set in point");

  const open = openSeg();
  if (open) {
    open.inS = at;                     // still open: this is a correction
  } else {
    const seg = { id: newSegId(), name: `clip ${E.segments.length + 1}`,
                  inS: at, outS: null };
    E.segments.push(seg);
    E.selectedSeg = seg.id;
  }
  syncInOutFromSeg();
  renderSegments();
  saveSegments();
}

function setOutPoint(t) {
  if (E.mode !== "cut") {
    E.outS = clamp(t, E.inS + 0.2, S.meta.dur);
    updateInOutUI();
    return;
  }
  const seg = currentSeg();
  // Nothing selected, or the selected one is already closed and the playhead
  // sits before its in-point -- there's no sensible segment to close.
  if (!seg) return;
  const at = clamp(t, seg.inS + 0.2, S.meta.dur);
  if (at <= seg.inS) return;
  pushUndo("set out point");
  seg.outS = at;
  syncInOutFromSeg();
  renderSegments();
  saveSegments();
}

// Mirror the selected segment into the in/out the timeline draws. An open
// segment has no out yet, so the out handle parks at the in-point and the UI
// reports it as open rather than as a zero-length clip.
function syncInOutFromSeg() {
  const seg = currentSeg();
  if (!seg) {
    E.inS = 0;
    E.outS = S.meta.dur;
  } else {
    E.inS = clamp(seg.inS, 0, Math.max(0, S.meta.dur - 0.2));
    E.outS = seg.outS === null ? E.inS : clamp(seg.outS, E.inS + 0.2, S.meta.dur);
  }
  updateInOutUI();
}

function commitInOut() {
  const seg = E.mode === "cut" ? currentSeg() : null;
  if (seg) {
    seg.inS = E.inS;
    seg.outS = E.outS;
    renderSegments();
    saveSegments();
  }
  updateInOutUI();
}


function deleteSegment(id) {
  pushUndo("delete segment");
  E.segments = E.segments.filter((s) => s.id !== id);
  if (E.selectedSeg === id) E.selectedSeg = null;
  renderSegments();
  saveSegments();
}

function selectSegment(id, seek = true) {
  const seg = E.segments.find((s) => s.id === id);
  if (!seg) return;
  E.selectedSeg = id;
  if (E.marks) marksDeselect();      // I / O are this segment's now, not a marker's clip
  syncInOutFromSeg();
  if (seek) vid.currentTime = E.inS;
  // Picking a segment from the list should bring it into view even when
  // zoomed in elsewhere on a long VOD -- pan without changing zoom level if
  // it already fits, otherwise zoom out just enough for it plus headroom.
  const segEnd = seg.outS === null ? seg.inS : seg.outS;
  if (seg.inS < E.viewStart || segEnd > E.viewEnd) {
    const segSpan = segEnd - seg.inS;
    const span = Math.max(viewSpan(), segSpan * 1.6);
    const center = (seg.inS + segEnd) / 2;
    setView(center - span / 2, center + span / 2);
    drawWaveforms();
    positionMiniViewport();
    updateZoomLabel();
  }
  updateInOutUI();
  renderSegments();
}

function segFrames(seg) {
  return Math.round((seg.outS - seg.inS) * (S.meta.source_info.fps || 60));
}

// A lossless export stamps the segment with the file it made and the bounds it
// was cut at. Moving its in or out makes it a different cut, so it counts as
// new again; a rename doesn't.
function segExported(seg) {
  const x = seg.exported;
  return !!x && x.inS === seg.inS && x.outS === seg.outS;
}

// Re-export: drop the stamp, so the next Export includes it (as "name (2)").
function reexportSegment(id) {
  const seg = E.segments.find((s) => s.id === id);
  if (!seg?.exported) return;
  pushUndo("re-export segment");
  delete seg.exported;
  renderSegments();
  saveSegments();
}

function renderSegments() {
  const list = $("segList");
  list.innerHTML = "";
  if (!E.segments.length) {
    list.innerHTML =
      `<div class="empty-seg">No segments yet.<br>` +
      `Press <kbd>I</kbd> at the start of a moment, then <kbd>O</kbd> at the end.</div>`;
  }

  E.segments.forEach((seg, i) => {
    const row = document.createElement("div");
    row.className = "seg-row" + (E.selectedSeg === seg.id ? " sel" : "")
      + (seg.outS === null ? " open" : "") + (segExported(seg) ? " exported" : "");
    row.innerHTML =
      `<div class="seg-idx">${i + 1}</div>` +
      `<input class="seg-name" spellcheck="false" maxlength="80">` +
      `<button class="seg-del" title="Remove segment">&times;</button>` +
      `<div class="seg-meta">${seg.outS === null
          ? `${fmtTime(seg.inS, true)} → <span class="seg-open">set an out point (O)</span>`
          : `${fmtTime(seg.inS, true)} → ${fmtTime(seg.outS, true)} · ` +
            `${(seg.outS - seg.inS).toFixed(1)}s · ${segFrames(seg)}f`}</div>`;

    // Made from a Twitch clip: say whose (textContent, it's viewer-written).
    if (seg.twitch) {
      const tw = document.createElement("div");
      tw.className = "seg-twitch";
      const who = document.createElement("b");
      who.textContent = seg.twitch.creator || "someone";
      tw.append("Twitch clip by ", who, ` · ${seg.twitch.views ?? 0} views`);
      row.appendChild(tw);
    }
    if (seg.exported) {
      const ex = document.createElement("div");
      ex.className = "seg-exp";
      if (segExported(seg)) {
        const file = document.createElement("b");
        file.textContent = seg.exported.file || "";
        ex.append("Exported · ", file, seg.exported.gone ? " · file deleted since" : "");
        const again = document.createElement("button");
        again.className = "seg-again";
        again.textContent = "Re-export";
        again.title = "Include it in the next export again (makes a second copy)";
        again.addEventListener("click", (ev) => { ev.stopPropagation(); reexportSegment(seg.id); });
        ex.append(again);
      } else {
        ex.classList.add("changed");
        ex.textContent = "Changed since it was exported, so it exports again";
      }
      row.appendChild(ex);
    }
    const nameInput = row.querySelector(".seg-name");
    nameInput.value = seg.name;
    nameInput.addEventListener("click", (ev) => ev.stopPropagation());
    nameInput.addEventListener("input", () => { seg.name = nameInput.value; saveSegments(); });

    row.querySelector(".seg-del").addEventListener("click", (ev) => {
      ev.stopPropagation();
      deleteSegment(seg.id);
    });
    row.addEventListener("click", () => selectSegment(seg.id));
    list.appendChild(row);
  });

  // Only closed segments count: an open one has no length yet and can't be
  // exported, so it must not inflate the total or enable the export button.
  const done = E.segments.filter((s) => s.outS !== null);
  const n = done.length;
  const total = done.reduce((a, s) => a + (s.outS - s.inS), 0);
  const openN = E.segments.length - n;
  // Export only takes what hasn't been exported yet, so a second click can't
  // make a second copy of everything.
  const fresh = done.filter((s) => !segExported(s)).length;
  $("segCount").textContent = E.segments.length || "";
  $("segTotal").textContent = E.segments.length
    ? `${n} segment${n === 1 ? "" : "s"} · ${total.toFixed(1)}s total`
      + (n - fresh ? ` · ${n - fresh} exported` : "")
      + (openN ? ` · ${openN} open` : "")
    : "";
  const btn = $("losslessBtn");
  btn.textContent = n && !fresh ? "All exported"
    : fresh < n ? `Export ${fresh} new (lossless)` : "Export all (lossless)";
  btn.disabled = !fresh || EXPORT_BUSY;
  renderSegBands();
}

// Positioned in px via xOfT (zoom-aware) rather than % of full duration, so
// bands track the current zoom window. Segments entirely outside the view
// are skipped rather than drawn as slivers at the edge.
function renderSegBands() {
  if (!S.meta) return;
  $("segLayer").innerHTML = E.segments.map((seg, i) => {
    if (seg.outS === null) {
      if (seg.inS < E.viewStart || seg.inS > E.viewEnd) return "";
      const x = xOfT(seg.inS);
      return `<div class="seg-band open${E.selectedSeg === seg.id ? " sel" : ""}"` +
             ` style="left:${x}px;width:2px"></div>`;
    }
    if (seg.outS < E.viewStart || seg.inS > E.viewEnd) return "";
    const left = xOfT(seg.inS);
    const width = Math.max(xOfT(seg.outS) - left, 2);
    return `<div class="seg-band${E.selectedSeg === seg.id ? " sel" : ""}` +
           `${segExported(seg) ? " exported" : ""}" ` +
           `style="left:${left}px;width:${width}px"><b>${i + 1}</b></div>`;
  }).join("");
  if (typeof renderClipBands === "function") renderClipBands();
}

$("addSegBtn").addEventListener("click", addSegment);

// Live segments can be created out of order, so an explicit sort is needed.
$("undoBtn").addEventListener("click", undo);
$("redoBtn").addEventListener("click", redo);
$("sortSegBtn").addEventListener("click", () => {
  if (E.segments.length < 2) return;
  pushUndo("sort segments");
  E.segments.sort((a, b) => a.inS - b.inS);
  renderSegments();
  saveSegments();
});

/* ================= export ================= */

const LAYOUT_NAMES = { landscape: "Landscape 1920x1080", stacked: "Portrait Stacked 1080x1920" };

// The portrait toggles change the look enough to belong in the summary line,
// and its frame size is no longer fixed, so it's named from state.
function layoutSummary() {
  if (E.layout !== "portrait") return LAYOUT_NAMES[E.layout] || E.layout;
  const bits = [E.blurBg ? "blur bg" : "black bg"];
  if (E.facecam) bits.push("facecam");
  if (E.mainScale !== 1) bits.push(`main ${Math.round(E.mainScale * 100)}%`);
  return `Portrait 1080x${E.outH} · ${bits.join(", ")}`;
}

function updateExportSummary() {
  if (!S.meta) return;
  const on = E.tracks.map((t, i) => t.enabled ? trackLabel(i) + (t.volume !== 1 ? ` ${Math.round(t.volume * 100)}%` : "") : null).filter(Boolean);
  $("exportSummary").innerHTML =
    `${layoutSummary()}<br>` +
    `Trim: ${fmtTime(E.inS, true)} → ${fmtTime(E.outS, true)} (${(E.outS - E.inS).toFixed(1)}s)<br>` +
    `Audio: ${on.length ? on.join(", ") : "none (silent)"}`;
}

// Only one render runs at a time, so every export button locks during a job.
// Each caller names its own progress/result elements so the status shows up in
// the panel the click came from.
const EXPORT_UI = { progress: "exportProgress", fill: "exportFill", pct: "exportPct", done: "exportDone", error: "exportError" };
const BATCH_UI = { progress: "batchProgress", fill: "batchFill", pct: "batchPct", done: "batchDone", error: "batchError" };
const EXPORT_BTNS = ["exportBtn", "addQueueBtn", "exportQueueBtn", "losslessBtn"];

function describeResult(r) {
  if (!r) return "Done.";
  if (!r.saved) return "Saved: " + r.name;          // single clip
  const parts = [`Saved ${r.count} of ${r.total}`];
  if (r.failed && r.failed.length) {
    parts.push(`${r.failed.length} failed: ` + r.failed.map((f) => f.name).join(", "));
  }
  return parts.join(" · ");
}

async function runExportJob(url, payload, label, ui = EXPORT_UI) {
  const wasDisabled = EXPORT_BTNS.map((id) => $(id).disabled);
  EXPORT_BTNS.forEach((id) => { $(id).disabled = true; });
  EXPORT_BUSY = true;
  for (const id of ["exportDone", "exportError", "batchDone", "batchError"]) $(id).hidden = true;
  $(ui.progress).hidden = false;
  try {
    const res = await post(url, payload);
    const job = await pollJob(res.job_id, (p) => {
      $(ui.fill).style.width = Math.round(p * 100) + "%";
      $(ui.pct).textContent = Math.round(p * 100) + "%";
    });
    $(ui.done).textContent = describeResult(job.result);
    // Cut from a recording: they're in Clips now, ready to tag and edit.
    if (ui === BATCH_UI && E.marks && job.result?.count) {
      $(ui.done).append(" ", phoneBtn("Open Clips", "", () => { show("clips"); loadCutClips(); }));
    }
    $(ui.done).hidden = false;
    refreshExports();
    return job;                 // callers inspect result.failed
  } catch (e) {
    $(ui.error).textContent = `${label} failed: ` + e.message;
    $(ui.error).hidden = false;
    return null;
  } finally {
    // Restore rather than blanket-enable: the batch buttons stay disabled
    // when there are no segments.
    EXPORT_BUSY = false;
    EXPORT_BTNS.forEach((id, i) => { $(id).disabled = wasDisabled[i]; });
    $(ui.progress).hidden = true;
    $(ui.fill).style.width = "0%";
  }
}

function mixPayload() {
  return {
    layout: E.layout,
    crops: E.crops,
    divider: E.divider,
    audio: E.tracks.map((t) => ({ enabled: t.enabled, volume: t.volume })),
    main_scale: E.mainScale,
    out_h: E.outH,
    blur_bg: E.blurBg,
    facecam: E.facecam,
    face_box: { ...E.faceBox },
    // `w` internally, `scale` on the wire -- see the E.watermark comment.
    watermark: { enabled: E.watermark.enabled, x: E.watermark.x,
                 y: E.watermark.y, scale: E.watermark.w },
  };
}

/* ---- stage 1: lossless cuts ---- */

$("losslessBtn").addEventListener("click", async () => {
  // Already-exported segments are skipped; Re-export on a row puts one back.
  const todo = E.segments.filter((s) => s.outS !== null && !segExported(s))
    .map((s) => ({ id: s.id, name: s.name, inS: s.inS, outS: s.outS }));
  if (!todo.length) return;
  const sid = S.sessionId;
  const job = await runExportJob("/api/export/batch", {
    session_id: sid,
    mode: "lossless",
    segments: todo.map((s) => ({ name: s.name, in_s: s.inS, out_s: s.outS })),
    ...mixPayload(),
  }, "Lossless export", BATCH_UI);
  const items = job?.result?.items || [];
  if (!items.length) return;

  // Stamp with the bounds that were SENT: if he moved an in/out while it
  // rendered, that segment reads as changed and exports again.
  const at = new Date().toISOString();
  const stamps = new Map();
  for (const it of items) {
    const s = todo[it.index];
    if (s) stamps.set(s.id, { file: it.name, path: it.path, inS: s.inS, outS: s.outS, at });
  }
  const stamp = (list) => list.forEach((s) => { if (stamps.has(s.id)) s.exported = stamps.get(s.id); });
  if (S.sessionId === sid && E.mode === "cut") {
    stamp(E.segments);
    // Into the undo history too, so Ctrl+Z past the export never un-greys it.
    for (const e of [...E.undo, ...E.redo]) stamp(e.state.segments);
    renderSegments();
    saveSegments();
  } else {
    // Moved on to another recording while it exported: stamp the saved list.
    try {
      const rows = await api(`/api/session/${sid}/segments`);
      stamp(rows);
      await api(`/api/session/${sid}/segments`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(rows),
      });
    } catch {}
  }
});

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---- stage 2: presets ----
   A preset is the whole look: layout, every crop box, the facecam divider and
   the full mixer state. Stored server-side so it survives a reload, a restart
   and a different browser. */

let PRESETS = [];

function applyTrackSnapshot(audio) {
  if (!Array.isArray(audio)) return;
  E.tracks.forEach((t, i) => {
    const a = audio[i];
    if (!a) return;          // preset was saved against fewer tracks; leave the rest
    t.enabled = a.enabled !== false;
    t.solo = !!a.solo;
    t.volume = typeof a.volume === "number" ? a.volume : 1;
    t.hidden = !!a.hidden;
  });
  syncAudioRowState();
  applyGains();
}

function renderPresetSelect() {
  const sel = $("presetSelect");
  const keep = sel.value;
  sel.innerHTML = `<option value="">None</option>` +
    PRESETS.map((p) => `<option>${escapeHtml(p.name)}</option>`).join("");
  sel.value = PRESETS.some((p) => p.name === keep) ? keep : "";
  const has = !!sel.value;
  $("presetApply").disabled = !has;
  $("presetDelete").disabled = !has;
}

async function loadPresets() {
  try { PRESETS = (await api("/api/presets")).presets || []; } catch { PRESETS = []; }
  renderPresetSelect();
}

$("presetSelect").addEventListener("change", renderPresetSelect);

$("presetApply").addEventListener("click", () => {
  const p = PRESETS.find((x) => x.name === $("presetSelect").value);
  if (!p) return;
  E.crops = JSON.parse(JSON.stringify(p.crops || {}));
  E.divider = typeof p.divider === "number" ? p.divider : 0.35;
  $("dividerSlider").value = Math.round(E.divider * 100);
  $("dividerVal").textContent = Math.round(E.divider * 100) + "%";

  // Floor at 1: below that the main crop stops reaching the frame edges and
  // black bars appear on the sides, which is the thing this layout avoids.
  E.mainScale = Math.max(1, typeof p.main_scale === "number" ? p.main_scale : 1);
  E.outH = cleanOutH(p.out_h);
  $("ratioSelect").value = String(E.outH);
  if (p.face_box) E.faceBox = { ...E.faceBox, ...p.face_box };

  // A preset saved as its own Blur or FaceCam layout becomes portrait plus the
  // two switches. An old Blur preset also framed its main crop under the role
  // name "blur", so carry that across rather than dropping back to a default.
  const legacy = LEGACY_LAYOUTS[p.layout];
  if (legacy && E.crops.blur && !E.crops.facecamMain) {
    E.crops.facecamMain = { ...E.crops.blur };
  }
  conformMainBox();
  syncMainScale();
  refitMainBox();          // float drift, or a box wider than 16:9
  E.blurBg = legacy ? legacy.blurBg : p.blur_bg !== false;
  E.facecam = legacy ? legacy.facecam : !!p.facecam;
  $("blurBgChk").checked = E.blurBg;
  $("facecamChk").checked = E.facecam;

  const w = p.watermark || {};
  E.watermark = {
    enabled: !!w.enabled && E.wmExists,     // never turn on art that isn't there
    x: typeof w.x === "number" ? w.x : E.watermark.x,
    y: typeof w.y === "number" ? w.y : E.watermark.y,
    w: typeof w.scale === "number" ? w.scale : E.watermark.w,
  };
  E.wmTouched = true;      // a preset's placement is deliberate
  $("wmChk").checked = E.watermark.enabled;
  $("wmScale").value = Math.round(E.watermark.w * 100);
  $("wmSizeWrap").hidden = !E.watermark.enabled;

  applyTrackSnapshot(p.audio);
  // force: the preset's layout is often the one already selected, but its
  // crops just changed underneath, so the boxes have to be rebuilt regardless.
  // A horizontal preset's landscape layout means nothing to a vertical edit.
  const lay = seqVertical() && !["portrait", "stacked"].includes(LEGACY_LAYOUTS[p.layout]?.layout || p.layout)
    ? "portrait" : p.layout || E.layout;
  setLayout(lay, true);
  let ovs = 0;
  if (E.mode === "live") {
    lookEdited();               // onto the piece the look panel is on
    seqTracksChanged();
    // Its overlays, each for the whole video (overlay.js). A preset saved
    // without any leaves this clip's overlays alone.
    ovs = ovApplyPreset(p.overlays);
  } else {
    syncTimelineHeight();
    redrawTimeline();
  }
  $("presetNote").textContent = `Applied "${p.name}"` +
    (ovs ? ` with ${ovs} overlay${ovs > 1 ? "s" : ""} (Ctrl+Z takes them off).` : ".");
});

$("presetSave").addEventListener("click", async () => {
  const name = (window.prompt("Save preset as",
    $("presetSelect").value || "") || "").trim();
  if (!name) return;
  try {
    PRESETS = (await post("/api/presets", {
      name,
      ...mixPayload(),
      // Overrides mixPayload's export-shaped audio: a preset restores solo and
      // lane visibility too, which the exporter has no use for.
      audio: E.tracks.map((t) => ({
        enabled: t.enabled, solo: t.solo, volume: t.volume, hidden: !!t.hidden })),
      // The timeline editor's overlays (overlay.js); left out elsewhere, so
      // the server keeps what the preset already had.
      ...(E.mode === "live" && SQ.on ? { format: S.format, overlays: ovPresetItems() } : {}),
    })).presets || [];
    renderPresetSelect();
    $("presetSelect").value = name;
    renderPresetSelect();
    const n = E.mode === "live" && SQ.on ? (ovPresetItems() || []).length : 0;
    $("presetNote").textContent = `Saved "${name}"` + (n ? ` with ${n} overlay${n > 1 ? "s" : ""}.` : ".");
  } catch (e) {
    $("presetNote").textContent = "Save failed: " + e.message;
  }
});

$("presetDelete").addEventListener("click", async () => {
  const name = $("presetSelect").value;
  if (!name || !window.confirm(`Delete preset "${name}"?`)) return;
  try {
    PRESETS = (await post("/api/presets/delete", { name })).presets || [];
    renderPresetSelect();
    $("presetNote").textContent = `Deleted "${name}".`;
  } catch (e) {
    $("presetNote").textContent = "Delete failed: " + e.message;
  }
});

/* ---- stage 2: export queue ----
   Each queued clip snapshots the settings it was added with, so one run can
   render clips that were each treated differently. */

const RATIO_SHORT = { 1350: " 4:5", 1080: " 1:1" };
const LAYOUT_SHORT = { landscape: "Landscape", portrait: "Portrait", stacked: "Stacked",
                       // legacy keys, still possible on an old queued clip
                       blur: "Portrait", facecam: "Portrait", full: "Portrait" };
let EXPORT_QUEUE = [];

/* Once the last stage 1 clip has been queued there is nothing to advance to,
   so the primary button stops being "add" and becomes a second Export Queue
   trigger. By that point a pass through a folder has trained the hand to click
   in this spot, and the real run button sits below a list that has just grown
   long enough to push it around. */
let addBtnRunsQueue = false;

function setAddBtnMode(runsQueue) {
  addBtnRunsQueue = runsQueue;
  // Not .queue-run -- that class carries the standalone button's own width and
  // margin, which would break this one out of the two-column action grid.
  $("addQueueBtn").classList.toggle("queue-mode", runsQueue);
  syncAddBtnLabel();
}

function syncAddBtnLabel() {
  const btn = $("addQueueBtn");
  const n = EXPORT_QUEUE.length;
  if (addBtnRunsQueue) {
    btn.textContent = n ? `Export Queue (${n})` : "Export Queue";
    btn.disabled = !n;
  } else {
    btn.textContent = "Add to Export Queue";
    btn.disabled = false;
  }
}

function renderExportQueue() {
  const n = EXPORT_QUEUE.length;
  const btn = $("exportQueueBtn");
  btn.textContent = n ? `Export Queue (${n})` : "Export Queue";
  btn.disabled = !n;
  syncAddBtnLabel();

  const box = $("queuedList");
  if (!n) { box.innerHTML = ""; return; }
  const here = S.meta?.src;
  box.innerHTML = `<div class="ql-head">Queued (${n})</div>` +
    EXPORT_QUEUE.map((i) =>
      `<div class="ql-row${i.path === here ? " mine" : ""}">` +
      `<span class="ql-name"></span>` +
      // A queue can mix ratios, so 4:5 and 1:1 are called out rather than left invisible.
      `<span class="ql-layout dim">${LAYOUT_SHORT[i.layout] || i.layout || ""}` +
      `${RATIO_SHORT[i.out_h] || ""}</span>` +
      `<button class="ql-del" title="Remove from queue">&times;</button></div>`).join("");
  // Filenames go in as text, never markup.
  [...box.querySelectorAll(".ql-row")].forEach((row, idx) => {
    row.querySelector(".ql-name").textContent = EXPORT_QUEUE[idx].name;
    row.querySelector(".ql-del").addEventListener("click", async () => {
      EXPORT_QUEUE = (await post("/api/export-queue/remove",
        { paths: [EXPORT_QUEUE[idx].path] })).items || [];
      renderExportQueue();
    });
  });
}

async function loadExportQueue() {
  try { EXPORT_QUEUE = (await api("/api/export-queue")).items || []; } catch { EXPORT_QUEUE = []; }
  renderExportQueue();
}
window.loadExportQueue = loadExportQueue;
window.exportQueuePaths = () => EXPORT_QUEUE.map((i) => i.path);

// After queueing a clip, jump straight to the next one that still needs work:
// not already exported, not already queued. Keeps the pass through a folder
// moving without a trip back to the queue screen.
async function advanceToNextClip() {
  let q;
  try { q = await api("/api/queue"); } catch { return false; }
  const queued = new Set(EXPORT_QUEUE.map((i) => i.path));
  const flat = [];
  for (const g of q.groups || []) for (const c of g.clips) flat.push(c);
  const idx = flat.findIndex((c) => c.path === S.meta?.src);
  // Look forward from where we are, then wrap around to catch skipped ones.
  const order = idx >= 0
    ? [...flat.slice(idx + 1), ...flat.slice(0, idx)]
    : flat;
  const next = order.find((c) => !c.done && !queued.has(c.path));
  if (!next) return false;
  await openClip(next);
  return true;
}

/* ---- stage 2: naming the export ----
   The queued name IS the output filename, so it gets confirmed at queue time
   rather than discovered in the Stage 2 folder afterwards. Opens with the
   current name selected: type to replace it, Enter to keep it. */

// Mirrors sanitize_name() in export.py so the path preview tells the truth.
// The server sanitizes again on its own -- this is display, not enforcement.
function safeStem(name) {
  return (name || "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/[\x00-\x1f]/g, "_")
    .trim().split(/\s+/).join(" ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 80);
}

let renameResolve = null;

// Resolves to the chosen stem, or null if Aaron backed out.
function askExportName(defaultName) {
  // A second ask replaces the first rather than orphaning its promise, which
  // would leave the caller awaiting something that can never resolve.
  if (renameResolve) closeRename(null);
  const input = $("renameInput");
  input.value = defaultName || "";
  $("renameError").hidden = true;
  updateRenamePath();
  $("renameModal").hidden = false;
  input.focus();
  input.select();          // whole name highlighted, so typing replaces it
  return new Promise((res) => { renameResolve = res; });
}

function closeRename(value) {
  $("renameModal").hidden = true;
  const done = renameResolve;
  renameResolve = null;
  if (done) done(value);
}

function updateRenamePath() {
  const stem = safeStem($("renameInput").value);
  $("renamePath").textContent = stem
    ? `${S.config?.stage2_dir || ""}/${stem}.mp4`
    : "Needs a name.";
  $("renameOk").disabled = !stem;
}

function confirmRename() {
  const stem = safeStem($("renameInput").value);
  if (!stem) {
    $("renameError").textContent = "Give it a name.";
    $("renameError").hidden = false;
    return;
  }
  closeRename(stem);
}

$("renameInput").addEventListener("input", updateRenamePath);
$("renameInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); confirmRename(); }
});
$("renameOk").addEventListener("click", confirmRename);
$("renameCancel").addEventListener("click", () => closeRename(null));
$("renameModal").addEventListener("click", (e) => {
  if (e.target === $("renameModal")) closeRename(null);
});
// Escape closes it from anywhere in the dialog, not just the text field.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("renameModal").hidden) closeRename(null);
});

async function queueCurrentClip() {
  if (!S.meta?.src) return;
  // Re-adding a clip to fix its crop keeps the name it was queued under.
  const queued = EXPORT_QUEUE.find((i) => i.path === S.meta.src);
  const name = await askExportName(queued?.name || S.clip?.name || "");
  if (name === null) return;              // backed out: nothing queued
  const btn = $("addQueueBtn");
  btn.disabled = true;
  try {
    EXPORT_QUEUE = (await post("/api/export-queue/add", {
      path: S.meta.src,
      name,
      in_s: E.inS,
      out_s: E.outS,
      ...mixPayload(),
    })).items || [];
    renderExportQueue();
    const moved = await advanceToNextClip();
    if (!moved) {
      $("handoffNote").textContent =
        "Queued. That was the last clip in Stage 1 — this button now runs the queue.";
      setAddBtnMode(true);
      return;                             // setAddBtnMode owns the button state
    }
  } catch (e) {
    $("exportError").textContent = "Couldn't queue this clip: " + e.message;
    $("exportError").hidden = false;
  } finally {
    if (!addBtnRunsQueue) btn.disabled = false;
  }
}

$("addQueueBtn").addEventListener("click", () =>
  addBtnRunsQueue ? runExportQueue() : queueCurrentClip());

$("exportBtn").addEventListener("click", () =>
  runExportJob("/api/export/stage2", {
    clips: [{ path: S.meta.src, name: S.clip.name, in_s: E.inS, out_s: E.outS }],
    ...mixPayload(),
  }, "Export"));

async function runExportQueue() {
  if (!EXPORT_QUEUE.length) return;
  const sent = EXPORT_QUEUE.slice();
  const job = await runExportJob("/api/export/queue", {}, "Queue export");
  if (!job) return;                      // request itself failed; queue untouched
  // Drop only what actually rendered. Anything that failed stays queued so it
  // can be fixed and retried instead of vanishing.
  const failed = new Set((job.result?.failed || []).map((f) => f.name));
  const drop = sent.filter((i) => !failed.has(i.name)).map((i) => i.path);
  try {
    EXPORT_QUEUE = (await post("/api/export-queue/remove", { paths: drop })).items || [];
  } catch {}
  renderExportQueue();
}

$("exportQueueBtn").addEventListener("click", runExportQueue);

$("openFolderBtn").addEventListener("click", () => post("/api/open-export-folder", {}));

async function refreshExports() {
  try {
    const files = await api("/api/exports");
    $("recentExports").innerHTML = files.slice(0, 5)
      .map((f) => `<div title="${f.name}">${f.name} · ${fmtSize(f.size)}</div>`).join("");
  } catch {}
}
