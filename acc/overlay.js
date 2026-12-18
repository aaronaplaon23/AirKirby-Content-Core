/* Clip Editor -- overlays on the timeline editor.

   An overlay is a part of the clip's own picture laid over the frame
   somewhere else: the speedrun timer in a corner, a chat box, a facecam
   pulled out of the gameplay. It's Premiere's copy of the footage on a track
   above V1 with Crop and Motion on it, so it always shows the same moment as
   the footage under it and follows every cut.

   The video tracks sit right above the video (V2 and up; a higher one draws
   over a lower one), under the intro, the watermark and the text, as higher
   tracks cover lower ones in Premiere. There are two to start and + adds
   more (sequence.js). Clips are placed in sequence time like songs and
   texts, and move with the footage when a cut changes its length
   (sqRippleMusic). No two clips on one track overlap.

   An image is the other clip a video track takes: a picture dragged in from
   Explorer, Premiere's still image clip. It lands where it's dropped, for 5
   seconds (Premiere's Still Image Default Duration), on that track if it's
   free there, else the next one up that is, else a new track on top
   (FilmCraft's free_track, paste_media.rs); dropped above the video tracks
   it gets a new track. It has `img` (its file in live.py's images/, named by
   its content), its size iw x ih in pixels, and the same x, y, w placement
   as an overlay, its shape kept. It shows over a gap too (a picture needs no
   footage), and it isn't part of the library or of setups.

   An overlay clip has:
   - src: the region of the clip it shows, {x, y, w, h} as fractions of the
     source frame, drawn as a box on the Source panel while it's selected
     (any shape: a timer is long and thin);
   - x, y, w: where it goes, the centre and the width as fractions of the
     output frame, dragged on the Program monitor. Its height follows from the
     region's shape, so it's never stretched.

   The library keeps overlays worth reusing under a name (live.py, saved to
   overlays.json): FilmCraft's effect presets, a clip's effects saved under a
   name and applied to other clips (presets.rs). A library overlay keeps one
   placement per format, so "Speedrun timer" can sit top right on a
   horizontal edit and above the gameplay on a vertical one. Add overlay puts
   one on the timeline; Save to library keeps this clip's region and
   placement for this format.

   A setup keeps the overlays on screen together under one name ("MCSR run":
   the timer on Overlay 1, the seed on Overlay 2; live.py, overlay_setups.json)
   and puts them all back in one click, each on its own track for the whole
   video, in place of what was on those tracks. Like the library it keeps one
   placement per format, once saved from that format; until then an overlay
   from the library goes where the library has it for that format.

   Hooks from sequence.js: ovAdd, ovHit, ovDragMove, ovDrawTrack,
   ovInspectorHtml / ovBindInspector, ovRenderList, ovClean, ovLoadLib,
   ovSyncSrc, ovClearLayer, sqSplitOverlay; from editor.js: seqDrawOverlays. */

const OV_COLOR = "#2ed3b7";
const OV_IMG_COLOR = "#c4b5fd";
const OV_IMG_DUR = 5;           // Premiere's Still Image Default Duration
const OV_IMG_EXT = /\.(png|jpe?g|webp|bmp)$/i;
const OV_MIN_DUR = 0.1;
const OV_MIN_W = 0.03;          // smallest width on the output, of the frame's
const OV_MIN_SRC = 0.01;        // smallest region side, of the source's
const OV_SNAP_PX = 8;           // snap to the frame's edges and centre within this many screen pixels
const OV_NEW_SRC = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 };
const OV_NEW_PLACE = { x: 0.5, y: 0.5, w: 0.3 };

let OV_LIB = [];                // the library: [{id, name, src, place: {horizontal, vertical}}]
let OV_SETUPS = [];             // setups: [{id, name, items: [{lane, name, preset, src, place}]}]
let OV_NAMING = false;          // the menu's Save setup row is showing its name box

/* ================= model ================= */

function ovSrcBox(b) {
  b = b || {};
  const w = clamp(+b.w || OV_NEW_SRC.w, OV_MIN_SRC, 1), h = clamp(+b.h || OV_NEW_SRC.h, OV_MIN_SRC, 1);
  return { x: clamp(Number.isFinite(+b.x) ? +b.x : 0, 0, 1 - w), y: clamp(Number.isFinite(+b.y) ? +b.y : 0, 0, 1 - h), w, h };
}

function ovPlace(p) {
  p = p || {};
  return {
    x: clamp(Number.isFinite(+p.x) ? +p.x : OV_NEW_PLACE.x, 0, 1),
    y: clamp(Number.isFinite(+p.y) ? +p.y : OV_NEW_PLACE.y, 0, 1),
    w: clamp(+p.w || OV_NEW_PLACE.w, OV_MIN_W, 1),
  };
}

// An overlay clip from a saved edit, cleaned up.
function ovClean(o) {
  const img = typeof o.img === "string" && o.img ? { img: o.img, iw: Math.max(1, +o.iw || 1920), ih: Math.max(1, +o.ih || 1080) } : {};
  return {
    id: o.id || sqId(),
    lane: clamp(Math.round(+o.lane) || 0, 0, SQ_V_MAX - 1),
    start: Math.max(0, +o.start || 0),
    dur: Math.max(OV_MIN_DUR, +o.dur || 5),
    name: String(o.name ?? "").slice(0, 60),
    preset: o.preset || null,
    src: ovSrcBox(o.src),
    ...ovPlace(o),
    ...img,
  };
}

const ovFind = (id) => SQ.overlays.find((o) => o.id === id) || null;
// The overlays on screen at sequence time T, the lower track first.
const ovAt = (T) => SQ.overlays.filter((o) => T >= o.start - 1e-6 && T < o.start + o.dur - 1e-6)
  .sort((a, b) => a.lane - b.lane);
const ovLabel = (o) => o.name.trim() || (o.img ? "Image" : "Overlay");
const ovLib = (id) => OV_LIB.find((p) => p.id === id) || null;

// The region's shape in pixels (width / height), which the placement keeps.
function ovAspect(o) {
  if (o.img) return o.iw / o.ih;
  const si = S.meta?.source_info || { width: 1920, height: 1080 };
  return (o.src.w * si.width) / (o.src.h * si.height);
}

// Its box on the output, as fractions of the frame (x, y the top left).
function ovOutBox(o, W, H) {
  const w = o.w, h = (o.w * W) / ovAspect(o) / H;
  return { x: o.x - w / 2, y: o.y - h / 2, w, h };
}

