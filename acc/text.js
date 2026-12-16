/* Clip Editor -- text on the timeline editor (TikTok-style captions).

   A text clip sits on its own video track above everything else (V3 on a
   horizontal edit, V2 on a vertical one: Premiere's graphic clip on a track
   over the footage). It's placed in sequence time like a song, and a cut or
   trim in the footage moves it the same way (sqRippleMusic). One text at a
   time on the track, like the music lanes: clips never overlap.

   The font is TikTok's in-app "Classic" font, TikTok Sans (open source, SIL
   OFL, in static/fonts/), in one of three styles:
   - plain:   white text
   - outline: white text with a black outline (Premiere/FilmCraft: Stroke)
   - box:     black text on a white rounded box, one box per line, the way
              TikTok draws its background style (Premiere: Background with
              a corner radius)

   One renderer for both ends: txPaint draws a text at the output's own pixel
   size. The Program monitor draws it scaled down onto the preview, and Export
   draws each text into a PNG at full size that live.py lays over the video
   for the text's time. So the line breaks, size and outline the preview
   shows are exactly the ones that render.

   Position (x, y) is the centre of the text block, and size is the font size,
   both as fractions of the frame (x of its width, y of its height, size of
   its shorter side), so a text keeps its place and size when a vertical
   edit's ratio changes. Dragged on the Program monitor, snapping to the
   centre lines. Hooks from sequence.js: txAdd, txHit, txDragMove,
   txDrawTrack, txInspectorHtml / txBindInspector, txFlush, txRenderList;
   from editor.js: seqDrawTexts. */

const TX_FAMILY = "TikTok Sans";
// TikTok's Classic text is a medium-bold weight of TikTok Sans; the file is a
// variable font, so this is one number to change if it reads too heavy.
const TX_WEIGHT = 600;
const TX_STYLES = [["plain", "Plain"], ["outline", "Outline"], ["box", "Box"]];
const TX_COLOR = "#ff5fa2";
const TX_NEW_DUR = 5;          // Premiere's and FilmCraft's default for a new text
const TX_MIN_DUR = 0.1;
const TX_LINE = 1.2;           // line height, in font sizes
const TX_WRAP = 0.86;          // lines wrap at this much of the frame's width
const TX_STROKE = 0.16;        // outline width in font sizes (half of it outside the letters)
const TX_PAD_X = 0.3, TX_PAD_Y = 0.1, TX_RADIUS = 0.24;   // the box, in font sizes
const TX_SIZE_MIN = 0.02, TX_SIZE_MAX = 0.2, TX_SIZE_DEFAULT = 0.06;
const TX_SNAP = 0.015;         // snap to a centre line within this much of the frame

const TX_FACE = new FontFace(TX_FAMILY, "url(fonts/TikTokSans.ttf)", { weight: "300 900" });
document.fonts.add(TX_FACE);
let txFontOk = null;
const TX_CACHE = new Map();
const txFontP = TX_FACE.load().then(
  () => { txFontOk = true; TX_CACHE.clear(); TX_SIG = ""; },
  (e) => { txFontOk = false; console.warn("TikTok Sans didn't load", e); });

// Export waits for the font: a text rendered in a fallback font would come
// out different from the preview.
async function txReady() {
  if (!SQ.texts.length) return;
  await txFontP;
  if (!txFontOk) throw new Error("the TikTok Sans font didn't load (static/fonts/TikTokSans.ttf)");
}

const txFont = (fs) => `${TX_WEIGHT} ${fs}px "${TX_FAMILY}"`;
const txMeasure = document.createElement("canvas").getContext("2d");

// The last style and size used, for the next new text.
function txLast() {
  let style = "outline", size = TX_SIZE_DEFAULT;
  try {
    const s = localStorage.getItem("live.textStyle");
    if (TX_STYLES.some(([k]) => k === s)) style = s;
    const z = parseFloat(localStorage.getItem("live.textSize"));
    if (Number.isFinite(z)) size = clamp(z, TX_SIZE_MIN, TX_SIZE_MAX);
  } catch {}
  return { style, size };
}