/* ================= the library ================= */

async function ovLoadLib() {
  const [lib, setups] = await Promise.all([
    api("/api/overlays").then((r) => r.overlays || []).catch(() => []),
    api("/api/overlay-setups").then((r) => r.setups || []).catch(() => []),
  ]);
  OV_LIB = lib;
  OV_SETUPS = setups;
  ovRenderMenu();
}

// Keep this clip's region and placement in the library, under its name: the
// library overlay it came from, or a new one (`asNew`).
async function ovSaveToLib(o, asNew, id) {
  if (!o.name.trim()) {
    sqFlash("Name it first (the box beside Overlay), then save it.");
    $("ovInName")?.focus();
    return;
  }
  try {
    const res = await post("/api/overlays", {
      id: id ?? (asNew ? "" : o.preset || ""), name: o.name.trim(), format: S.format,
      src: o.src, place: { x: o.x, y: o.y, w: o.w },
    });
    OV_LIB = res.overlays || OV_LIB;
    if (o.preset !== res.id) sqEdit(() => { o.preset = res.id; });
    ovRenderMenu();
    sqInspector();
    sqFlash(`Saved "${o.name.trim()}" to the overlay library. Add overlay puts it on any clip.`);
  } catch (e) {
    sqFlash("Couldn't save it: " + e.message);
  }
}

async function ovDeleteFromLib(id) {
  const p = ovLib(id);
  if (!p || !confirm(`Take "${p.name}" out of the overlay library? Clips already using it keep it.`)) return;
  try { OV_LIB = (await post("/api/overlays/delete", { id })).overlays || []; }
  catch (e) { return sqFlash("Couldn't delete it: " + e.message); }
  ovRenderMenu();
  if (SQ.sel?.kind === "overlay") sqInspector();
}

/* Right-click an overlay > Save overlay preset (Aaron's ask, 2026-12-14):
   Premiere's Save Preset on an effect, a name asked for and the overlay kept
   in the library. Keeping its library name updates that one; a new name
   makes a new one, or replaces the library overlay already called that. */
async function ovSavePresetAsk(o) {
  if (!o || o.img) return;
  const lib = o.preset ? ovLib(o.preset) : null;
  const name = (window.prompt(lib ? `Save overlay preset (keep "${lib.name}" to update it)` : "Save overlay preset as",
    o.name.trim() || lib?.name || "") || "").trim().slice(0, 60);
  if (!name) return;
  const same = OV_LIB.find((p) => p.name.trim().toLowerCase() === name.toLowerCase()) || null;
  if (same && same.id !== lib?.id && !confirm(`There's already an overlay preset called "${same.name}". Replace it with this one?`)) return;
  if (name !== o.name) sqEdit(() => { o.name = name; });
  await ovSaveToLib(ovFind(o.id) || o, !same, same ? same.id : undefined);
}

// The right-click menu for an overlay (the Program monitor, the timeline).
function ovCtxItems(o) {
  return o.img ? [] : [{ label: "Save overlay preset\u2026", run: () => ovSavePresetAsk(ovFind(o.id)) }];
}

/* ================= setups ================= */

const ovSetupByName = (name) => OV_SETUPS.find((st) => st.name.trim().toLowerCase() === name.trim().toLowerCase()) || null;

// What a setup keeps: the overlays on screen at the playhead (one per track),
// or with none there, the first one on each track.
function ovSetupPick() {
  const on = ovAt(SQ.t).filter((o) => !o.img);
  if (on.length) return on;
  return [...Array(SQ.vTracks).keys()].map((lane) => SQ.overlays.filter((o) => o.lane === lane && !o.img)
    .sort((a, b) => a.start - b.start)[0]).filter(Boolean);
}

async function ovSaveSetup(name) {
  name = name.trim();
  const pick = ovSetupPick();
  if (!name) { sqFlash("Name the setup first."); return false; }
  if (!pick.length) { sqFlash("Add an overlay first: a setup keeps the overlays on screen."); return false; }
  const replacing = !!ovSetupByName(name);
  try {
    const res = await post("/api/overlay-setups", {
      name, format: S.format,
      items: pick.map((o) => ({ lane: o.lane, name: o.name, preset: o.preset, src: o.src, place: { x: o.x, y: o.y, w: o.w } })),
    });
    OV_SETUPS = res.setups || OV_SETUPS;
    sqFlash(`${replacing ? "Updated" : "Saved"} setup "${name}": ${pick.map(ovLabel).join(" + ")}. Add overlay puts it on any clip.`);
    return true;
  } catch (e) {
    sqFlash("Couldn't save the setup: " + e.message);
    return false;
  }
}

/* A setup on this clip: each of its overlays on its track for the whole
   video, in place of whatever was on that track (a track the setup doesn't
   use is left alone). One undo step. */
function ovApplySetup(st) {
  if (!SQ.on) return;
  ovHideMenu();
  const end = sqDur();
  if (end < OV_MIN_DUR) return;
  const lanes = new Set(st.items.map((it) => it.lane));
  const gone = SQ.overlays.filter((o) => lanes.has(o.lane)).length;
  const add = st.items.map((it) => {
    // Its own placement for this format if it was saved in it; else its
    // library overlay's (as that is now); else the other format's.
    const lib = it.preset ? ovLib(it.preset) : null;
    const place = it.place?.[S.format] || lib?.place?.[S.format] || it.place?.horizontal || it.place?.vertical;
    return ovClean({
      lane: it.lane, start: 0, dur: end, name: it.name,
      preset: it.preset && ovLib(it.preset) ? it.preset : null, src: it.src, ...(place || OV_NEW_PLACE),
    });
  });
  sqEdit(() => {
    SQ.vTracks = Math.max(SQ.vTracks, ...add.map((o) => o.lane + 1));
    SQ.overlays = SQ.overlays.filter((o) => !lanes.has(o.lane)).concat(add).sort((a, b) => a.start - b.start);
    if (SQ.sel?.kind === "overlay" && !ovFind(SQ.sel.id)) SQ.sel = null;
  });
  sqFlash(`Applied "${st.name}"` + (gone ? ` in place of ${gone} overlay${gone > 1 ? "s" : ""} (Ctrl+Z brings ${gone > 1 ? "them" : "it"} back).` : "."));
}

async function ovDeleteSetup(id) {
  const st = OV_SETUPS.find((x) => x.id === id);
  if (!st || !confirm(`Delete the setup "${st.name}"? Clips already using it keep their overlays.`)) return;
  try { OV_SETUPS = (await post("/api/overlay-setups/delete", { id })).setups || []; }
  catch (e) { return sqFlash("Couldn't delete it: " + e.message); }
  ovRenderMenu();
}

/* ================= editing presets ================= */

/* An editing preset (editor.js, presets.json) also keeps the overlays on the
   timeline (Aaron's ask, 2026-12-14). Each distinct overlay once: the pieces
   a cut split one into are the same overlay. Images stay out, like setups:
   a picture is placed for a moment of this clip. */
function ovPresetItems() {
  if (!SQ.on) return null;
  const seen = new Set(), out = [];
  for (const o of SQ.overlays.filter((x) => !x.img).sort((a, b) => a.lane - b.lane || a.start - b.start)) {
    const key = JSON.stringify([o.src, o.x, o.y, o.w, o.name]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ lane: o.lane, name: o.name, preset: o.preset, src: o.src, place: { [S.format]: { x: o.x, y: o.y, w: o.w } } });
  }
  return out;
}

/* Applying it: its overlays in place of this clip's (images stay), each
   for the whole video, matched to the clip's length. Each keeps its track
   when that's free of images, else takes the lowest free one. One undo step.
   Returns how many went on. */
function ovApplyPreset(items) {
  if (!SQ.on || !Array.isArray(items) || !items.length) return 0;
  const end = sqDur();
  if (end < OV_MIN_DUR) return 0;
  const busy = new Set(SQ.overlays.filter((o) => o.img).map((o) => o.lane));
  const free = (lane) => lane >= 0 && lane < SQ_V_MAX && !busy.has(lane);
  // Those whose own track is free claim it first, so one moved off an
  // image's track never pushes another off its own.
  const lanes = items.map((it) => (free(it.lane) && busy.add(it.lane) ? it.lane : -1));
  const add = [];
  for (const [i, it] of items.entries()) {
    let lane = lanes[i];
    for (let l = 0; lane < 0 && l < SQ_V_MAX; l++) if (free(l)) { lane = l; busy.add(l); }
    if (lane < 0) break;
    const lib = it.preset ? ovLib(it.preset) : null;
    const place = it.place?.[S.format] || lib?.place?.[S.format] || it.place?.horizontal || it.place?.vertical;
    add.push(ovClean({
      lane, start: 0, dur: end, name: it.name,
      preset: lib ? it.preset : null, src: it.src, ...(place || OV_NEW_PLACE),
    }));
  }
  sqEdit(() => {
    SQ.vTracks = Math.max(SQ.vTracks, ...add.map((o) => o.lane + 1));
    SQ.overlays = SQ.overlays.filter((o) => o.img).concat(add).sort((a, b) => a.start - b.start);
    if (SQ.sel?.kind === "overlay" && !ovFind(SQ.sel.id)) SQ.sel = null;
  });
  return add.length;
}

/* ================= adding one ================= */

// A new overlay at the playhead, on the first track free there, running to
// the end of the video or the next overlay on that track. From the library
// it brings its region and this format's placement; a new one starts as a
// box in the middle, to be drawn on the Source panel.
function ovAdd(preset) {
  if (!SQ.on) return;
  ovHideMenu();
  const T = SQ.t, end = sqDur();
  if (end - T < OV_MIN_DUR) return sqFlash("The playhead is at the end of the video.");
  let pick = null;
  for (let lane = 0; lane < SQ.vTracks; lane++) {
    if (SQ.overlays.some((o) => o.lane === lane && T >= o.start - 1e-6 && T < o.start + o.dur - 1e-6)) continue;
    const next = Math.min(end, ...SQ.overlays.filter((o) => o.lane === lane && o.start > T).map((o) => o.start));
    if (next - T >= OV_MIN_DUR) { pick = { lane, dur: next - T }; break; }
  }
  // Every track taken there: a new one on top, as FilmCraft's paste does.
  if (!pick && SQ.vTracks >= SQ_V_MAX) return sqFlash("Every video track is taken at the playhead. Move the playhead, or trim one.");
  if (!pick) pick = { lane: SQ.vTracks, dur: end - T };
  const place = preset ? (preset.place?.[S.format] || preset.place?.horizontal || preset.place?.vertical) : null;
  const o = ovClean({
    lane: pick.lane, start: T, dur: pick.dur, name: preset ? preset.name : "",
    preset: preset ? preset.id : null, src: preset ? preset.src : OV_NEW_SRC, ...(place || OV_NEW_PLACE),
  });
  sqEdit(() => {
    SQ.vTracks = Math.max(SQ.vTracks, o.lane + 1);
    SQ.overlays.push(o);
    SQ.overlays.sort((a, b) => a.start - b.start);
    SQ.sel = { kind: "overlay", id: o.id };
  });
  if (!preset) {
    sqFlash("Drag the box on the Source panel over what to show, then place it on the Program monitor.");
    $("ovInName")?.focus();
  }
}

/* The Add overlay menu: New overlay; the setups (apply one, or save what's
   on screen as one); then the library. Each saved thing has an x to delete it. */