function txRemember(t) {
  try {
    localStorage.setItem("live.textStyle", t.style);
    localStorage.setItem("live.textSize", String(t.size));
  } catch {}
}

// A text from a saved edit, cleaned up.
function txClean(t) {
  return {
    id: t.id || sqId(),
    start: Math.max(0, +t.start || 0),
    dur: Math.max(TX_MIN_DUR, +t.dur || TX_NEW_DUR),
    text: String(t.text ?? ""),
    style: TX_STYLES.some(([k]) => k === t.style) ? t.style : "outline",
    size: clamp(+t.size || TX_SIZE_DEFAULT, TX_SIZE_MIN, TX_SIZE_MAX),
    x: clamp(Number.isFinite(+t.x) ? +t.x : 0.5, 0, 1),
    y: clamp(Number.isFinite(+t.y) ? +t.y : 0.5, 0, 1),
  };
}

const txFind = (id) => SQ.texts.find((t) => t.id === id) || null;
// The texts on screen at sequence time T.
const txAt = (T) => SQ.texts.filter((t) => T >= t.start - 1e-6 && T < t.start + t.dur - 1e-6);
const txLabel = (t) => t.text.split("\n").find((s) => s.trim())?.trim() || "(empty text)";

/* ================= layout and painting ================= */

/* Where the lines go, at the output's size W x H: the font size, the lines
   (wrapped at TX_WRAP of the width, Enter starts a new line), each line's
   width, the block's size, and the cap height that centres a line. Cached,
   since the preview asks every frame. */
function txLayout(t, W, H) {
  const fs = Math.max(4, t.size * Math.min(W, H));
  const key = [t.text, t.style, fs, W, H, txFontOk].join("\u0001");
  const hit = TX_CACHE.get(key);
  if (hit) return hit;
  const c = txMeasure;
  c.font = txFont(fs);
  const maxW = W * TX_WRAP - (t.style === "box" ? 2 * TX_PAD_X * fs : 0);
  const lines = [];
  for (const para of t.text.split("\n")) {
    let cur = "";
    for (const word of para.split(/ +/)) {
      const next = cur ? cur + " " + word : word;
      if (cur && c.measureText(next).width > maxW) { lines.push(cur); cur = word; } else cur = next;
    }
    lines.push(cur);
  }
  const widths = lines.map((s) => c.measureText(s).width);
  const lh = fs * TX_LINE;
  const L = { fs, lh, lines, widths, w: Math.max(0, ...widths), h: lines.length * lh,
              cap: c.measureText("H").actualBoundingBoxAscent };
  if (TX_CACHE.size > 200) TX_CACHE.clear();
  TX_CACHE.set(key, L);
  return L;
}

// Draw one text onto a context whose units are output pixels.
function txPaint(ctx, t, W, H) {
  if (!t.text.trim()) return;
  const L = txLayout(t, W, H);
  const cx = t.x * W, top = t.y * H - L.h / 2;
  ctx.save();
  ctx.font = txFont(L.fs);
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  if (t.style === "box") {
    // One rounded box per line, each line's own width. Neighbouring boxes
    // overlap by twice the padding, so they join into one shape.
    const px = L.fs * TX_PAD_X, py = L.fs * TX_PAD_Y;
    ctx.fillStyle = "#fff";
    L.lines.forEach((s, i) => {
      if (!L.widths[i]) return;
      ctx.beginPath();
      ctx.roundRect(cx - L.widths[i] / 2 - px, top + i * L.lh - py, L.widths[i] + 2 * px, L.lh + 2 * py, L.fs * TX_RADIUS);
      ctx.fill();
    });
  }
  L.lines.forEach((s, i) => {
    const y = top + (i + 0.5) * L.lh + L.cap / 2;
    if (t.style === "outline") {
      ctx.lineJoin = "round";
      ctx.lineWidth = L.fs * TX_STROKE;
      ctx.strokeStyle = "#000";
      ctx.strokeText(s, cx, y);
    }
    ctx.fillStyle = t.style === "box" ? "#000" : "#fff";
    ctx.fillText(s, cx, y);
  });
  ctx.restore();
}