function ovRenderMenu() {
  const menu = $("ovMenu");
  if (!menu) return;
  menu.innerHTML = "";
  const item = (label, title, fn) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ov-menu-item";
    b.textContent = label;
    b.title = title;
    b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
    return b;
  };
  const head = (text) => {
    const h = document.createElement("div");
    h.className = "ov-menu-head";
    h.textContent = text;
    menu.append(h);
  };
  const row = (label, title, fn, delTitle, del) => {
    const r = document.createElement("div");
    r.className = "ov-menu-row";
    const x = document.createElement("button");
    x.type = "button";
    x.className = "ov-menu-del";
    x.textContent = "×";
    x.title = delTitle;
    x.addEventListener("click", (e) => { e.stopPropagation(); del(); });
    r.append(item(label, title, fn), x);
    menu.append(r);
  };
  const note = (text) => {
    const p = document.createElement("div");
    p.className = "ov-menu-empty dim";
    p.textContent = text;
    menu.append(p);
  };

  menu.append(item("+ New overlay", "Pick any part of the clip to show over the frame", () => ovAdd(null)));

  head("Setups");
  for (const st of OV_SETUPS) {
    const what = st.items.map((it) => it.name || "Overlay").join(" + ");
    row(st.name, `Put ${what} on this clip, for the whole video`, () => ovApplySetup(st),
      `Delete the setup "${st.name}"`, () => ovDeleteSetup(st.id));
  }
  if (OV_NAMING) {
    const form = document.createElement("form");
    form.className = "ov-menu-form";
    const pick = ovSetupPick();
    form.innerHTML = `<input type="text" id="ovSetupName" maxlength="60" spellcheck="false" placeholder="Name it (MCSR run)">
      <button type="submit" class="btn small" id="ovSetupSave">Save</button>
      <div class="ov-menu-empty dim" id="ovSetupWhat"></div>`;
    menu.append(form);
    const inp = form.querySelector("input"), btn = form.querySelector("button"), what = form.querySelector("#ovSetupWhat");
    const refresh = () => {
      const same = inp.value.trim() && ovSetupByName(inp.value);
      btn.textContent = same ? "Replace" : "Save";
      what.textContent = pick.length
        ? `Keeps ${pick.map(ovLabel).join(" + ")}` + (same ? `, in place of what "${same.name}" had.` : ".")
        : "No overlays on this clip yet.";
    };
    inp.addEventListener("input", refresh);
    inp.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); OV_NAMING = false; ovRenderMenu(); } });
    form.addEventListener("pointerdown", (e) => e.stopPropagation());
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (await ovSaveSetup(inp.value)) { OV_NAMING = false; ovRenderMenu(); }
    });
    refresh();
    requestAnimationFrame(() => inp.focus());
  } else if (SQ.overlays.some((o) => !o.img)) {
    menu.append(item("+ Save what's on screen as a setup", "Keep the overlays at the playhead together, to put them all on another clip in one click",
      () => { OV_NAMING = true; ovRenderMenu(); }));
  } else if (!OV_SETUPS.length) {
    note("Set up your overlays, then save them here as a setup to reuse in one click.");
  }

  head("Library");
  if (!OV_LIB.length) note("Saved overlays show up here (Save to library on a selected overlay).");
  for (const p of OV_LIB) {
    row(p.name, `Add "${p.name}" at the playhead`, () => ovAdd(p),
      `Take "${p.name}" out of the library`, () => ovDeleteFromLib(p.id));
  }
}

function ovHideMenu() {
  const m = $("ovMenu");
  if (m) m.hidden = true;
  $("sqAddOverlay")?.setAttribute("aria-expanded", "false");
  OV_NAMING = false;
}