/* The box a text covers, in output pixels. `pad` adds room for anything a
   glyph draws past its line (accents, descenders) and keeps it whole pixels
   inside the frame: the size of the PNG the export makes. */
function txBounds(t, W, H, pad) {
  const L = txLayout(t, W, H);
  const ex = t.style === "box" ? L.fs * TX_PAD_X : t.style === "outline" ? L.fs * TX_STROKE / 2 : 0;
  const ey = t.style === "box" ? L.fs * TX_PAD_Y : ex;
  const m = pad ? L.fs * 0.2 : 0;
  let x0 = t.x * W - L.w / 2 - ex - m, x1 = t.x * W + L.w / 2 + ex + m;
  let y0 = t.y * H - L.h / 2 - ey - m, y1 = t.y * H + L.h / 2 + ey + m;
  if (pad) {
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(W, Math.ceil(x1)); y1 = Math.min(H, Math.ceil(y1));
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/* ================= the Program monitor ================= */

let TX_SIG = "";
let TX_DRAG = false;

// drawPreview, every frame: the texts under the playhead, drawn at the
// output's size scaled onto the preview canvas, so they wrap the same.
function seqDrawTexts(ctx, cv) {
  if (!SQ.on || E.mode !== "live") return;
  const W = outW(), H = outHpx();
  ctx.save();
  ctx.scale(cv.width / W, cv.height / H);
  for (const t of txAt(SQ.t)) txPaint(ctx, t, W, H);
  ctx.restore();
  txSyncLayer(W, H);
}

/* A grab box over each text on screen, to select and drag it. Rebuilt only
   when something about them changes (never mid-drag: that would drop the
   pointer capture). */
function txSyncLayer(W, H) {
  if (TX_DRAG) return;
  const layer = $("txLayer");
  const vis = SQ.on && E.mode === "live" ? txAt(SQ.t) : [];
  const selId = SQ.sel?.kind === "text" ? SQ.sel.id : "";
  const sig = vis.map((t) => `${t.id}:${t.x}:${t.y}:${t.size}:${t.style}:${t.text}`).join("|") + `|${selId}|${W}x${H}|${txFontOk}`;
  if (sig === TX_SIG) return;
  TX_SIG = sig;
  layer.innerHTML = "";
  for (const t of vis) {
    const el = document.createElement("div");
    el.className = "tx-box" + (t.id === selId ? " sel" : "");
    el.title = "Drag to move · double-click to change the words";
    txPlaceBox(el, t, W, H);
    txBindBox(el, t.id);
    layer.append(el);
  }
}

function txPlaceBox(el, t, W, H) {
  const b = txBounds(t, W, H, false);
  const w = Math.max(b.w, W * 0.04), h = Math.max(b.h, H * 0.03);
  el.style.left = ((t.x * W - w / 2) / W) * 100 + "%";
  el.style.top = ((t.y * H - h / 2) / H) * 100 + "%";
  el.style.width = (w / W) * 100 + "%";
  el.style.height = (h / H) * 100 + "%";
}

function txClearLayer() {
  TX_SIG = "";
  TX_DRAG = false;
  const layer = $("txLayer");
  if (layer) { layer.innerHTML = ""; layer.classList.remove("snapx", "snapy"); }
}

function txBindBox(el, id) {
  el.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!(SQ.sel?.kind === "text" && SQ.sel.id === id)) {
      SQ.sel = { kind: "text", id };
      sqInspector();
      sqDraw();
      el.classList.add("sel");
    }
    const t = txFind(id);
    if (!t) return;
    const layer = $("txLayer");
    const stage = layer.getBoundingClientRect();
    const before = sqSnapshot();
    const x0 = t.x, y0 = t.y, px = ev.clientX, py = ev.clientY;
    const W = outW(), H = outHpx();
    TX_DRAG = true;
    el.setPointerCapture(ev.pointerId);
    const onMove = (mv) => {
      let x = clamp(x0 + (mv.clientX - px) / stage.width, 0, 1);
      let y = clamp(y0 + (mv.clientY - py) / stage.height, 0, 1);
      // TikTok's centre guides.
      const sx = Math.abs(x - 0.5) < TX_SNAP, sy = Math.abs(y - 0.5) < TX_SNAP;
      if (sx) x = 0.5;
      if (sy) y = 0.5;
      layer.classList.toggle("snapx", sx);
      layer.classList.toggle("snapy", sy);
      t.x = x;
      t.y = y;
      txPlaceBox(el, t, W, H);
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("lostpointercapture", onUp);
      layer.classList.remove("snapx", "snapy");
      TX_DRAG = false;
      TX_SIG = "";
      sqCommit(before);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("lostpointercapture", onUp);
  });
  el.addEventListener("dblclick", () => txFocusWords());
}

function txFocusWords() {
  const ta = $("txInText");
  if (!ta) return;
  ta.focus();
  ta.select();
}

/* ================= the timeline ================= */

// The track: one box per text, its words as the label.
function txDrawTrack(ctx, W) {
  const L = sqLane("t1");
  if (!L) return;
  for (const t of SQ.texts) {
    const x0 = sqX(t.start), x1 = sqX(t.start + t.dur);
    if (x1 < -2 || x0 > W + 2) continue;
    sqBox(ctx, x0, x1, L, TX_COLOR, SQ.sel?.kind === "text" && SQ.sel.id === t.id, txLabel(t));
  }
}

function txHit(L, x) {
  for (const t of SQ.texts) {
    const x0 = sqX(t.start), x1 = sqX(t.start + t.dur);
    if (x < x0 - SQ_EDGE || x > x1 + SQ_EDGE) continue;
    if (Math.abs(x - x0) <= SQ_EDGE) return { kind: "text", item: t, part: "left", lane: L };
    if (Math.abs(x - x1) <= SQ_EDGE) return { kind: "text", item: t, part: "right", lane: L };
    if (x >= x0 && x <= x1) return { kind: "text", item: t, part: "body", lane: L };
  }
  return null;
}

// The free stretch of the text track nearest `start` that fits `dur`.
function txFitStart(start, dur, ignore) {
  const others = SQ.texts.filter((t) => t !== ignore).sort((a, b) => a.start - b.start);
  const gaps = [];
  let from = 0;
  for (const t of others) {
    if (t.start - from >= dur - 1e-6) gaps.push([from, t.start - dur]);
    from = Math.max(from, t.start + t.dur);
  }
  gaps.push([from, Infinity]);
  let best = start, bestD = Infinity;
  for (const [a, b] of gaps) {
    const s = clamp(start, a, b), d = Math.abs(s - start);
    if (d < bestD) { best = s; bestD = d; }
  }
  return best;
}

// A drag on a text clip, from the timeline as it was on the press (`orig`):
// the body moves it, the ends trim it, stopping at its neighbours.
function txDragMove(h, orig, dt, mv) {
  const o = orig.texts.find((q) => q.id === h.item.id);
  const t = txFind(o?.id);
  if (!t) return;
  const others = SQ.texts.filter((q) => q !== t);
  if (h.part === "body") {
    let s = Math.max(0, o.start + dt);
    s = Math.max(0, s + sqSnapShift([s, s + o.dur], t));
    t.start = txFitStart(s, o.dur, t);
    sqTip(mv, fmtTime(t.start, true));
  } else if (h.part === "left") {
    const prevEnd = Math.max(0, ...others.filter((q) => q.start + q.dur <= o.start + 1e-6).map((q) => q.start + q.dur));
    const lo = prevEnd - o.start, hi = o.dur - TX_MIN_DUR;
    let d = clamp(dt, lo, hi);
    d = clamp(d + sqSnapShift([o.start + d], t), lo, hi);
    t.start = o.start + d;
    t.dur = o.dur - d;
    sqTip(mv, `starts ${fmtTime(t.start, true)} · ${fmtTime(t.dur, true)} long`);
  } else if (h.part === "right") {
    const nextStart = Math.min(Infinity, ...others.filter((q) => q.start >= o.start + o.dur - 1e-6).map((q) => q.start));
    const hi = nextStart - o.start;
    let dur = clamp(o.dur + dt, TX_MIN_DUR, hi);
    dur = clamp(dur + sqSnapShift([o.start + dur], t), TX_MIN_DUR, hi);
    t.dur = dur;
    sqTip(mv, `${fmtTime(t.dur, true)} long`);
  }
}