$("sqAddOverlay").addEventListener("click", (e) => {
  e.stopPropagation();
  e.currentTarget.blur();
  const m = $("ovMenu");
  if (!m.hidden) return ovHideMenu();
  ovRenderMenu();
  m.hidden = false;
  e.currentTarget.setAttribute("aria-expanded", "true");
});
document.addEventListener("pointerdown", (e) => {
  const m = $("ovMenu");
  if (m && !m.hidden && !m.contains(e.target) && e.target !== $("sqAddOverlay")) ovHideMenu();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") ovHideMenu(); });

/* ================= the Program monitor ================= */

let OV_SIG = "";
let OV_DRAG = false;

// drawPreview, every frame: the overlays under the playhead, cut from the
// frame playing (v) and drawn where they go. Nothing in a gap: no picture.
function seqDrawOverlays(ctx, cv, v) {
  if (!SQ.on || E.mode !== "live") return;
  const vw = v?.videoWidth, vh = v?.videoHeight;
  for (const o of ovAt(SQ.t)) {
    const b = ovOutBox(o, cv.width, cv.height);
    if (o.img) {
      const im = ovImage(o.img);
      if (im.complete && im.naturalWidth) ctx.drawImage(im, b.x * cv.width, b.y * cv.height, b.w * cv.width, b.h * cv.height);
    } else if (v) {
      ctx.drawImage(v, o.src.x * vw, o.src.y * vh, o.src.w * vw, o.src.h * vh,
        b.x * cv.width, b.y * cv.height, b.w * cv.width, b.h * cv.height);
    }
  }
  ovSyncLayer(!!v);
}

// The pictures, loaded once each; the Program monitor redraws when one comes in.
const OV_IMGS = new Map();
function ovImage(name) {
  let im = OV_IMGS.get(name);
  if (!im) {
    im = new Image();
    im.onload = () => { if (SQ.on && !SQ.playing) drawPreview(); };
    im.src = `/api/images/${encodeURIComponent(name)}`;
    OV_IMGS.set(name, im);
  }
  return im;
}

/* A grab box over each overlay on screen, to select, move and resize it.
   Rebuilt only when something about them changes, never mid-drag. */
function ovSyncLayer(picture) {
  if (OV_DRAG) return;
  const layer = $("ovLayer");
  // In a gap only the images show, so only they can be grabbed.
  const vis = SQ.on && E.mode === "live" ? ovAt(SQ.t).filter((o) => picture || o.img) : [];
  const selId = SQ.sel?.kind === "overlay" ? SQ.sel.id : "";
  const W = outW(), H = outHpx();
  const sig = vis.map((o) => `${o.id}:${o.x}:${o.y}:${o.w}:${o.src.w}:${o.src.h}:${o.name}`).join("|") + `|${selId}|${W}x${H}`;
  if (sig === OV_SIG) return;
  OV_SIG = sig;
  layer.innerHTML = "";
  for (const o of vis) {
    const el = document.createElement("div");
    const sel = o.id === selId;
    el.className = "ov-box" + (sel ? " sel" : "");
    el.title = "Drag to move · corners resize";
    el.innerHTML = `<div class="tag">${escapeHtml(ovLabel(o))}</div>` +
      (sel ? ["nw", "ne", "sw", "se"].map((c) => `<div class="grip ${c}" data-grip="${c}"></div>`).join("") : "");
    ovPlaceEl(el, ovOutBox(o, W, H));
    ovBindOut(el, o.id);
    layer.append(el);
  }
}

function ovPlaceEl(el, b) {
  el.style.left = b.x * 100 + "%";
  el.style.top = b.y * 100 + "%";
  el.style.width = b.w * 100 + "%";
  el.style.height = b.h * 100 + "%";
}

function ovClearLayer() {
  OV_SIG = "";
  OV_DRAG = false;
  for (const id of ["ovLayer", "ovSrcLayer"]) {
    const l = $(id);
    if (l) { l.innerHTML = ""; l.classList.remove("snapx", "snapy"); }
  }
  $("sourceStage")?.classList.remove("ov-on");
}

function ovSelect(id) {
  if (SQ.sel?.kind === "overlay" && SQ.sel.id === id) return;
  SQ.sel = { kind: "overlay", id };
  sqInspector();
  sqDraw();
}

// Snap a box's side or centre (along one axis, as fractions of the frame) to
// the frame's edges and centre, the nearest within `tol`.
function ovSnap(lo, w, tol) {
  let best = null;
  for (const [edge, at] of [[0, lo], [0.5, lo + w / 2], [1, lo + w]]) {
    const d = Math.abs(at - edge);
    if (d < tol && (!best || d < best.d)) best = { d, lo: lo + edge - at, line: edge };
  }
  return best || { lo, line: null };
}

// Move (the box) or resize (a corner, anchored at the opposite one; the
// shape stays the region's).
function ovBindOut(el, id) {
  el.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    ovSelect(id);
    const o = ovFind(id);
    if (!o) return;
    const grip = ev.target.dataset.grip;
    const layer = $("ovLayer");
    const stage = layer.getBoundingClientRect();
    const W = outW(), H = outHpx();
    const before = sqSnapshot();
    const b0 = ovOutBox(o, W, H);
    const px = ev.clientX, py = ev.clientY;
    const hPerW = b0.h / b0.w;          // in frame fractions
    const tolX = OV_SNAP_PX / stage.width, tolY = OV_SNAP_PX / stage.height;
    OV_DRAG = true;
    el.setPointerCapture(ev.pointerId);
    const onMove = (mv) => {
      const dx = (mv.clientX - px) / stage.width, dy = (mv.clientY - py) / stage.height;
      let b;
      if (!grip) {
        const sx = ovSnap(b0.x + dx, b0.w, tolX), sy = ovSnap(b0.y + dy, b0.h, tolY);
        b = { x: sx.lo, y: sy.lo, w: b0.w, h: b0.h };
        layer.classList.toggle("snapx", sx.line === 0.5);
        layer.classList.toggle("snapy", sy.line === 0.5);
      } else {
        const ax = grip.includes("w") ? b0.x + b0.w : b0.x;
        const ay = grip.includes("n") ? b0.y + b0.h : b0.y;
        const pxf = b0.x + (grip.includes("w") ? 0 : b0.w) + dx;
        let w = clamp(Math.abs(pxf - ax), OV_MIN_W, 1);
        const edgeX = grip.includes("w") ? ax - w : ax + w;           // snap the moving side to the frame's edges
        if (Math.abs(edgeX) < tolX) w = ax;
        else if (Math.abs(edgeX - 1) < tolX) w = 1 - ax;
        w = clamp(w, OV_MIN_W, 1);
        const h = w * hPerW;
        b = { x: grip.includes("w") ? ax - w : ax, y: grip.includes("n") ? ay - h : ay, w, h };
      }
      o.w = b.w;
      o.x = clamp(b.x + b.w / 2, 0, 1);
      o.y = clamp(b.y + b.h / 2, 0, 1);
      ovPlaceEl(el, ovOutBox(o, W, H));
      ovRefreshNumbers(o);
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("lostpointercapture", onUp);
      layer.classList.remove("snapx", "snapy");
      OV_DRAG = false;
      OV_SIG = "";
      sqCommit(before);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("lostpointercapture", onUp);
  });
}

// Right-click on the Program monitor: the topmost overlay under the click
// gets its menu (selected first, as on the timeline). Hit-tested on the
// stage, so it works on the canvas as well as on the grab box.
$("previewStage").addEventListener("contextmenu", (ev) => {
  if (!SQ.on || E.mode !== "live" || OV_DRAG) return;
  const r = $("previewStage").getBoundingClientRect();
  const fx = (ev.clientX - r.left) / r.width, fy = (ev.clientY - r.top) / r.height;
  const W = outW(), H = outHpx();
  const o = ovAt(SQ.t).reverse().find((x) => {
    const b = ovOutBox(x, W, H);
    return fx >= b.x && fx <= b.x + b.w && fy >= b.y && fy <= b.y + b.h;
  });
  if (!o) return;
  ev.preventDefault();
  ev.stopPropagation();
  ovSelect(o.id);
  const items = ovCtxItems(o);
  sqCtxOpen(ev, [...items, ...(items.length ? ["-"] : []),
    { label: "Delete", key: "Delete", run: () => sqDeleteSelected() }]);
});

/* ================= the Source panel ================= */

/* While an overlay is selected, its region is the box on the Source panel
   (the look's crop boxes step aside). Any shape: corners resize freely,
   the box moves. Called whenever the selection or the edit changes. */
function ovSyncSrc() {
  const layer = $("ovSrcLayer"), stage = $("sourceStage");
  if (!layer) return;
  let o = SQ.on && SQ.sel?.kind === "overlay" ? ovFind(SQ.sel.id) : null;
  if (o?.img) o = null;                 // a picture has no region of the clip
  stage.classList.toggle("ov-on", !!o);
  if (!o) { layer.innerHTML = ""; delete layer.dataset.id; return; }
  let el = layer.firstElementChild;
  if (!el || layer.dataset.id !== o.id) {
    layer.innerHTML = "";
    layer.dataset.id = o.id;
    el = document.createElement("div");
    el.className = "crop-box ov-src";
    el.innerHTML = `<div class="tag"></div>` +
      ["nw", "ne", "sw", "se"].map((c) => `<div class="grip ${c}" data-grip="${c}"></div>`).join("");
    layer.append(el);
    ovBindSrc(el);
  }
  el.querySelector(".tag").textContent = ovLabel(o).toUpperCase();
  positionBox(el, o.src);
}

function ovBindSrc(el) {
  el.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const o = SQ.sel?.kind === "overlay" ? ovFind(SQ.sel.id) : null;
    if (!o || o.img) return;
    const grip = ev.target.dataset.grip;
    const stage = $("srcZoom").getBoundingClientRect();     // as zoomed (Alt+scroll)
    const s0 = { ...o.src };
    const x0 = ev.clientX, y0 = ev.clientY;
    const before = sqSnapshot();
    const w0 = o.w;
    el.setPointerCapture(ev.pointerId);
    const onMove = (mv) => {
      const dx = (mv.clientX - x0) / stage.width, dy = (mv.clientY - y0) / stage.height;
      const s = o.src;
      if (!grip) {
        s.x = clamp(s0.x + dx, 0, 1 - s0.w);
        s.y = clamp(s0.y + dy, 0, 1 - s0.h);
      } else {
        const L = grip.includes("w") ? clamp(s0.x + dx, 0, s0.x + s0.w - OV_MIN_SRC) : s0.x;
        const R = grip.includes("e") ? clamp(s0.x + s0.w + dx, s0.x + OV_MIN_SRC, 1) : s0.x + s0.w;
        const T = grip.includes("n") ? clamp(s0.y + dy, 0, s0.y + s0.h - OV_MIN_SRC) : s0.y;
        const B = grip.includes("s") ? clamp(s0.y + s0.h + dy, s0.y + OV_MIN_SRC, 1) : s0.y + s0.h;
        Object.assign(s, { x: L, y: T, w: R - L, h: B - T });
        // Premiere's Crop never changes Motion's scale: a bigger region shows
        // more at the same size, so the placement grows with it (about its
        // centre) rather than squeezing the picture.
        o.w = clamp(w0 * s.w / s0.w, OV_MIN_W, 1);
      }
      positionBox(el, s);
      ovRefreshNumbers(o);
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("lostpointercapture", onUp);
      OV_SIG = "";
      sqCommit(before);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("lostpointercapture", onUp);
  });
}

/* ================= the timeline ================= */

function ovDrawTrack(ctx, W) {
  for (const o of SQ.overlays) {
    const L = sqLane(`o${o.lane}`);
    if (!L) continue;
    const x0 = sqX(o.start), x1 = sqX(o.start + o.dur);
    if (x1 < -2 || x0 > W + 2) continue;
    sqBox(ctx, x0, x1, L, o.img ? OV_IMG_COLOR : OV_COLOR, sqIsSel("overlay", o.id), ovLabel(o));
  }
}

function ovHit(L, x) {
  for (const o of SQ.overlays) {
    if (o.lane !== L.lane) continue;
    const x0 = sqX(o.start), x1 = sqX(o.start + o.dur);
    if (x < x0 - SQ_EDGE || x > x1 + SQ_EDGE) continue;
    if (Math.abs(x - x0) <= SQ_EDGE) return { kind: "overlay", item: o, part: "left", lane: L };
    if (Math.abs(x - x1) <= SQ_EDGE) return { kind: "overlay", item: o, part: "right", lane: L };
    if (x >= x0 && x <= x1) return { kind: "overlay", item: o, part: "body", lane: L };
  }
  return null;
}

// The free stretch of an overlay track nearest `start` that fits `dur`.
function ovFitStart(lane, start, dur, ignore) {
  const others = SQ.overlays.filter((o) => o.lane === lane && o !== ignore).sort((a, b) => a.start - b.start);
  const gaps = [];
  let from = 0;
  for (const o of others) {
    if (o.start - from >= dur - 1e-6) gaps.push([from, o.start - dur]);
    from = Math.max(from, o.start + o.dur);
  }
  gaps.push([from, Infinity]);
  let best = start, bestD = Infinity;
  for (const [a, b] of gaps) {
    const s = clamp(start, a, b), d = Math.abs(s - start);
    if (d < bestD) { best = s; bestD = d; }
  }
  return best;
}

const ovOverlaps = (lane, start, dur, ignore) => SQ.overlays.some((o) =>
  o.lane === lane && o !== ignore && start < o.start + o.dur - 1e-6 && o.start < start + dur - 1e-6);

// A drag on an overlay clip, from the timeline as it was on the press: the
// body moves it (onto the other overlay track too, if it's free there), the
// ends trim it, stopping at its neighbours.
function ovDragMove(h, orig, dt, mv, y) {
  const o = orig.overlays.find((q) => q.id === h.item.id);
  const c = ovFind(o?.id);
  if (!c) return;
  const others = SQ.overlays.filter((q) => q !== c && q.lane === c.lane);
  if (h.part === "body") {
    const target = sqLaneAt(y);
    let lane = target?.kind === "overlay" ? target.lane : c.lane;
    let s = Math.max(0, o.start + dt);
    s = Math.max(0, s + sqSnapShift([s, s + o.dur], c));
    if (lane !== c.lane && ovOverlaps(lane, s, o.dur, c)) lane = c.lane;
    c.lane = lane;
    c.start = ovFitStart(lane, s, o.dur, c);
    sqTip(mv, fmtTime(c.start, true));
  } else if (h.part === "left") {
    const prevEnd = Math.max(0, ...others.filter((q) => q.start + q.dur <= o.start + 1e-6).map((q) => q.start + q.dur));
    const lo = prevEnd - o.start, hi = o.dur - OV_MIN_DUR;
    let d = clamp(dt, lo, hi);
    d = clamp(d + sqSnapShift([o.start + d], c), lo, hi);
    c.start = o.start + d;
    c.dur = o.dur - d;
    sqTip(mv, `starts ${fmtTime(c.start, true)} · ${fmtTime(c.dur, true)} long`);
  } else if (h.part === "right") {
    const nextStart = Math.min(Infinity, ...others.filter((q) => q.start >= o.start + o.dur - 1e-6).map((q) => q.start));
    const hi = nextStart - o.start;
    let dur = clamp(o.dur + dt, OV_MIN_DUR, hi);
    dur = clamp(dur + sqSnapShift([o.start + dur], c), OV_MIN_DUR, hi);
    c.dur = dur;
    sqTip(mv, `${fmtTime(c.dur, true)} long`);
  }
}

/* The footage before `at` changed length by `delta`. An overlay shows the
   footage, so it follows it like a sync-locked track (FilmCraft's Extract:
   the range comes out of every sync-locked track and the gap closes):
   removing [at, at - delta) takes that time out of any overlay over it, and
   an overlay left with nothing goes. Footage added at `at` (a ripple trim
   that lengthens a piece) pushes later overlays on and lengthens the one over
   the piece it was added to: the one running up to `at` when the tail grew,
   the one starting at `at` when the head did (`head`). */
function ovRipple(at, delta, head) {
  if (!delta) return;
  if (delta < 0) {
    const end = at - delta;
    const f = (t) => (t <= at ? t : t < end ? at : t + delta);
    for (const o of SQ.overlays) {
      const a = f(o.start), b = f(o.start + o.dur);
      o.start = a;
      o.dur = b - a;
    }
    SQ.overlays = SQ.overlays.filter((o) => o.dur >= OV_MIN_DUR - 1e-6);
  } else {
    for (const o of SQ.overlays) {
      const s = o.start, e = o.start + o.dur;
      const over = head ? s <= at + 1e-6 && e > at + 1e-6 : s < at - 1e-6 && e >= at - 1e-6;
      if (over) o.dur += delta;
      else if (s >= at - 1e-6) o.start += delta;
    }
  }
}