function sqSplitText(t, T) {
  const x = T - t.start;
  if (x < TX_MIN_DUR || t.dur - x < TX_MIN_DUR) return false;
  // Both halves keep the words and the look, like the razor on any clip.
  SQ.texts.splice(SQ.texts.indexOf(t) + 1, 0, { ...t, id: sqId(), start: T, dur: t.dur - x });
  t.dur = x;
  return true;
}

// T (or the Add text button): a new text over the free stretch of the text
// track at the playhead, centred, in the last style and size used. The words are
// selected in the inspector, so typing replaces them.
function txAdd() {
  if (!SQ.on) return;
  txFlush();
  const T = SQ.t, end = sqDur();
  if (txAt(T).length) {
    SQ.sel = { kind: "text", id: txAt(T)[0].id };
    sqInspector();
    sqDraw();
    txFocusWords();
    return sqFlash("There's already text here, so that one is selected. Move the playhead to add another.");
  }
  // It fills the empty stretch it lands in (Aaron's ask, 2026-12-12): from
  // the text before it, or the start, to the next one, or the end. On an
  // empty text track that's the whole video.
  const from = Math.max(0, ...SQ.texts.filter((t) => t.start + t.dur <= T + 1e-6).map((t) => t.start + t.dur));
  const to = Math.min(end, ...SQ.texts.filter((t) => t.start > T).map((t) => t.start));
  const dur = to - from;
  if (dur < TX_MIN_DUR) return sqFlash("No room for text there: the next text starts right away.");
  const t = txClean({ text: "Text", ...txLast(), start: from, dur, x: 0.5, y: 0.5 });
  sqEdit(() => {
    SQ.texts.push(t);
    SQ.texts.sort((a, b) => a.start - b.start);
    SQ.sel = { kind: "text", id: t.id };
  });
  txFocusWords();
}

/* ================= the inspector ================= */

/* Typing, the size slider and the like are one undo step per run: the
   snapshot from before the first change waits in SQ.txBefore and is
   committed when the field is left (or anything else needs the history). */
function txFlush() {
  const b = SQ.txBefore;
  if (!b) return;
  SQ.txBefore = null;
  sqCommit(b);
}

const txStarted = () => { if (!SQ.txBefore) SQ.txBefore = sqSnapshot(); };

const txPx = (t) => Math.round(t.size * Math.min(outW(), outHpx()));
const txWhen = (t) => `${fmtTime(t.start, true)} to ${fmtTime(t.start + t.dur, true)} · drag it on the Program monitor`;

/* sqInspector with this text already in the inspector: update what's shown
   in place instead of rebuilding it. Rebuilding would take the words box out
   from under the cursor while typing (a song finishing loading calls
   sqInspector too), and leaving the words box commits the typing, which
   would replace the very button being clicked (Box, Size, Delete) between
   its press and release, so the click would never land. */
function txRefreshInspector(t) {
  const ta = $("txInText");
  if (!ta || ta.dataset.id !== t.id) return false;
  if (document.activeElement !== ta && ta.value !== t.text) ta.value = t.text;
  for (const b of document.querySelectorAll("#sqInspector .tx-style")) b.setAttribute("aria-pressed", String(b.dataset.style === t.style));
  const size = $("txInSize");
  if (document.activeElement !== size) size.value = Math.round(t.size * 1000);
  $("txInSizeLbl").textContent = `${txPx(t)} px`;
  $("txInWhen").textContent = txWhen(t);
  sqHeadsState();
  seqSyncLook();
  return true;
}