function sqSplitOverlay(o, T) {
  const x = T - o.start;
  if (x < OV_MIN_DUR || o.dur - x < OV_MIN_DUR) return false;
  // Both halves keep the region and the placement, like the razor on any clip.
  SQ.overlays.splice(SQ.overlays.indexOf(o) + 1, 0, { ...sqClone(o), id: sqId(), start: T, dur: o.dur - x });
  o.dur = x;
  return true;
}

/* ================= the inspector ================= */

// While a box is being dragged: just the numbers, never a rebuild.
function ovRefreshNumbers(o) {
  const s = $("ovInSize");
  if (s && s.dataset.id === o.id) {
    s.value = Math.round(o.w * 1000);
    $("ovInSizeLbl").textContent = `${Math.round(o.w * outW())} px wide`;
  }
}

function ovInspectorHtml(o) {
  if (o.img) {
    return `<span class="sq-in-name" style="--c:${OV_IMG_COLOR}">V${o.lane + 2} · Image</span>
    <input type="text" id="ovInName" class="ov-in-name" maxlength="60" spellcheck="false" placeholder="Name it"
      value="${escapeHtml(o.name)}" data-id="${o.id}">
    <label class="sq-in-vol">Size <input type="range" id="ovInSize" min="${OV_MIN_W * 1000}" max="1000" step="1"
      value="${Math.round(o.w * 1000)}" data-id="${o.id}"><span id="ovInSizeLbl">${Math.round(o.w * outW())} px wide</span></label>
    <button class="btn ghost small" id="ovInCenter" title="Back to the middle of the frame">Center</button>
    <button class="btn ghost small" id="ovInFill" title="As wide as the frame">Fill width</button>
    <span class="dim">${fmtTime(o.start, true)} to ${fmtTime(o.start + o.dur, true)} · ${o.iw}x${o.ih} · drag it on the Program monitor, corners resize</span>
    <button class="btn ghost small" id="sqInDel">Delete</button>`;
  }
  const lib = o.preset ? ovLib(o.preset) : null;
  const save = lib
    ? `<button class="btn ghost small" id="ovInSave" title="Keep this region and placement (${S.format}) in the library">Update "${escapeHtml(lib.name)}" in library</button>
       <button class="btn ghost small" id="ovInSaveNew" title="Keep it as another overlay in the library">Save as new</button>`
    : `<button class="btn ghost small" id="ovInSave" title="Keep this region and placement in the library, to add on any clip">Save to library</button>`;
  return `<span class="sq-in-name" style="--c:${OV_COLOR}">V${o.lane + 2} · Overlay</span>
    <input type="text" id="ovInName" class="ov-in-name" maxlength="60" spellcheck="false" placeholder="Name it (Speedrun timer)"
      value="${escapeHtml(o.name)}" data-id="${o.id}">
    <label class="sq-in-vol">Size <input type="range" id="ovInSize" min="${OV_MIN_W * 1000}" max="1000" step="1"
      value="${Math.round(o.w * 1000)}" data-id="${o.id}"><span id="ovInSizeLbl">${Math.round(o.w * outW())} px wide</span></label>
    <button class="btn ghost small" id="ovInCenter" title="Back to the middle of the frame">Center</button>
    ${lib ? `<button class="btn ghost small" id="ovInReset" title="Back to the library's region and placement">Reset</button>` : ""}
    ${save}
    <span class="dim">${fmtTime(o.start, true)} to ${fmtTime(o.start + o.dur, true)} · draw what it shows on the Source panel, place it on the Program monitor</span>
    <button class="btn ghost small" id="sqInDel">Delete</button>`;
}

// Like the text inspector, every handler looks its overlay up by id: undo
// swaps in new objects under the inspector.
function ovBindInspector(o) {
  const id = o.id, cur = () => ovFind(id);
  const name = $("ovInName");
  let nameBefore = null;
  name.addEventListener("input", () => {
    const x = cur();
    if (!x) return;
    if (!nameBefore) nameBefore = sqSnapshot();
    x.name = name.value;
    sqDraw();
    ovSyncSrc();
    sqSave();
  });
  name.addEventListener("blur", () => { const b = nameBefore; nameBefore = null; if (b) sqCommit(b); });
  name.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === "Escape") name.blur(); });

  const size = $("ovInSize");
  let sizeBefore = null;
  size.addEventListener("input", () => {
    const x = cur();
    if (!x) return;
    if (!sizeBefore) sizeBefore = sqSnapshot();
    x.w = clamp(Number(size.value) / 1000, OV_MIN_W, 1);
    $("ovInSizeLbl").textContent = `${Math.round(x.w * outW())} px wide`;
  });
  size.addEventListener("change", () => { size.blur(); const b = sizeBefore; sizeBefore = null; if (b) sqCommit(b); });

  $("ovInCenter").addEventListener("click", (e) => {
    e.currentTarget.blur();
    const x = cur();
    if (x) sqEdit(() => { x.x = 0.5; x.y = 0.5; });
  });
  $("ovInReset")?.addEventListener("click", (e) => {
    e.currentTarget.blur();
    const x = cur(), p = x && ovLib(x.preset);
    if (!p) return;
    const place = ovPlace(p.place?.[S.format] || p.place?.horizontal);
    sqEdit(() => { x.src = ovSrcBox(p.src); Object.assign(x, place); x.name = p.name; });
  });
  $("ovInFill")?.addEventListener("click", (e) => {
    e.currentTarget.blur();
    const x = cur();
    if (x) sqEdit(() => { x.w = 1; x.x = 0.5; });
  });
  $("ovInSave")?.addEventListener("click", (e) => { e.currentTarget.blur(); const x = cur(); if (x) ovSaveToLib(x, false); });
  $("ovInSaveNew")?.addEventListener("click", (e) => { e.currentTarget.blur(); const x = cur(); if (x) ovSaveToLib(x, true); });
}

/* ================= export ================= */

// What live.py needs per overlay: when, which track, the region and the place.
function ovRenderList() {
  const end = sqDur();
  return SQ.overlays.filter((o) => o.start < end - 1e-6).map((o) => ({
    lane: o.lane, start: o.start, dur: Math.min(o.dur, end - o.start), x: o.x, y: o.y, w: o.w,
    ...(o.img ? { img: o.img, iw: o.iw, ih: o.ih } : { src: o.src }),
  }));
}

/* ================= images dropped in from Explorer ================= */

const ovHasFiles = (ev) => [...(ev.dataTransfer?.types || [])].includes("Files");

// The first video track from `from` up with nothing in [start, start + dur),
// or the next new one (SQ.vTracks) when they're all taken there.
function ovFreeLane(from, start, dur, ignore) {
  for (let lane = from; lane < SQ.vTracks; lane++) if (!ovOverlaps(lane, start, dur, ignore)) return lane;
  return SQ.vTracks;
}

// Where a drop at the pointer puts its first image: the time under it
// (snapped) and the track. Above the video tracks (the intro, the text) is a
// new track; on a video track, that one or the next free one up; anywhere
// else, the first free one from V2.
function ovDropSpot(ev) {
  const { x, y } = sqPos(ev);
  const L = sqLaneAt(y);
  const end = sqDur();
  let start = clamp(sqT(x), 0, Math.max(0, end - OV_MIN_DUR));
  start = clamp(start + sqSnapShift([start], null), 0, Math.max(0, end - OV_MIN_DUR));
  const dur = Math.max(OV_MIN_DUR, Math.min(OV_IMG_DUR, end - start));
  const above = L && (L.kind === "text" || L.kind === "intro");
  const lane = above ? SQ.vTracks : ovFreeLane(L?.kind === "overlay" ? L.lane : 0, start, dur);
  return { start, dur, lane };
}

function ovFileDragOver(ev) {
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "copy";
  const d = ovDropSpot(ev);
  SQ.ghost = { img: true, ...d };
  sqDraw();
}

// The dashed box where the drop lands; a new track shows as a line over the top one.
function ovDrawGhost(ctx) {
  const g = SQ.ghost;
  const top = sqLane(`o${SQ.vTracks - 1}`);
  const L = g.lane < SQ.vTracks ? sqLane(`o${g.lane}`) : top && { ...top, y: top.y - 6, h: 10 };
  if (!L) return;
  ctx.save();
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = OV_IMG_COLOR;
  ctx.lineWidth = 2;
  const x0 = sqX(g.start), x1 = sqX(g.start + g.dur);
  ctx.strokeRect(x0 + 1, L.y + 1, Math.max(2, x1 - x0 - 2), L.h - 2);
  if (g.lane >= SQ.vTracks) {
    ctx.setLineDash([]);
    ctx.fillStyle = OV_IMG_COLOR;
    ctx.font = '600 10.5px "Segoe UI", system-ui, sans-serif';
    ctx.textBaseline = "bottom";
    ctx.fillText(`new track V${SQ.vTracks + 2}`, x1 + 6, L.y + L.h);
  }
  ctx.restore();
}

/* A JPEG from a phone is often stored sideways with an EXIF note to turn it;
   the browser honours that and ffmpeg doesn't, so a JPEG is redrawn the way
   it shows here before it goes up (orientation baked in). */
async function ovImageBytes(file) {
  if (!/\.jpe?g$/i.test(file.name) && file.type !== "image/jpeg") return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const cv = document.createElement("canvas");
    cv.width = bmp.width;
    cv.height = bmp.height;
    cv.getContext("2d").drawImage(bmp, 0, 0);
    bmp.close();
    return await new Promise((res) => cv.toBlob((b) => res(b || file), "image/jpeg", 0.95));
  } catch {
    return file;
  }
}

async function ovUploadImage(file) {
  const res = await fetch("/api/images", { method: "POST", body: await ovImageBytes(file) });
  const j = await res.json().catch(() => ({}));
  // A server started before images existed has no such route at all.
  if (res.status === 404 || res.status === 405) throw new Error("this needs a restart of Content Core (close it and open it again)");
  if (!res.ok) throw new Error(j.detail || `HTTP ${res.status}`);
  return j;
}

/* The drop: every picture goes up, then they're all placed in one undo step,
   one after another from the drop point (FilmCraft's paste: each starts where
   the last ended), each on the first free track from the one dropped on. */
async function ovFileDrop(ev) {
  ev.preventDefault();
  const spot = ovDropSpot(ev);
  SQ.ghost = SQ.snapLine = null;
  sqDraw();
  const files = [...ev.dataTransfer.files];
  const imgs = files.filter((f) => OV_IMG_EXT.test(f.name));
  if (!imgs.length) {
    return sqFlash(files.some((f) => /\.gif$/i.test(f.name))
      ? "GIFs can't go on a video track yet: PNG, JPG, WebP or BMP."
      : "Only images go on the video tracks: PNG, JPG, WebP or BMP.");
  }
  sqFlash(`Adding ${imgs.length > 1 ? `${imgs.length} images` : "the image"}…`);
  const up = [];
  for (const f of imgs) {
    try { up.push({ f, ...(await ovUploadImage(f)) }); }
    catch (e) { sqFlash(`Couldn't add ${f.name}: ${e.message}`); }
  }
  if (!up.length || !SQ.on) return;
  const end = sqDur();
  let at = spot.start, last = null, skipped = 0;
  const above = spot.lane >= SQ.vTracks;
  sqEdit(() => {
    for (const u of up) {
      if (end - at < OV_MIN_DUR) { skipped++; continue; }
      const dur = Math.min(OV_IMG_DUR, end - at);
      let lane = above && !last ? SQ.vTracks : ovFreeLane(Math.min(spot.lane, SQ.vTracks), at, dur);
      if (lane >= SQ_V_MAX) { skipped++; continue; }
      SQ.vTracks = Math.max(SQ.vTracks, lane + 1);
      // As big as it fits on the frame, up to the whole width; centred.
      const fitW = Math.min(1, (u.iw / u.ih) * outHpx() / outW());
      const o = ovClean({ lane, start: at, dur, name: u.f.name.replace(/\.[^.]+$/, ""), img: u.img, iw: u.iw, ih: u.ih,
        x: 0.5, y: 0.5, w: fitW });
      SQ.overlays.push(o);
      last = o;
      at += dur;
    }
    SQ.overlays.sort((a, b) => a.start - b.start);
    if (last) SQ.sel = { kind: "overlay", id: last.id };
  });
  if (last) sqFlash(`Added ${up.length - skipped} image${up.length - skipped === 1 ? "" : "s"}. Drag on the Program monitor to place, corners resize.`
    + (skipped ? ` ${skipped} didn't fit before the end of the video.` : ""));
  else if (skipped) sqFlash("No room: that's past the end of the video.");
}

// A file dropped anywhere else on the page while editing would open it in
// the tab and leave the editor.
for (const t of ["dragover", "drop"]) {
  document.addEventListener(t, (ev) => { if (SQ.on && ovHasFiles(ev)) ev.preventDefault(); });
}