function txInspectorHtml(t) {
  const styles = TX_STYLES.map(([k, name]) =>
    `<button type="button" class="tx-style tx-style-${k}" data-style="${k}" aria-pressed="${t.style === k}" title="${name}">
      <span>Aa</span>${name}</button>`).join("");
  return `<span class="sq-in-name" style="--c:${TX_COLOR}">Text</span>
    <textarea id="txInText" class="tx-in-text" rows="2" spellcheck="true" data-id="${t.id}"
      placeholder="Type the text">${escapeHtml(t.text)}</textarea>
    <span class="tx-styles" role="group" aria-label="Text style">${styles}</span>
    <label class="sq-in-vol">Size <input type="range" id="txInSize" min="${TX_SIZE_MIN * 1000}" max="${TX_SIZE_MAX * 1000}"
      step="1" value="${Math.round(t.size * 1000)}"><span id="txInSizeLbl">${txPx(t)} px</span></label>
    <button class="btn ghost small" id="txInCenter" title="Back to the middle of the frame">Center</button>
    <span class="dim" id="txInWhen">${txWhen(t)}</span>
    <button class="btn ghost small" id="sqInDel">Delete</button>`;
}

// The inspector outlives undo (which swaps in new text objects), so every
// handler looks its text up by id.
function txBindInspector(t) {
  const id = t.id, cur = () => txFind(id);
  const ta = $("txInText");
  ta.addEventListener("input", () => {
    const x = cur();
    if (!x) return;
    txStarted();
    x.text = ta.value;
    sqDraw();
    sqSave();
  });
  ta.addEventListener("blur", txFlush);
  ta.addEventListener("keydown", (e) => { if (e.key === "Escape") ta.blur(); });
  for (const b of document.querySelectorAll("#sqInspector .tx-style")) {
    b.addEventListener("click", () => {
      const x = cur();
      if (!x) return;
      sqEdit(() => { x.style = b.dataset.style; });
      txRemember(x);
      b.blur();
    });
  }
  const size = $("txInSize");
  size.addEventListener("input", () => {
    const x = cur();
    if (!x) return;
    txStarted();
    x.size = clamp(Number(size.value) / 1000, TX_SIZE_MIN, TX_SIZE_MAX);
    $("txInSizeLbl").textContent = `${txPx(x)} px`;
    sqSave();
  });
  size.addEventListener("change", () => { size.blur(); if (cur()) txRemember(cur()); txFlush(); });
  $("txInCenter").addEventListener("click", (e) => {
    e.currentTarget.blur();
    const x = cur();
    if (x) sqEdit(() => { x.x = 0.5; x.y = 0.5; });
  });
}

// Double-click a text clip on the timeline to change its words.
$("sqCanvas").addEventListener("dblclick", (ev) => {
  if (!SQ.on || SQ.tool !== "select") return;
  const { x, y } = sqPos(ev);
  if (sqHit(x, y)?.kind === "text") txFocusWords();
});

/* ================= export ================= */

/* Each text that's on screen at some point of the video, drawn at the
   output's full size into a PNG just big enough for it, with where it goes:
   live.py overlays it for [start, start + dur). Call after txReady(). */
function txRenderList() {
  const W = outW(), H = outHpx(), end = sqDur();
  const out = [];
  for (const t of SQ.texts) {
    if (t.start >= end - 1e-6 || !t.text.trim()) continue;
    const b = txBounds(t, W, H, true);
    if (b.w <= 0 || b.h <= 0) continue;
    const cv = document.createElement("canvas");
    cv.width = b.w;
    cv.height = b.h;
    const c = cv.getContext("2d");
    c.translate(-b.x, -b.y);
    txPaint(c, t, W, H);
    out.push({ start: t.start, dur: Math.min(t.dur, end - t.start), x: b.x, y: b.y, w: W, h: H,
               png: cv.toDataURL("image/png") });
  }
  return out;
}

$("sqAddText").addEventListener("click", (e) => { e.currentTarget.blur(); txAdd(); });
