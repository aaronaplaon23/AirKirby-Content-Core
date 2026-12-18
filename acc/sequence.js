/* Clip Editor -- the timeline editor, both formats.

   One stage 1 clip edited Premiere's way: the clip on V1/A1 with the dead
   parts cut out and songs from the music library on two music tracks, each
   with its own volume line and fades. A music track can match loudness: every
   song on it plays at the track's level, and its volume line moves it from
   there. S.format picks the video it makes:

   - horizontal: 1920x1080 for AirKirbyLIVE, with the intro on V2/A2 from the
     start;
   - vertical: the TikTok cut, 1080 wide at 9:16, 4:5 or 1:1, no intro.

   Every piece carries its own look: the vertical editor's whole panel
   (portrait or stacked, blur, facecam, crops), or a landscape crop on a
   horizontal edit. The panel edits the selected piece, or the one under the
   playhead when none is; the razor gives both halves the look (Premiere's
   split copies a clip's effects; FilmCraft's split_track_at clones the item).
   A clip keeps one saved edit per format.

   Time on this timeline is SEQUENCE time: the clip with its cut parts gone.
   A piece is a kept range of the clip {in, out} in clip seconds, played in
   clip order, with `gap` seconds of empty time (black, silence) before it.
   Trimming an edge is Premiere's regular trim: nothing else moves, so it can
   leave a gap; Ctrl+drag is the ripple trim. Clicking a gap selects it and
   Delete closes it (ripple delete), as does deleting a piece. The intro and
   the music are placed in sequence time; a cut before a song moves the song
   with the footage, and a song playing across a cut keeps playing. Text
   (static/text.js) sits on its own track at the top and moves the same way,
   as do the clips on the video tracks right above the video (V2 and up,
   static/overlay.js): overlays (part of the clip's own picture) and images
   dragged in from Explorer. There are two to start; + on the top one adds
   another, and an empty one past the first two can go.

   Playback runs off the audio clock: every piece of every enabled track, the
   intro's sting and the music are scheduled on Web Audio up front, and the
   video follows it. Two video elements take turns, so the next piece is
   already seeked when a cut comes up. live.py renders the same thing in ffmpeg.

   Hooks from editor.js: initSequence / teardownSequence, seqTick (every
   frame), seqVideo / seqDrawIntro (drawPreview), seqTracksChanged (the audio
   tracks box). */

const SQ = {
  on: false,
  pieces: [],          // [{id, in, out, gap, look}] clip seconds, in clip order; gap = empty time before it
  music: [],           // [{id, rel, name, songDur, lane, start, in, dur, gain, fadeIn, fadeOut}]
  texts: [],           // [{id, start, dur, text, style, size, x, y}]; see text.js
  overlays: [],        // [{id, lane, start, dur, name, preset, src, x, y, w}] or an image {..., img, iw, ih}; see overlay.js
  vTracks: 2,          // video tracks above V1 (V2 and up), the lanes of SQ.overlays
  txBefore: null,      // undo snapshot from the first change of a run of text edits
  intro: { on: true, gain: 1 },
  musicTracks: [],     // per music lane: {match, target}; see sqNorm
  introInfo: null,     // /api/live/intro
  sel: null,           // {kind: "piece" | "music" | "intro" | "gap", id, lane}; a gap's id is the piece after it;
                       // Track Select's pick is {kind: "group", items: [{kind, id}]}
  tool: "select",      // "select" | "razor" | "trackFwd" | "trackBack"
  snap: true,
  t: 0,                // the playhead, sequence seconds
  playing: false,
  clock: null,         // {ctx0, t0}: sequence time t0 was at AudioContext time ctx0
  nodes: [],           // scheduled audio, stopped on pause
  view: { start: 0, end: 30 },
  undo: [],
  redo: [],
  saveTimer: 0,
  savePending: false,
  vids: [],            // [front, back]; front is the one on screen
  cur: -1,             // piece the front video is playing
  backFor: -1,         // piece the back video is parked at
  lastSeek: 0,
  introVid: null,
  introBuf: null,
  introPeaks: null,
  introGain: null,
  musicBus: null,
  songs: new Map(),    // rel -> {buf, peaks, loading, error, lufs, lufsP}; lufs undefined while measuring
  trackPeaks: [],      // per source track, from the decoded audio
  mixPeaks: null,      // what A1 draws: the enabled tracks at their volumes
  loadingTracks: new Set(),
  lib: null,           // /api/music (or ?lib=sfx): the library the panel's tab shows
  libKind: "music",    // the panel's tab: "music" | "sfx"
  libStash: {},        // the other tab's library and filters, while it's hidden
  libFolder: "",
  libTag: "",          // a tag chip picked in the music panel ("" = any)
  libMood: "",         // Epidemic Sound mood filter ("" = any)
  libEnergy: "",       // Epidemic Sound energy filter: Low / Medium / High
  libTagsAll: false,   // every tag chip shown, not just the most used
  retagRel: null,      // the song whose tags are being typed
  preview: null,       // the library's play button
  previewRel: null,
  ghost: null,         // a song being dragged in from the library
  snapLine: null,
  drag: null,
  inspBefore: null,
  exporting: false,
  layout: [],          // lanes with y offsets
  W: 0,
  volHome: null,       // where the volume control lives outside this mode
  lookPiece: null,     // id of the piece the look panel is on
  lookBefore: null,    // undo snapshot from the first change of a run of look edits
  lookTimer: 0,
  outH: 1920,          // the ratio the pieces' looks were last fitted to
};

const SQ_PPS = 100;              // waveform buckets per second
const SQ_EDGE = 6;               // px from a clip's end that grabs the end
const SQ_SNAP_PX = 8;
const SQ_DB_MIN = -40, SQ_DB_MAX = 6;
// Volume lines and sliders put 0 dB in the middle: the top half is 0 to
// +6 dB, the bottom half 0 to -40 dB. f is 0 at the bottom, 1 at the top.
const sqDbFrac = (db) => { db = clamp(db, SQ_DB_MIN, SQ_DB_MAX); return db >= 0 ? 0.5 + 0.5 * db / SQ_DB_MAX : 0.5 - 0.5 * db / SQ_DB_MIN; };
const sqFracDb = (f) => { f = clamp(f, 0, 1); return Math.round((f >= 0.5 ? (f - 0.5) * 2 * SQ_DB_MAX : (0.5 - f) * 2 * SQ_DB_MIN) * 2) / 2; };
// The inspector's Volume slider runs 0..1000 on the same scale.
const sqVolPos = (g) => String(Math.round(sqDbFrac(sqDb(g)) * 1000));
const sqPosDb = (v) => sqFracDb(Number(v) / 1000);
const SQ_MIN_MUSIC = 0.1;
// Match loudness. The library runs from -29.5 to -5.2 LUFS (median -12.8,
// measured 2026-11-03); -25 is where the old default song volume (-12 dB) put
// the median song, so a matched track starts about as loud as before.
const SQ_MATCH_DEFAULT = -25, SQ_LEVEL_MIN = -40, SQ_LEVEL_MAX = -10;
const SQ_MATCH_BOOST = 15;       // never lift a quiet song more than this (dB)
const SQ_LANE_GAP = 3;
// Above V1: the video tracks (V2 and up, as many as SQ.vTracks), then the
// intro and the text, numbered on from them (sqLanes).
const SQ_V_MIN = 2;              // video tracks there always are
const SQ_V_MAX = 12;
const SQ_LANES = [
  { id: "v1", tag: "V1", name: "Video", h: 40, kind: "video" },
  { id: "a1", tag: "A1", name: "Clip audio", h: 50, kind: "audio" },
  { id: "a2", tag: "A2", name: "Intro audio", h: 26, kind: "introAudio" },
  { id: "m0", tag: "A3", name: "Music 1", h: 52, kind: "music", lane: 0 },
  { id: "m1", tag: "A4", name: "Music 2", h: 52, kind: "music", lane: 1 },
  // Sound effects: the same kind of clip as a song (volume line, fades),
  // on tracks of their own so they never fight the music for room.
  { id: "m2", tag: "A5", name: "SFX 1", h: 40, kind: "music", lane: 2, sfx: true },
  { id: "m3", tag: "A6", name: "SFX 2", h: 40, kind: "music", lane: 3, sfx: true },
];
const SQ_MUSIC_LANES = [0, 1, 2, 3];
const SQ_COLOR = { video: "#9147ff", audio: "#4cc2ff", intro: "#ffd166", music: "#6ee7a0", sfx: "#ff9b6a", band: "#ffd166" };
const sqIsSfxLane = (lane) => lane === 2 || lane === 3;
const sqLaneColor = (lane) => (sqIsSfxLane(lane) ? SQ_COLOR.sfx : SQ_COLOR.music);
const sqLaneName = (lane) => SQ_LANES.find((L) => L.kind === "music" && L.lane === lane)?.name || "Music 1";
// A vertical edit has no intro, so no intro tracks.
function sqLanes() {
  const vertical = S.format === "vertical", n = SQ.vTracks;
  const above = [];
  for (let lane = n - 1; lane >= 0; lane--) {
    above.push({ id: `o${lane}`, tag: `V${lane + 2}`, name: "Video", h: 26, kind: "overlay", lane });
  }
  if (!vertical) above.unshift({ id: "v2", tag: `V${n + 2}`, name: "Intro", h: 26, kind: "intro" });
  above.unshift({ id: "t1", tag: `V${n + (vertical ? 2 : 3)}`, name: "Text", h: 30, kind: "text" });
  return [...above, ...SQ_LANES.filter((L) => !vertical || L.kind !== "introAudio")];
}

/* ================= model ================= */

let sqIds = 0;
const sqId = () => `q${Date.now().toString(36)}${(sqIds++).toString(36)}`;
const sqFrame = () => 1 / (S.meta?.source_info?.fps || 60);
// Cuts land on the clip's own frame grid. A Stage 1 clip's video often starts
// a frame or two after its audio, so the grid is v0 + n/fps, not n/fps (the
// render snaps to the same grid, live.py _clean_pieces).
const sqV0 = () => S.meta?.source_info?.video_start || 0;
const sqFrameSnap = (t) => Math.max(0, sqV0() + Math.round((t - sqV0()) / sqFrame()) * sqFrame());
const sqDb = (g) => (g > 0 ? 20 * Math.log10(g) : -Infinity);
const sqGain = (db) => Math.pow(10, db / 20);
const sqFmtDb = (g) => { const d = sqDb(g); return d === -Infinity ? "-inf dB" : `${d >= 0 ? "+" : ""}${d.toFixed(1)} dB`; };

/* Match loudness, per music track (Premiere's Auto Match): each song on a
   matched track is turned up or down to the track's level, from its loudness
   as live.py measured it (integrated LUFS, whole song). Its volume line then
   moves it from there, so 0 dB on any song is the track's level. On an
   unmatched track the volume line is the song's plain gain. */
const sqTrack = (lane) => SQ.musicTracks[SQ_MUSIC_LANES.includes(lane) ? lane : 0];

function sqNorm(m, lane = m.lane) {
  if (!sqTrack(lane).match) return 1;
  const lufs = SQ.songs.get(m.rel)?.lufs;
  if (lufs == null) return 1;              // still measuring, or unreadable: as it is
  return sqGain(Math.min(SQ_MATCH_BOOST, sqTrack(lane).target - lufs));
}

// What a song plays at: its volume line on top of the match.
const sqMusicGain = (m) => m.gain * sqNorm(m);
// A matched song whose loudness isn't in yet stays silent rather than play raw.
const sqMeasuring = (m) => sqTrack(m.lane).match && SQ.songs.get(m.rel)?.lufs === undefined;

/* Turning match on starts every song on the track at the track's level
   (0 dB); turning it off keeps each song at the level it plays at, now as a
   plain volume. */
function sqSetMatch(lane, on) {
  for (const m of SQ.music) if (m.lane === lane) m.gain = on ? 1 : sqMusicGain(m);
  sqTrack(lane).match = on;
}

// A song moved to the other music track. Between a matched and an unmatched
// track it keeps the level it plays at; between two matched tracks it keeps
// its offset and takes on the new track's level.
function sqGainOnLane(m, lane) {
  if (sqTrack(lane).match === sqTrack(m.lane).match) return m.gain;
  return m.gain * sqNorm(m) / sqNorm(m, lane);
}

const SQ_MIN_GAP = 1e-4;          // less than this between two pieces is no gap
const sqGap = (p) => (p.gap > SQ_MIN_GAP ? p.gap : 0);

/* A part's speed, Premiere's Speed/Duration: 1 plays it as recorded, 0.5 at
   half speed (twice as long on the timeline), 2 at double. Its sound goes
   with it like a tape, pitch and all, in the preview and the export alike. */
const SQ_SPEED_MIN = 0.1, SQ_SPEED_MAX = 10;        // live.py SPEED_MIN/MAX
const sqSpeed = (p) => { const s = Number(p?.speed); return s > 0 ? clamp(s, SQ_SPEED_MIN, SQ_SPEED_MAX) : 1; };
// How long a part lasts on the timeline: its stretch of the clip over its speed.
const sqLen = (p) => (p.out - p.in) / sqSpeed(p);
const sqPct = (p) => `${Math.round(sqSpeed(p) * 1000) / 10}%`;

function sqDur() {
  let d = 0;
  for (const p of SQ.pieces) d += sqGap(p) + sqLen(p);
  return d;
}

function sqStarts(pieces = SQ.pieces) {
  let t = 0;
  return pieces.map((p) => { t += sqGap(p); const s = t; t += sqLen(p); return s; });
}

// The piece under sequence time T and where that is in the clip. In a gap,
// `gap` is set and k is the piece after it.
function sqLocate(T) {
  let s = 0;
  const n = SQ.pieces.length;
  for (let k = 0; k < n; k++) {
    const p = SQ.pieces[k], len = sqLen(p);
    s += sqGap(p);
    if (T < s) return { k, start: s, src: p.in, gap: true };
    if (T < s + len || k === n - 1) return { k, start: s, src: p.in + clamp(T - s, 0, len) * sqSpeed(p), gap: false };
    s += len;
  }
  return { k: -1, start: 0, src: 0, gap: false };
}

const sqIntroDur = () => (SQ.introInfo?.exists ? SQ.introInfo.dur : 0);

function sqContentEnd() {
  let e = sqDur();
  for (const m of SQ.music) e = Math.max(e, m.start + m.dur);
  for (const t of [...SQ.texts, ...SQ.overlays]) e = Math.max(e, t.start + t.dur);
  if (SQ.intro.on) e = Math.max(e, sqIntroDur());
  return e;
}
// How far the timeline scrolls: the content plus a little room for songs.
const sqFull = () => Math.max(5, sqContentEnd() * 1.06 + 2);

function sqFind(sel = SQ.sel) {
  if (!sel) return null;
  if (sel.kind === "group") {
    const items = sel.items.filter((i) => sqFind(i));
    return items.length ? items : null;
  }
  if (sel.kind === "piece") return SQ.pieces.find((p) => p.id === sel.id) || null;
  if (sel.kind === "music") return SQ.music.find((m) => m.id === sel.id) || null;
  if (sel.kind === "text") return SQ.texts.find((t) => t.id === sel.id) || null;
  if (sel.kind === "overlay") return SQ.overlays.find((o) => o.id === sel.id) || null;
  if (sel.kind === "intro") return SQ.intro.on && SQ.introInfo?.exists ? SQ.intro : null;
  if (sel.kind === "track") return sqTrack(sel.lane);
  if (sel.kind === "gap") {
    // Gone once an edit closes it.
    const p = SQ.pieces.find((q) => q.id === sel.id);
    return p && sqGap(p) ? p : null;
  }
  return null;
}

/* Ripple for music when the footage before it changes length. Removing
   [at, at+len) pulls songs that start after it back by len, and songs that
   started inside it to `at`; inserting len at `at` pushes later songs on. A
   song already playing at `at` stays put and keeps playing through. Text
   clips move the same way. Overlays are the footage itself, so they lose and
   gain time with it instead (ovRipple; `head`: footage added at `at` is the
   head of the piece starting there, not the tail of the one ending there). */
function sqRippleMusic(at, delta, head) {
  if (!delta) return;
  ovRipple(at, delta, head);
  for (const m of [...SQ.music, ...SQ.texts]) {
    if (delta < 0) {
      const end = at - delta;
      if (m.start >= end - 1e-6) m.start += delta;
      else if (m.start > at) m.start = at;
    } else if (m.start >= at - 1e-6) {
      m.start += delta;
    }
  }
}

/* ================= Track Select (A / Shift+A) =================

   Premiere's Track Select Forward and Backward tools, as FilmCraft does them
   (track_select_drag_ui): a click picks every clip from the pointer on, on
   every track (Forward: everything that ends after it, so the clip under the
   pointer too), or every clip back to the start (Backward: everything that
   starts before it). Shift+click keeps to the track clicked. A drag with the
   tool moves the lot by the same amount, and so does a Selection-tool drag
   on any of them afterwards; one undo puts it all back. The intro stays at
   the start. Here they stop at what's left out rather than overwrite it:
   the parts stop at the part before them (or after, going back), and a song,
   text or overlay at the clip next to it on its track. */
const sqHasIn = (items) => {
  const ids = new Set(items.map((i) => `${i.kind}:${i.id}`));
  return (kind, id) => ids.has(`${kind}:${id}`);
};
const sqIsSel = (kind, id) => (SQ.sel?.kind === "group" ? SQ.sel.items.some((i) => i.kind === kind && i.id === id)
  : SQ.sel?.kind === kind && SQ.sel.id === id);

// What a click at time t picks; `L` is the lane clicked when only that track counts.
function sqTrackPick(t, back, L) {
  const side = (a, b) => (back ? a < t - 1e-6 : b > t + 1e-6);
  const items = [];
  const starts = sqStarts();
  if (!L || L.kind === "video" || L.kind === "audio") {
    SQ.pieces.forEach((p, k) => { if (side(starts[k], starts[k] + sqLen(p))) items.push({ kind: "piece", id: p.id }); });
  }
  for (const [kind, list, lk] of [["music", SQ.music, "music"], ["text", SQ.texts, "text"], ["overlay", SQ.overlays, "overlay"]]) {
    if (L && L.kind !== lk) continue;
    for (const o of list) {
      if (L && kind !== "text" && o.lane !== L.lane) continue;
      if (side(o.start, o.start + o.dur)) items.push({ kind, id: o.id });
    }
  }
  return items;
}

// Every start and end of the picked clips: what a group drag snaps by.
function sqGroupEdges(items) {
  const has = sqHasIn(items), starts = sqStarts(), out = [];
  SQ.pieces.forEach((p, k) => { if (has("piece", p.id)) out.push(starts[k], starts[k] + sqLen(p)); });
  for (const [kind, list] of [["music", SQ.music], ["text", SQ.texts], ["overlay", SQ.overlays]]) {
    for (const o of list) if (has(kind, o.id)) out.push(o.start, o.start + o.dur);
  }
  return out;
}

// How far the picked clips can move together: [lo, hi] seconds.
function sqGroupRange(items) {
  const has = sqHasIn(items), starts = sqStarts();
  let lo = -Infinity, hi = Infinity;
  SQ.pieces.forEach((p, k) => {
    if (!has("piece", p.id)) return;
    // A run of picked parts slides into the gap before it and the gap after it.
    if (!has("piece", SQ.pieces[k - 1]?.id)) lo = Math.max(lo, -sqGap(p), -starts[k]);
    const next = SQ.pieces[k + 1];
    if (next && !has("piece", next.id)) hi = Math.min(hi, sqGap(next));
  });
  for (const [kind, list] of [["music", SQ.music], ["text", SQ.texts], ["overlay", SQ.overlays]]) {
    for (const o of list) {
      if (!has(kind, o.id)) continue;
      lo = Math.max(lo, -o.start);
      for (const u of list) {
        if (has(kind, u.id) || (kind !== "text" && u.lane !== o.lane)) continue;
        if (u.start + u.dur <= o.start + 1e-6) lo = Math.max(lo, u.start + u.dur - o.start);
        else if (u.start >= o.start + o.dur - 1e-6) hi = Math.min(hi, u.start - o.start - o.dur);
      }
    }
  }
  return { lo: Math.min(0, lo), hi: Math.max(0, hi) };
}

// Move the picked clips d seconds (inside sqGroupRange).
function sqGroupShift(items, d) {
  const has = sqHasIn(items);
  SQ.pieces.forEach((p, k) => {
    if (!has("piece", p.id)) return;
    if (!has("piece", SQ.pieces[k - 1]?.id)) p.gap = Math.max(0, sqGap(p) + d);
    const next = SQ.pieces[k + 1];
    if (next && !has("piece", next.id)) next.gap = Math.max(0, sqGap(next) - d);
  });
  for (const [kind, list] of [["music", SQ.music], ["text", SQ.texts], ["overlay", SQ.overlays]]) {
    for (const o of list) if (has(kind, o.id)) o.start = Math.max(0, o.start + d);
  }
}

// Drag the picked clips from the press at x0 (canvas px).
function sqGroupDrag(ev, x0) {
  const cv = $("sqCanvas");
  const items = SQ.sel.items, n = items.length;
  const before = sqSnapshot(), orig = JSON.parse(before);
  const { lo, hi } = sqGroupRange(items);
  const own = sqGroupEdges(items);
  const pts = sqSnapPoints(null).filter((p) => !own.some((o) => Math.abs(o - p) < 1e-6));
  cv.setPointerCapture(ev.pointerId);
  SQ.drag = { type: "group" };
  const onMove = (mv) => {
    const px = sqPos(mv).x;
    if (!SQ.drag.moved) {
      if (Math.abs(px - x0) < 4) return;
      SQ.drag.moved = true;
    }
    // Every move starts over from the timeline as it was on the press.
    SQ.pieces = sqClone(orig.pieces);
    SQ.music = sqClone(orig.music);
    SQ.texts = sqClone(orig.texts);
    SQ.overlays = sqClone(orig.overlays);
    let d = clamp((px - x0) / sqPps(), lo, hi);
    d = clamp(d + sqSnapShift(own.map((t) => t + d), null, pts), lo, hi);
    sqGroupShift(items, d);
    sqTip(mv, `${d >= 0 ? "+" : "-"}${fmtTime(Math.abs(d), true)}  ·  ${n} clip${n === 1 ? "" : "s"}`
      + ((d === lo && d < 0) || (d === hi && d > 0) ? "  ·  as far as it goes" : ""));
    sqDraw();
  };
  const onUp = (up) => {
    SQ.drag = null;
    SQ.snapLine = null;
    sqTip(up, null);
    cv.removeEventListener("pointermove", onMove);
    cv.removeEventListener("pointerup", onUp);
    cv.removeEventListener("lostpointercapture", onUp);
    if (!sqCommit(before)) sqDraw();
  };
  cv.addEventListener("pointermove", onMove);
  cv.addEventListener("pointerup", onUp);
  cv.addEventListener("lostpointercapture", onUp);
}

// Delete with Track Select's pick: every clip in it goes, and the parts leave
// their time as gaps (Premiere's Clear on a multi-selection).
function sqDeleteGroup(items) {
  const has = sqHasIn(items);
  if (SQ.pieces.every((p) => has("piece", p.id))) {
    return sqFlash("That's the whole clip. Cut it first (C or Ctrl+K), then delete parts of it.");
  }
  txFlush();
  sqEdit(() => {
    for (let k = SQ.pieces.length - 1; k >= 0; k--) {
      const p = SQ.pieces[k];
      if (!has("piece", p.id)) continue;
      const after = SQ.pieces[k + 1];
      if (after) after.gap = sqGap(after) + sqGap(p) + sqLen(p);
      SQ.pieces.splice(k, 1);
    }
    SQ.music = SQ.music.filter((m) => !has("music", m.id));
    SQ.texts = SQ.texts.filter((t) => !has("text", t.id));
    SQ.overlays = SQ.overlays.filter((o) => !has("overlay", o.id));
    SQ.sel = null;
  });
}

/* ================= undo and saving ================= */

const sqSnapshot = () => JSON.stringify({ pieces: SQ.pieces, music: SQ.music, texts: SQ.texts, overlays: SQ.overlays,
  vTracks: SQ.vTracks, intro: SQ.intro, musicTracks: SQ.musicTracks });

function sqCommit(before) {
  if (before === sqSnapshot()) return false;
  SQ.undo.push(before);
  if (SQ.undo.length > 200) SQ.undo.shift();
  SQ.redo = [];
  sqAfterChange();
  return true;
}

function sqEdit(fn) {
  const before = sqSnapshot();
  fn();
  return sqCommit(before);
}

function sqRestore(snap) {
  const o = JSON.parse(snap);
  SQ.pieces = o.pieces;
  SQ.music = o.music;
  SQ.texts = o.texts || [];
  SQ.overlays = o.overlays || [];
  SQ.vTracks = o.vTracks || SQ_V_MIN;
  SQ.intro = o.intro;
  SQ.musicTracks = o.musicTracks;
  SQ.lookPiece = null;          // its look may be what changed
  sqAfterChange();
}

function sqUndo() {
  if (SQ.lookBefore) sqLookCommit();        // a look edit still settling is the last step
  txFlush();                                // so is text still being typed
  if (!SQ.undo.length) return sqFlash("Nothing to undo.");
  SQ.redo.push(sqSnapshot());
  sqRestore(SQ.undo.pop());
}

function sqRedo() {
  if (SQ.lookBefore) sqLookCommit();
  txFlush();
  if (!SQ.redo.length) return sqFlash("Nothing to redo.");
  SQ.undo.push(sqSnapshot());
  sqRestore(SQ.redo.pop());
}

// Everything that follows an edit: playback catches up, songs load, the page
// redraws, and the edit is saved.
function sqAfterChange() {
  if (SQ.sel?.kind === "group") SQ.sel.items = sqFind() || [];
  if (SQ.sel && !sqFind()) SQ.sel = null;
  sqSyncLanes();
  SQ.t = clamp(SQ.t, 0, sqDur());
  seqSyncLook();
  $("sqIntro").checked = SQ.intro.on;
  if (SQ.playing) sqRestart(); else sqShowFrame();
  sqLoadSongs();
  sqDraw();
  sqInspector();
  ovSyncSrc();
  sqSummary();
  sqSave();
}

function sqDoc() {
  return {
    v: 2,
    format: S.format,
    name: $("liveName").value.trim(),
    pieces: SQ.pieces,
    music: SQ.music,
    texts: SQ.texts,
    overlays: SQ.overlays,
    videoTracks: SQ.vTracks,
    intro: SQ.intro,
    musicTracks: SQ.musicTracks,
    audio: E.tracks.map((t) => ({ enabled: t.enabled, volume: t.volume })),
    out_h: E.outH,
    watermark: sqWatermark(),
    caption: sqCaption(),
  };
}

// `w` internally, `scale` on the wire, as the vertical export always had it.
const sqWatermark = () => ({ enabled: E.watermark.enabled, x: E.watermark.x, y: E.watermark.y, scale: E.watermark.w });

async function sqSaveNow() {
  clearTimeout(SQ.saveTimer);
  SQ.savePending = false;
  if (!S.clip) return;
  try {
    await post("/api/live/edit", { path: S.clip.path, format: S.format, edit: sqDoc() });
    if (SQ.on) $("sqSaved").textContent = "Saved";
  } catch (e) {
    if (SQ.on) $("sqSaved").textContent = "Couldn't save: " + e.message;
  }
}

function sqSave() {
  clearTimeout(SQ.saveTimer);
  SQ.savePending = true;
  $("sqSaved").textContent = "Saving…";
  SQ.saveTimer = setTimeout(sqSaveNow, 600);
}

// A reload or a closed tab mid-debounce still saves.
window.addEventListener("beforeunload", () => {
  if (!SQ.on || !SQ.savePending || !S.clip) return;
  fetch("/api/live/edit", {
    method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: S.clip.path, format: S.format, edit: sqDoc() }),
  });
});

let sqFlashTimer = 0;
function sqFlash(msg) {
  const el = $("sqFlash");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(sqFlashTimer);
  sqFlashTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

/* ================= init / teardown ================= */

async function initSequence() {
  SQ.pieces = [];               // never the last clip's, while this one loads
  SQ.music = [];
  SQ.texts = [];
  SQ.overlays = [];
  SQ.vTracks = SQ_V_MIN;
  SQ.txBefore = null;
  SQ.on = true;
  SQ.sel = null;
  SQ.tool = "select";
  SQ.t = 0;
  SQ.playing = false;
  SQ.undo = [];
  SQ.redo = [];
  SQ.songs = new Map();
  SQ.trackPeaks = [];
  SQ.mixPeaks = null;
  SQ.loadingTracks = new Set();
  SQ.introBuf = SQ.introPeaks = null;
  SQ.cur = SQ.backFor = -1;
  SQ.drag = SQ.ghost = SQ.snapLine = null;
  SQ.lookPiece = SQ.lookBefore = null;
  clearTimeout(SQ.lookTimer);
  $("liveDone").hidden = $("liveError").hidden = $("liveProgress").hidden = true;
  $("sqSaved").textContent = "";
  $("sqPlay").disabled = true;
  $("sqPlay").textContent = "Loading audio…";
  try { SQ.snap = localStorage.getItem("live.snap") !== "0"; } catch { SQ.snap = true; }
  $("sqSnap").checked = SQ.snap;
  sqSetTool("select");

  // The volume control moves here while this mode is open.
  const vol = document.querySelector(".vol-ctl");
  SQ.volHome = { parent: vol.parentNode, next: vol.nextSibling };
  $("sqVolSlot").append(vol);

  const vertical = S.format === "vertical";
  const [saved, intro] = await Promise.all([
    api(`/api/live/edit?path=${encodeURIComponent(S.clip.path)}&format=${S.format}`).catch(() => ({})),
    vertical ? { exists: false } : api("/api/live/intro").catch(() => ({ exists: false })),
  ]);
  if (!SQ.on) return;
  SQ.introInfo = intro;
  const ed = saved.edit || null;
  const dur = S.meta.dur;

  // The edit's frame first: the pieces' looks are fitted to it.
  if (vertical) {
    E.outH = ed?.out_h ? cleanOutH(ed.out_h) : sqSourceVertical() ? sqSourceOutH() : 1920;
    $("ratioSelect").value = String(E.outH);
    syncMainScale();
  }
  SQ.outH = E.outH;
  const w = ed?.watermark;
  if (w) {
    E.watermark = { enabled: !!w.enabled && E.wmExists, x: +w.x || 0, y: +w.y || 0, w: +w.scale || 1 };
    E.wmTouched = true;
    $("wmChk").checked = E.watermark.enabled;
    $("wmScale").value = Math.round(E.watermark.w * 100);
    $("wmSizeWrap").hidden = !E.watermark.enabled;
  }

  // A piece saved without a look (every horizontal edit from before looks
  // were per piece) gets the one a new edit starts with.
  const fresh = sqStartLook();
  const pieces = (ed?.pieces || [])
    .map((p) => ({ id: p.id || sqId(), in: Math.max(0, +p.in), out: Math.min(dur, +p.out), gap: Math.max(0, +p.gap || 0),
                   speed: sqSpeed(p), look: p.look && typeof p.look === "object"
                     && !(vertical && sqSourceVertical() && sqStaleStartLook(p.look)) ? p.look : sqClone(fresh) }))
    .filter((p) => p.out - p.in > 0.001);
  SQ.pieces = pieces.length ? pieces : [{ id: sqId(), in: 0, out: dur, gap: 0, look: fresh }];
  SQ.music = (ed?.music || []).filter((m) => m.rel && m.dur > 0).map((m) => ({
    id: m.id || sqId(), rel: m.rel, name: m.name || m.rel, songDur: m.songDur || null,
    lane: SQ_MUSIC_LANES.includes(m.lane) ? m.lane : 0, start: +m.start || 0, in: +m.in || 0, dur: +m.dur,
    gain: m.gain ?? 0.25, fadeIn: +m.fadeIn || 0, fadeOut: +m.fadeOut || 0,
  }));
  SQ.texts = (Array.isArray(ed?.texts) ? ed.texts : []).filter((t) => t && typeof t === "object").map(txClean);
  SQ.overlays = (Array.isArray(ed?.overlays) ? ed.overlays : []).filter((o) => o && typeof o === "object").map(ovClean);
  SQ.vTracks = clamp(Math.max(SQ_V_MIN, Math.round(+ed?.videoTracks) || 0, ...SQ.overlays.map((o) => o.lane + 1)), SQ_V_MIN, SQ_V_MAX);
  SQ.overlays = SQ.overlays.filter((o) => o.lane < SQ.vTracks);
  SQ.intro = { on: ed?.intro ? !!ed.intro.on : !!intro.exists, gain: ed?.intro?.gain ?? 1 };
  // Edits saved before match loudness existed have plain song volumes, so
  // their tracks stay unmatched; everything else starts matched.
  const mt = Array.isArray(ed?.musicTracks) ? ed.musicTracks : null;
  const legacy = !mt && SQ.music.length > 0;
  // The SFX tracks start unmatched: an effect plays at its own volume.
  SQ.musicTracks = SQ_MUSIC_LANES.map((i) => ({
    match: mt ? !!mt[i]?.match : !legacy && !sqIsSfxLane(i),
    target: Number.isFinite(mt?.[i]?.target) ? mt[i].target : SQ_MATCH_DEFAULT,
  }));

  // The clip's own tracks. A new edit starts on Track 1 only: OBS's mix of
  // game, mic and voice chat, without Track 3's copyrighted music.
  if (Array.isArray(ed?.audio) && ed.audio.length === E.nAudio) {
    ed.audio.forEach((a, i) => { E.tracks[i].enabled = !!a.enabled; E.tracks[i].volume = Number(a.volume ?? 1); });
  } else if (E.nAudio >= 5) {
    E.tracks.forEach((t, i) => { t.enabled = i === 0; });
  }
  syncAudioRowState();
  $("liveName").value = ed?.name || S.clip.name;
  capOpen(ed, vertical);
  $("liveOutDir").textContent = (vertical ? S.config.stage2_dir : S.config.live_dir) || "";
  $("sqIntroWrap").hidden = vertical;
  $("sqIntro").checked = SQ.intro.on;
  $("sqIntro").disabled = !intro.exists;
  $("sqIntroWrap").title = intro.exists ? "The AirKirbyLIVE intro over the start"
    : `No intro file at ${intro.path || "assets/"}`;

  // Two players: the next piece waits, seeked, in the back one.
  const back = document.createElement("video");
  back.muted = true;
  back.playsInline = true;
  back.preload = "auto";
  back.src = vid.src;
  SQ.vids = [vid, back];

  sqHeadsSig = "";
  sqSyncLanes();
  SQ.view = { start: 0, end: sqFull() };
  seqSyncLook(true);
  sqDraw();
  sqInspector();
  sqSummary();
  sqShowFrame();
  jnApplyPending(ed);                   // join.js: a clip just added on goes on the timeline

  // Audio: the enabled tracks of the clip, then the intro and the songs.
  const files = {};
  E.tracks.forEach((t, i) => { if (t.enabled) files[i] = `/sessions/${S.sessionId}/track${i}.m4a`; });
  await loadAudioFrom(files);           // editor.js: gains for every track, buffers for these
  if (!SQ.on) return;
  E.tracks.forEach((t, i) => { if (AE.buffers[i]) SQ.trackPeaks[i] = sqPeaksOf(AE.buffers[i]); });
  sqMixPeaks();
  SQ.musicBus = AE.ctx.createGain();
  SQ.musicBus.connect(AE.master);
  SQ.introGain = AE.ctx.createGain();
  SQ.introGain.connect(AE.master);
  $("sqPlay").disabled = false;
  $("sqPlay").textContent = "Play";
  sqDraw();
  if (!vertical) sqLoadIntro();
  sqLoadSongs();
  sqLoadLibrary();
  sqLoadQueue();
  ovLoadLib();
}

function teardownSequence() {
  if (!SQ.on) return;
  sqPause();
  if (SQ.lookBefore) sqLookCommit();
  txFlush();
  txClearLayer();
  ovClearLayer();
  ovHideMenu();
  if (SQ.savePending) sqSaveNow();
  sqStopPreview();
  if (SQ.volHome) {
    SQ.volHome.parent.insertBefore(document.querySelector(".vol-ctl"), SQ.volHome.next);
    SQ.volHome = null;
  }
  // The players this mode made; the editor's own (vid) is torn down by editor.js.
  for (const v of [...SQ.vids.filter((x) => x !== vid), SQ.introVid]) {
    if (!v) continue;
    v.pause();
    v.removeAttribute("src");
    v.load();
  }
  SQ.vids = [];
  SQ.introVid = null;
  SQ.songs = new Map();
  SQ.trackPeaks = [];
  SQ.introBuf = null;
  SQ.on = false;
}

/* ================= audio: tracks, intro, songs ================= */

// Loudest sample per 1/SQ_PPS s, both channels: what the lanes draw.
function sqPeaksOf(buf) {
  const n = Math.ceil(buf.duration * SQ_PPS) + 1;
  const out = new Float32Array(n);
  const per = buf.sampleRate / SQ_PPS;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i += 2) {
      const v = d[i] < 0 ? -d[i] : d[i];
      const b = (i / per) | 0;
      if (v > out[b]) out[b] = v;
    }
  }
  return out;
}

function sqMixPeaks() {
  let mix = null;
  E.tracks.forEach((t, i) => {
    const p = SQ.trackPeaks[i];
    if (!t.enabled || !p) return;
    if (!mix) mix = new Float32Array(p.length);
    for (let b = 0; b < p.length && b < mix.length; b++) mix[b] = Math.max(mix[b], p[b] * t.volume);
  });
  SQ.mixPeaks = mix;
}

// The audio tracks box changed the mix (editor.js applyGains). A track turned
// on for the first time has to be fetched and decoded before it can play.
function seqTracksChanged() {
  if (!SQ.on || !AE.ready) return;
  E.tracks.forEach((t, i) => {
    if (!t.enabled || AE.buffers[i] || SQ.loadingTracks.has(i)) return;
    SQ.loadingTracks.add(i);
    fetch(`/sessions/${S.sessionId}/track${i}.m4a`)
      .then((r) => r.arrayBuffer())
      .then((ab) => AE.ctx.decodeAudioData(ab))
      .then((buf) => {
        if (!SQ.on) return;
        AE.buffers[i] = buf;
        SQ.trackPeaks[i] = sqPeaksOf(buf);
        sqMixPeaks();
        sqDraw();
        if (SQ.playing) sqRestart();
      })
      .catch((e) => sqFlash(`Couldn't load ${trackLabel(i)}: ${e.message}`))
      .finally(() => SQ.loadingTracks.delete(i));
  });
  sqMixPeaks();
  sqDraw();
  sqSummary();
  sqSave();
}

// The intro's browser copy is built on the server the first time; ask until
// it's there.
async function sqLoadIntro() {
  const info = SQ.introInfo;
  if (!SQ.on || !info?.exists) return;
  if (info.status === "building" || info.status === "idle") {
    $("sqIntroNote").textContent = "Preparing the intro preview…";
    await new Promise((r) => setTimeout(r, 1200));
    if (!SQ.on) return;
    SQ.introInfo = await api("/api/live/intro").catch(() => info);
    return sqLoadIntro();
  }
  if (info.status === "error") {
    $("sqIntroNote").textContent = "Intro preview failed: " + (info.error || "unknown error");
    return;
  }
  $("sqIntroNote").textContent = "";
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.preload = "auto";
  v.src = `/api/live/intro/video?v=${encodeURIComponent(info.v)}`;
  SQ.introVid = v;
  if (info.has_audio) {
    try {
      const ab = await (await fetch(`/api/live/intro/audio?v=${encodeURIComponent(info.v)}`)).arrayBuffer();
      const buf = await AE.ctx.decodeAudioData(ab);
      if (!SQ.on) return;
      SQ.introBuf = buf;
      SQ.introPeaks = sqPeaksOf(buf);
    } catch (e) {
      sqFlash("Couldn't load the intro's sound: " + e.message);
    }
  }
  sqShowFrame();
  sqDraw();
  if (SQ.playing) sqRestart();
}

// Every song on the timeline, decoded once (a song used twice shares it).
function sqLoadSongs() {
  for (const m of SQ.music) {
    if (SQ.songs.has(m.rel)) continue;
    const entry = { buf: null, peaks: null, loading: true, error: null };
    SQ.songs.set(m.rel, entry);
    entry.lufsP = api(`/api/music/loudness?rel=${encodeURIComponent(m.rel)}`)
      .then((r) => { entry.lufs = r.lufs ?? null; if (entry.lufs === null) throw new Error("ffmpeg couldn't read it"); })
      .catch((e) => {
        entry.lufs = null;
        if (SQ.on) sqFlash(`Couldn't measure ${m.name}'s loudness (${e.message}), so it plays unmatched.`);
      })
      .finally(() => {
        if (!SQ.on) return;
        if (SQ.playing) sqRestart();
        sqDraw();
        if (SQ.sel?.kind === "music" && !SQ.inspBefore) sqInspector();
      });
    fetch(`/api/music/file?rel=${encodeURIComponent(m.rel)}`)
      .then((r) => { if (!r.ok) throw new Error("not found in the music library"); return r.arrayBuffer(); })
      .then((ab) => AE.ctx.decodeAudioData(ab))
      .then((buf) => {
        entry.buf = buf;
        entry.peaks = sqPeaksOf(buf);
        // The real length, in case the library's probe didn't have it.
        for (const x of SQ.music) if (x.rel === m.rel) x.songDur = buf.duration;
        if (SQ.playing) sqRestart();
      })
      .catch((e) => { entry.error = e.message; sqFlash(`Couldn't load ${m.name}: ${e.message}`); })
      .finally(() => { entry.loading = false; if (SQ.on) sqDraw(); });
  }
}

/* ================= playback ================= */

/* The sequence time being HEARD right now. The context's clock runs ahead of
   the speakers by the output latency (48 ms measured in Chrome here), so the
   picture and the playhead follow the clock minus that, or the picture runs
   ahead of the sound. */
const sqLatency = () => AE.ctx.outputLatency || AE.ctx.baseLatency || 0;
const sqHearing = () => AE.ctx.currentTime >= SQ.clock.ctx0 + sqLatency();
const sqClockT = () => SQ.clock.t0 + Math.max(0, AE.ctx.currentTime - SQ.clock.ctx0 - sqLatency());

function sqStopAudio() {
  for (const n of SQ.nodes) {
    try { n.stop?.(); } catch {}
    try { n.disconnect(); } catch {}
  }
  SQ.nodes = [];
}

// Everything audible from sequence time T0 on, starting at context time `at`.
function sqSchedule(T0, at) {
  sqStopAudio();
  const ctx = AE.ctx;
  // `dur` is time heard; at a `rate` other than 1 the buffer plays faster
  // or slower (and higher or lower), so it covers dur * rate of the buffer.
  const play = (buf, dest, when, offset, dur, rate = 1) => {
    dur = Math.min(dur, (buf.duration - offset) / rate);
    if (dur <= 0.002 || offset < 0) return;
    const s = ctx.createBufferSource();
    s.buffer = buf;
    if (rate !== 1) s.playbackRate.value = rate;
    s.connect(dest);
    s.start(when, offset, dur * rate);
    if (rate !== 1) s.stop(Math.max(when, ctx.currentTime) + dur);
    SQ.nodes.push(s);
  };

  let s = 0;
  for (const p of SQ.pieces) {
    s += sqGap(p);
    const len = sqLen(p), e = s + len, sp = sqSpeed(p);
    if (e > T0) {
      const skip = Math.max(0, T0 - s);
      AE.buffers.forEach((buf, i) => {
        if (buf && E.tracks[i]?.enabled) play(buf, AE.gains[i], at + Math.max(0, s - T0), p.in + skip * sp, len - skip, sp);
      });
    }
    s = e;
  }
  const end = s;          // nothing plays past the end of the footage

  if (SQ.intro.on && SQ.introBuf) {
    SQ.introGain.gain.value = SQ.intro.gain;
    const d = Math.min(SQ.introBuf.duration, end);
    if (T0 < d) play(SQ.introBuf, SQ.introGain, at, T0, d - T0);
  }

  for (const m of SQ.music) {
    const buf = SQ.songs.get(m.rel)?.buf;
    const stop = Math.min(m.start + m.dur, end);
    if (!buf || stop <= T0 || sqMeasuring(m)) continue;
    const skip = Math.max(0, T0 - m.start);
    const g = ctx.createGain();
    g.connect(SQ.musicBus);
    SQ.nodes.push(g);
    sqEnvelope(g.gain, m, at + (m.start - T0), at);
    play(buf, g, at + Math.max(0, m.start - T0), m.in + skip, stop - m.start - skip);
  }
}

/* A song's volume line over time: its gain, ramped from silence over the fade
   in and back down over the fade out (linear, like ffmpeg's afade). `o` is
   when the song's start falls on the context clock, possibly in the past. */
function sqEnvelope(param, m, o, now) {
  const env = (x) => {
    let f = 1;
    if (m.fadeIn > 0 && x < m.fadeIn) f = Math.min(f, x / m.fadeIn);
    if (m.fadeOut > 0 && x > m.dur - m.fadeOut) f = Math.min(f, (m.dur - x) / m.fadeOut);
    return sqMusicGain(m) * clamp(f, 0, 1);
  };
  const x0 = Math.max(0, now - o);
  param.setValueAtTime(env(x0), now);
  const pts = [m.fadeIn, m.dur - m.fadeOut, m.dur].filter((x) => x > x0 + 1e-4).sort((a, b) => a - b);
  for (const x of pts) param.linearRampToValueAtTime(env(x), o + x);
}

function sqPlay() {
  if (SQ.playing || !AE.ready || !SQ.pieces.length) return;
  sqStopPreview();
  if (SQ.t >= sqDur() - 0.02) SQ.t = 0;
  AE.ctx.resume();
  SQ.playing = true;
  SQ.cur = -1;
  sqRestart();
  $("sqPlay").textContent = "Pause";
}

function sqPause() {
  if (!SQ.playing) return;
  SQ.t = clamp(sqClockT(), 0, sqDur());
  SQ.playing = false;
  sqStopAudio();
  for (const v of SQ.vids) { v.pause(); v.playbackRate = 1; }
  SQ.introVid?.pause();
  $("sqPlay").textContent = "Play";
  sqShowFrame();
}

const sqToggle = () => (SQ.playing ? sqPause() : sqPlay());

// Re-schedule from the playhead: after a seek, or an edit mid-playback.
function sqRestart() {
  if (!SQ.playing) return;
  const at = AE.ctx.currentTime + 0.05;
  SQ.clock = { ctx0: at, t0: SQ.t };
  sqSchedule(SQ.t, at);
  SQ.cur = -1;
}

function sqSeek(T) {
  SQ.t = clamp(T, 0, sqDur());
  if (SQ.playing) sqRestart(); else sqShowFrame();
  sqTickUI();
}

// Paused: put the frame under the playhead on screen.
function sqShowFrame() {
  if (!SQ.vids.length || !SQ.pieces.length) return;
  const { k, src, gap } = sqLocate(SQ.t);
  if (gap) {
    // Black (seqVideo); the piece after the gap waits in the back player.
    SQ.cur = -1;
    sqParkBack(k);
  } else {
    const f = SQ.vids[0];
    if (Math.abs(f.currentTime - src) > 0.001) f.currentTime = src;
    SQ.cur = k;
    sqParkBack(k + 1);
  }
  const iv = SQ.introVid;
  if (iv && SQ.t < sqIntroDur()) iv.currentTime = SQ.t;
}

function sqParkBack(k) {
  const b = SQ.vids[1];
  if (!b) return;
  if (k >= SQ.pieces.length) { SQ.backFor = -1; return; }
  // A hair inside the piece's first frame: parked exactly on the boundary,
  // rounding can leave the frame before it on screen.
  const at = SQ.pieces[k].in + 0.002;
  if (SQ.backFor === k && Math.abs(b.currentTime - at) < 0.001) return;
  b.pause();
  b.playbackRate = 1;
  b.currentTime = at;
  SQ.backFor = k;
}

// Keep the picture on the audio clock. Crossing into the next piece swaps in
// the back player (already sitting on its first frame). A small drift is
// closed by nudging the playback rate, which doesn't stall the picture the way
// a seek does; only a big one is re-seeked.
function sqSyncVideo(T) {
  const { k, src, gap } = sqLocate(T);
  let f = SQ.vids[0];
  const now = performance.now();
  if (gap) {
    // Black until the piece after it, which takes over from the back player.
    if (!f.paused) f.pause();
    SQ.cur = -1;
    sqParkBack(k);
    return;
  }
  // Hold the first frame until the first sound reaches the speakers.
  if (!sqHearing()) {
    if (!f.paused) f.pause();
    if (k === SQ.cur && Math.abs(f.currentTime - src) > 0.05) f.currentTime = src;
    return;
  }
  if (k !== SQ.cur) {
    const b = SQ.vids[1];
    if (SQ.backFor === k && b.readyState >= 2 && !b.seeking && Math.abs(b.currentTime - src) < 0.2) {
      b.play().catch(() => {});
      f.pause();
      SQ.vids = [b, f];
      f = b;
    } else if (Math.abs(f.currentTime - src) > 0.05) {
      f.currentTime = src;
    }
    SQ.cur = k;
    SQ.lastSeek = now;
    sqParkBack(k + 1);
  } else if (!f.seeking) {
    // A part at another speed plays at that rate, and the drift steps scale
    // with it; lag is in heard time, not the clip's.
    const sp = sqSpeed(SQ.pieces[k]);
    const lag = (src - f.currentTime) / sp;     // > 0: the picture is behind
    if (Math.abs(lag) > 0.15 && now - SQ.lastSeek > 400) {
      f.playbackRate = sp;
      f.currentTime = src;
      SQ.lastSeek = now;
    } else {
      // A few fixed steps, changed only when the step changes: every
      // playbackRate write makes Chrome re-sync its pipeline. The back
      // player starts ~60 ms late after a cut; 1.15 makes that up in 0.4 s.
      const cur = f.playbackRate;
      let step = cur / sp;
      // Just crossed into a part at another speed: start from its own rate.
      if (![1, 1.15, 1.08, 1.04, 0.92, 0.96].some((x) => Math.abs(x - step) < 1e-3)) step = 1;
      if (Math.abs(lag) < 0.006) step = 1;
      else if (lag > 0.05) step = 1.15;
      else if (lag > 0.04) step = 1.08;
      else if (lag > 0.012) step = 1.04;
      else if (lag < -0.04) step = 0.92;
      else if (lag < -0.012) step = 0.96;
      const rate = sp * step;
      if (Math.abs(rate - cur) > 1e-6) f.playbackRate = rate;
    }
  }
  if (f.paused && !f.seeking) f.play().catch(() => {});
}

function sqSyncIntro(T) {
  const v = SQ.introVid;
  if (!v) return;
  if (SQ.intro.on && T < sqIntroDur()) {
    if (!sqHearing()) { if (!v.paused) v.pause(); return; }
    if (v.paused) { v.currentTime = T; v.play().catch(() => {}); }
    else if (!v.seeking && Math.abs(v.currentTime - T) > 0.15) v.currentTime = T;
  } else if (!v.paused) {
    v.pause();
  }
}

// Every animation frame (editor.js rafLoop).
function seqTick() {
  if (!SQ.on) return;
  if (SQ.playing) {
    const T = sqClockT();
    const dur = sqDur();
    if (T >= dur) {
      sqPause();
      SQ.t = dur;
      sqShowFrame();
    } else {
      SQ.t = T;
      sqSyncVideo(T);
      sqSyncIntro(T);
      // Follow the playhead off the right edge, like the cut timeline does.
      const span = SQ.view.end - SQ.view.start;
      if (T > SQ.view.end - span * 0.04 || T < SQ.view.start) {
        sqSetView(T - span * 0.1, T - span * 0.1 + span);
        sqDraw();
      }
    }
  }
  // With nothing selected the look panel follows the playhead across cuts.
  if (!SQ.drag && sqLookTarget()?.id !== SQ.lookPiece) seqSyncLook();
  sqTickUI();
}

function sqTickUI() {
  $("sqNow").textContent = fmtTime(SQ.t, true);
  $("sqHead").style.left = sqX(SQ.t) + "px";
}

// drawPreview draws whichever player is on screen, then the intro over it.
// In a gap there's no picture: null, and drawPreview paints it black.
function seqVideo() {
  if (SQ.on && SQ.pieces.length && sqLocate(SQ.t).gap) return null;
  return SQ.vids[0] || vid;
}

function seqDrawIntro(ctx, cv) {
  const v = SQ.introVid;
  if (!SQ.on || !v || !SQ.intro.on || SQ.t >= sqIntroDur() || v.readyState < 2) return;
  ctx.drawImage(v, 0, 0, cv.width, cv.height);
}

/* ================= the look, per piece ================= */

const sqClone = (o) => JSON.parse(JSON.stringify(o ?? {}));

// What a new edit's pieces start with: the look panel as the editor opened
// it (portrait with a blurred background on a vertical edit, the whole frame
// on a horizontal one).
function sqStartLook() {
  if (S.format !== "vertical") return { layout: "landscape", crops: { landscape: { x: 0, y: 0, w: 1, h: 1 } } };
  if (sqSourceVertical()) return sqFullLook();
  return { layout: "portrait", crops: {}, divider: 0.35, main_scale: 1, blur_bg: true, facecam: false,
           face_box: { x: 0.05, y: 0.62, w: 0.28 } };
}

/* A clip that is already vertical (an exported short brought back for text):
   the portrait look assumes a 16:9 recording and cut a thin strip out of it.
   Such a clip starts on the whole picture filling the frame instead. */
const sqSourceVertical = () => srcAspect() <= 1.01;

// The frame a new vertical edit of a vertical clip starts on: the ratio
// closest to the clip's own (1080x1350 stays 4:5, 1080x1920 stays 9:16).
function sqSourceOutH() {
  const A = srcAspect();
  return OUT_HEIGHTS.reduce((best, h) =>
    Math.abs(1080 / h - A) < Math.abs(1080 / best - A) ? h : best, 1920);
}

// Main size at the band that fills the frame, the MAIN box the biggest
// frame-shaped box on the clip (all of it when the shapes match).
function sqFullLook() {
  return { layout: "portrait", crops: { facecamMain: fitBox(1080 / E.outH) }, divider: 0.35,
           main_scale: E.outH / MAIN_BAND, blur_bg: true, facecam: false,
           face_box: { x: 0.05, y: 0.62, w: 0.28 } };
}

// An edit of a vertical clip saved before the above: a piece still on the
// old start look (portrait, 100%, no facecam, MAIN box a full-width 16:9
// strip, wherever it was slid to) gets the full look. A resized box, a
// facecam or a Main size moved by hand is left alone.
function sqStaleStartLook(l) {
  if (!l || l.layout !== "portrait" || l.facecam || Math.abs((Number(l.main_scale) || 1) - 1) > 0.001) return false;
  const m = l.crops?.facecamMain, d = fitBox(16 / 9);
  if (!m) return true;
  return ["w", "h"].every((k) => Math.abs((m[k] ?? NaN) - d[k]) < 0.002);
}

// Short, for the timeline and the inspector: "Stacked", "Portrait + facecam".
function sqLookName(l) {
  if (!l) return "";
  if (l.layout === "stacked") return "Stacked";
  const bits = ["Portrait"];
  if (l.blur_bg === false) bits.push("black");
  if (l.facecam) bits.push("facecam");
  return bits.join(" + ");
}

// The piece the look panel is on: the selected one, else the one under the
// playhead (the one after it, in a gap).
function sqLookTarget() {
  if (SQ.sel?.kind === "piece") return sqFind() || null;
  return SQ.pieces[sqLocate(SQ.t).k] || null;
}

// Point the look panel at its piece. Only when the piece changes (or `force`,
// after an undo), so editing a piece never rebuilds the panel under the mouse.
function seqSyncLook(force) {
  if (!SQ.on) return;
  const p = sqLookTarget();
  if (!p) return;
  const name = $("lookTargetName");
  const k = SQ.pieces.indexOf(p);
  name.innerHTML = SQ.pieces.length > 1
    ? `Part ${k + 1} of ${SQ.pieces.length} <span class="dim">${SQ.sel?.kind === "piece" ? "· selected" : "· at the playhead"}</span>`
    : `The whole clip <span class="dim">· cut it (C) to give parts their own look</span>`;
  $("lookApplyAll").hidden = SQ.pieces.length < 2;
  if (!force && p.id === SQ.lookPiece) return;
  if (SQ.lookBefore) sqLookCommit();       // a run of edits on the last piece ends here
  SQ.lookPiece = p.id;
  lookToE(p.look);
  // The panel fills in crops the piece didn't have yet (defaults): keep them,
  // so the export frames it exactly as the panel shows. Not an undo step.
  p.look = lookOfE();
}

// The look of the piece under the playhead, as drawPreview reads E.
function seqLookNow() {
  const p = SQ.pieces[sqLocate(SQ.t).k];
  if (!p || p.id === SQ.lookPiece) return E;     // the panel's piece: E is its look, live
  const l = p.look || {};
  if (!l.crops) l.crops = {};
  const lay = S.format !== "vertical" ? "landscape" : l.layout === "stacked" ? "stacked" : "portrait";
  // A role the panel never visited still draws (the panel fills the same defaults).
  for (const role of lay === "portrait" ? ["facecamMain", ...(l.facecam ? ["facecamFace"] : [])]
    : lay === "stacked" ? ["stackTop", "stackBottom"] : ["landscape"]) {
    if (!l.crops[role]) l.crops[role] = defaultBox(role);
  }
  return { layout: lay, crops: l.crops, divider: l.divider ?? 0.35, mainScale: Math.max(1, l.main_scale || 1),
           blurBg: l.blur_bg !== false, facecam: !!l.facecam, faceBox: { x: 0.05, y: 0.62, w: 0.28, ...(l.face_box || {}) } };
}

// A look control changed (editor.js lookEdited). It goes onto the panel's
// piece right away, so the Program monitor shows it; a run of changes (a
// slider drag, a crop box drag) is one undo step, committed once it settles.
function seqLookEdited() {
  if (!SQ.on) return;
  const p = SQ.pieces.find((q) => q.id === SQ.lookPiece);
  if (!SQ.lookBefore) SQ.lookBefore = sqSnapshot();
  if (p) p.look = lookOfE();
  if (E.outH !== SQ.outH) {
    // A new ratio: every piece is refitted to the frame, this one included.
    SQ.outH = E.outH;
    for (const q of SQ.pieces) conformLook(q.look);
    if (p) lookToE(p.look);
  }
  sqDraw();
  sqSummary();
  clearTimeout(SQ.lookTimer);
  SQ.lookTimer = setTimeout(sqLookCommit, 500);
}

function sqLookCommit() {
  clearTimeout(SQ.lookTimer);
  const b = SQ.lookBefore;
  SQ.lookBefore = null;
  // The ratio and the watermark aren't a piece's, so they only need saving.
  if (!b || !sqCommit(b)) sqSave();
}

$("lookApplyAll").addEventListener("click", () => {
  const p = SQ.pieces.find((q) => q.id === SQ.lookPiece);
  if (!p) return;
  if (SQ.lookBefore) sqLookCommit();
  sqEdit(() => { for (const q of SQ.pieces) if (q !== p) q.look = sqClone(p.look); });
  sqFlash(`Every part is ${sqLookName(p.look) || "framed like this one"} now.`);
});

/* ================= edits ================= */

function sqSplitPiece(T) {
  const { k, src, gap } = sqLocate(T);
  const p = SQ.pieces[k];
  if (!p || gap) return false;
  const at = sqFrameSnap(src);
  if (at - p.in < sqFrame() * 0.5 || p.out - at < sqFrame() * 0.5) return false;
  // Both halves keep the look, as Premiere's razor keeps a clip's effects.
  const right = { id: sqId(), in: at, out: p.out, gap: 0, speed: sqSpeed(p), look: sqClone(p.look) };
  p.out = at;
  SQ.pieces.splice(k + 1, 0, right);
  return true;
}

/* Put part `moving` at timeline time `s`, Premiere's overwrite: whatever
   other part is under [s, s + its length) loses that stretch (cut short,
   cut into two, or gone), the rest stay where they are, and the gaps are
   worked out again from where everything now sits. */
function sqOverwrite(moving, s) {
  const starts = sqStarts(), len = sqLen(moving), e = s + len, fr = sqFrame();
  const placed = [];
  const keep = (q, a) => { if (q.out - q.in >= fr * 0.5) placed.push({ q, a }); };
  SQ.pieces.forEach((q, k) => {
    if (q === moving) return;
    const a = starts[k], b = a + sqLen(q), sp = sqSpeed(q);
    if (b <= s + 1e-6 || a >= e - 1e-6) return keep(q, a);
    const head = a < s - 1e-6, tail = b > e + 1e-6;
    if (head) keep({ ...q, out: q.in + (s - a) * sp }, a);
    if (tail) keep({ ...q, id: head ? sqId() : q.id, in: q.in + (e - a) * sp, look: sqClone(q.look) }, e);
  });
  placed.push({ q: moving, a: s });
  placed.sort((x, y) => x.a - y.a);
  let t = 0;
  SQ.pieces = placed.map(({ q, a }) => { q.gap = Math.max(0, a - t); t = a + sqLen(q); return q; });
}

function sqSplitMusic(m, T) {
  const x = T - m.start;
  if (x < SQ_MIN_MUSIC || m.dur - x < SQ_MIN_MUSIC) return false;
  const right = { ...m, id: sqId(), start: T, in: m.in + x, dur: m.dur - x, fadeIn: 0 };
  m.dur = x;
  m.fadeOut = 0;
  SQ.music.splice(SQ.music.indexOf(m) + 1, 0, right);
  return true;
}

// Ctrl+K: cut the footage at the playhead.
function sqCutAtPlayhead() {
  if (!sqEdit(() => sqSplitPiece(SQ.t))) sqFlash(sqLocate(SQ.t).gap ? "The playhead is in a gap." : "Already a cut there.");
}

/* Speed/Duration on one part (Premiere's Ctrl+R, FilmCraft clip.speedDuration
   with Ripple Edit on: the parts after it move along, so slowing never runs
   into the next one). The part keeps the same stretch of the clip and gets
   longer or shorter on the timeline; songs and text after it move with it,
   overlays over its end grow or shrink with it (sqRippleMusic). The playhead
   stays on the same frame of the clip. */
const SQ_SPEED_PICKS = [25, 50, 75, 100, 150, 200];

function sqSetSpeed(p, speed) {
  // The panel's part may be a stale copy (a drag rebuilds the parts): use the live one.
  p = SQ.pieces.find((q) => q.id === p?.id);
  if (!p || !Number.isFinite(speed) || speed <= 0) return sqInspector();
  speed = clamp(Math.round(speed * 1000) / 1000, SQ_SPEED_MIN, SQ_SPEED_MAX);
  if (Math.abs(speed - sqSpeed(p)) < 1e-9) return sqInspector();
  sqEdit(() => {
    const k = SQ.pieces.indexOf(p);
    const start = sqStarts()[k], before = sqLen(p);
    const here = sqLocate(SQ.t);
    const onIt = !here.gap && here.k === k;
    p.speed = speed;
    const d = sqLen(p) - before;
    // Longer: time is added at its end. Shorter: its last stretch goes.
    sqRippleMusic(start + before + Math.min(0, d), d);
    if (onIt) SQ.t = start + (here.src - p.in) / speed;
    else if (SQ.t >= start + before - 1e-6) SQ.t += d;
  });
  sqFlash(`Part ${SQ.pieces.indexOf(p) + 1} at ${sqPct(p)}`);
}

// Ctrl+R: Speed/Duration for the selected part, else the one under the playhead.
function sqSpeedKey() {
  let p = SQ.sel?.kind === "piece" ? sqFind() : null;
  if (!p) {
    const at = sqLocate(SQ.t);
    if (at.gap || !SQ.pieces[at.k]) return sqFlash("Select a part of the clip first.");
    p = SQ.pieces[at.k];
    SQ.sel = { kind: "piece", id: p.id };
    sqInspector();
    sqDraw();
  }
  sqSpeedOpen(p);
}

// Ripple delete: take out [at, at + len) of the timeline and pull what's
// after it back, the playhead with it.
function sqCloseUp(at, len) {
  sqRippleMusic(at, -len);
  if (SQ.t > at) SQ.t = Math.max(at, SQ.t - len);
}

// Delete / Backspace lift a part out and leave its time as a gap (Premiere's
// Clear); Shift+Delete is Ripple Delete, which closes it up. A selected gap
// always closes. Everything else just goes.
function sqDeleteSelected(rippleIt) {
  rippleIt = rippleIt === true;          // a button's click event is not a yes
  const sel = SQ.sel, item = sqFind();
  if (!item) return sqFlash("Select a clip first.");
  if (sel.kind === "group") return sqDeleteGroup(item);
  if (sel.kind === "piece") {
    if (SQ.pieces.length === 1) return sqFlash("That's the whole clip. Cut it first (C or Ctrl+K), then delete a part.");
    sqEdit(() => {
      const k = SQ.pieces.indexOf(item);
      const at = sqStarts()[k], len = sqLen(item);
      SQ.pieces.splice(k, 1);
      // The gap before it stays, now before the next piece, plus (lifted)
      // its own time. After the last part, empty time isn't kept.
      const after = SQ.pieces[k];
      if (after) after.gap = sqGap(after) + sqGap(item) + (rippleIt ? 0 : len);
      if (rippleIt) sqCloseUp(at, len);
      // Lifted: the gap it left is selected, so Delete again closes it up.
      const next = SQ.pieces[Math.min(k, SQ.pieces.length - 1)];
      SQ.sel = !rippleIt && after && sqGap(after) ? { kind: "gap", id: after.id, lane: "v1" } : { kind: "piece", id: next.id };
    });
  } else if (sel.kind === "gap") {
    sqEdit(() => {
      const len = sqGap(item);
      sqCloseUp(sqStarts()[SQ.pieces.indexOf(item)] - len, len);
      item.gap = 0;
      SQ.sel = null;
    });
  } else if (sel.kind === "music") {
    sqEdit(() => { SQ.music = SQ.music.filter((m) => m !== item); SQ.sel = null; });
  } else if (sel.kind === "text") {
    txFlush();
    sqEdit(() => { SQ.texts = SQ.texts.filter((t) => t.id !== item.id); SQ.sel = null; });
  } else if (sel.kind === "overlay") {
    sqEdit(() => { SQ.overlays = SQ.overlays.filter((o) => o.id !== item.id); SQ.sel = null; });
  } else if (sel.kind === "intro") {
    sqEdit(() => { SQ.intro.on = false; SQ.sel = null; });
  }
}

/* ================= copy and paste ================= */

/* Premiere's Ctrl+C / Ctrl+X / Ctrl+V on one clip: a song or sound effect,
   a text, an overlay, an image, or a part of the footage (FilmCraft edit.copy
   / edit.paste). Paste puts a copy at the playhead on the track it was copied
   from and overwrites whatever is under it there (FilmCraft's paste is an
   overwrite: what's under is cut back or taken out). Ctrl+Shift+V is Paste
   Insert (edit.pasteInsert): what's on that track from the playhead on moves
   later to make room, and a clip across the playhead is cut in two. A part
   of the footage pasted in pushes everything after it along, as footage put
   in always does here (sqInsertPiece). Either way the copy is selected and
   the playhead moves to its end, so Ctrl+V again lays the next one right
   after it. The clipboard outlives switching clips, so an effect can go from
   one video to the next; a part of the footage only pastes into its own clip
   (Add clip puts two clips together). */
let SQ_CLIPBOARD = null;          // {kind: "music" | "text" | "overlay" | "piece", item, path}
const SQ_PASTE_MIN = 0.1;         // SQ_MIN_MUSIC, TX_MIN_DUR, OV_MIN_DUR
const sqClipList = (kind) => (kind === "music" ? SQ.music : kind === "text" ? SQ.texts : SQ.overlays);
const sqSetClipList = (kind, list) => {
  if (kind === "music") SQ.music = list; else if (kind === "text") SQ.texts = list; else SQ.overlays = list;
};
const sqClipName = (kind, o) => (kind === "piece" ? "the part" : kind === "music" ? `"${o.name}"` : kind === "text" ? "the text"
  : o.img ? `the image${o.name.trim() ? ` "${o.name.trim()}"` : ""}` : `the overlay${o.name.trim() ? ` "${o.name.trim()}"` : ""}`);

function sqCopy(cut) {
  const sel = SQ.sel;
  if (!sel || !sqFind()) return sqFlash("Select a clip to copy.");
  if (sel.kind === "gap") return sqFlash("That's a gap: there's nothing in it to copy.");
  if (sel.kind === "group") return sqFlash("Copy works on one clip at a time. Click one with the Selection tool (V).");
  if (!["piece", "music", "text", "overlay"].includes(sel.kind)) return sqFlash("That can't be copied.");
  if (sel.kind === "text") txFlush();
  const item = sqFind();
  if (!item) return;
  if (cut && sel.kind === "piece" && SQ.pieces.length === 1) {
    return sqFlash("That's the whole clip. Cut it first (C or Ctrl+K), then cut a part out.");
  }
  SQ_CLIPBOARD = { kind: sel.kind, item: sqClone(item), path: S.clip?.path };
  if (cut) sqDeleteSelected();
  sqFlash(`${cut ? "Cut" : "Copied"} ${sqClipName(sel.kind, item)}. Ctrl+V pastes it at the playhead (Ctrl+Shift+V pushes what's there along).`);
}

// Take d seconds off the front of a clip, or cut it back to `dur`.
function sqTrimHead(kind, o, d) {
  o.start += d;
  o.dur -= d;
  if (kind === "music") { o.in += d; o.fadeIn = Math.min(o.fadeIn, o.dur); }
}
function sqTrimTail(kind, o, dur) {
  o.dur = dur;
  if (kind === "music") o.fadeOut = Math.min(o.fadeOut, o.dur);
}

// A clip on one track cut in two at T; the right part is returned, not added.
function sqSplitOff(kind, o, T) {
  const right = { ...sqClone(o), id: sqId() };
  sqTrimHead(kind, right, T - o.start);
  sqTrimTail(kind, o, T - o.start);
  if (kind === "music") { right.fadeIn = 0; o.fadeOut = 0; }
  return right;
}

const sqOnTrack = (kind, lane) => (o) => kind === "text" || o.lane === lane;
const sqTidy = (kind, lane, add) => {
  const on = sqOnTrack(kind, lane);
  sqSetClipList(kind, sqClipList(kind).concat(add).filter((o) => !on(o) || o.dur >= SQ_PASTE_MIN - 1e-6)
    .sort((x, y) => x.start - y.start));
};

/* Clear [a, b) of one track for a clip going there: a clip over the whole
   stretch is split around it, one over an end is cut back to it, one inside
   goes, and a sliver shorter than a clip can be goes too. */
function sqClearRange(kind, lane, a, b) {
  const eps = 1e-6, on = sqOnTrack(kind, lane);
  const add = [];
  for (const o of sqClipList(kind)) {
    if (!on(o)) continue;
    const s = o.start, e = o.start + o.dur;
    if (e <= a + eps || s >= b - eps) continue;
    if (s < a - eps && e > b + eps) {
      const right = sqSplitOff(kind, o, a);
      sqTrimHead(kind, right, b - a);
      add.push(right);
    } else if (s < a - eps) sqTrimTail(kind, o, a - s);
    else if (e > b + eps) sqTrimHead(kind, o, b - s);
    else o.dur = 0;
  }
  sqTidy(kind, lane, add);
}

/* Room for `len` seconds at `at` on one track (FilmCraft's insert_track_gap):
   everything from `at` on moves later by len, and a clip across `at` is cut
   there, its second half moving with the rest. */
function sqOpenGap(kind, lane, at, len) {
  const eps = 1e-6, on = sqOnTrack(kind, lane);
  const add = [];
  for (const o of sqClipList(kind)) {
    if (!on(o)) continue;
    if (o.start >= at - eps) o.start += len;
    else if (o.start + o.dur > at + eps) {
      const right = sqSplitOff(kind, o, at);
      right.start += len;
      add.push(right);
    }
  }
  sqTidy(kind, lane, add);
}

/* Footage put in at T, Premiere's insert: a part under T is cut there and
   everything from T on moves later by the new part's length: the parts after
   it, songs and text that start from T, and the overlays (they show the
   footage, so one across T is cut in two and its second half moves on with
   the footage, as a sync-locked track does in FilmCraft's insert). In a gap,
   the part goes where T is and the rest of the gap moves along after it.
   `np` is a part not on the timeline yet. Returns where it starts. */
function sqInsertPiece(np, T) {
  const len = sqLen(np), end = sqDur();
  if (T >= end - 1e-6) {                        // after the end: nothing moves
    np.gap = Math.max(0, T - end);
    SQ.pieces.push(np);
    return end + np.gap;
  }
  const loc = sqLocate(T);
  let k = loc.k, at = T;
  const p = SQ.pieces[k];
  if (loc.gap) {
    np.gap = T - (loc.start - sqGap(p));
    p.gap = loc.start - T;
  } else if (T - loc.start < sqFrame() * 0.5) {  // on its first frame: before it
    at = loc.start;
    np.gap = sqGap(p);
    p.gap = 0;
  } else {
    if (sqSplitPiece(T)) at = sqStarts()[k + 1];
    else at = loc.start + sqLen(p);              // on its last frame: after it
    k += 1;
    np.gap = 0;
  }
  SQ.pieces.splice(k, 0, np);
  for (const m of [...SQ.music, ...SQ.texts]) if (m.start >= at - 1e-6) m.start += len;
  const add = [];
  for (const o of SQ.overlays) {
    if (o.start >= at - 1e-6) o.start += len;
    else if (o.start + o.dur > at + 1e-6) {
      add.push({ ...sqClone(o), id: sqId(), start: at + len, dur: o.start + o.dur - at });
      o.dur = at - o.start;
    }
  }
  SQ.overlays = SQ.overlays.concat(add).filter((o) => o.dur >= OV_MIN_DUR - 1e-6);
  if (SQ.t >= at - 1e-6 && SQ.t > 0) SQ.t += len;  // the playhead stays on its frame
  return at;
}

// Ctrl+V: the clipboard at the playhead. `at` pastes somewhere else (the
// right-click menu's Paste here); `insert` is Paste Insert (Ctrl+Shift+V).
function sqPaste(at, insert) {
  const c = SQ_CLIPBOARD;
  if (!c) return sqFlash("Copy a clip first: select it and press Ctrl+C.");
  if (c.kind === "piece") return sqPastePiece(c, at, insert);
  if (c.kind === "text") txFlush();
  const T = Math.max(0, at ?? SQ.t), end = sqDur();
  if (end - T < SQ_PASTE_MIN) return sqFlash("The playhead is at the end of the video.");
  // A song may run past the last frame (it's cut there, as when placed);
  // a text or a picture stops at the end.
  const dur = c.kind === "music" ? c.item.dur : Math.min(c.item.dur, end - T);
  const o = { ...sqClone(c.item), id: sqId(), start: T, dur };
  if (c.kind === "overlay" && o.lane >= SQ_V_MAX) o.lane = SQ_V_MAX - 1;
  let past = 0;
  sqEdit(() => {
    if (c.kind === "overlay") SQ.vTracks = Math.max(SQ.vTracks, o.lane + 1);
    if (insert) sqOpenGap(c.kind, o.lane, T, dur);
    else sqClearRange(c.kind, o.lane, T, T + dur);
    sqSetClipList(c.kind, sqClipList(c.kind).concat(o).sort((x, y) => x.start - y.start));
    SQ.sel = { kind: c.kind, id: o.id };
    if (insert && c.kind !== "music") {
      past = sqClipList(c.kind).filter((q) => sqOnTrack(c.kind, o.lane)(q) && q.start >= end - 1e-6).length;
    }
  });
  const next = Math.min(T + dur, sqDur());
  sqSeek(next);
  sqEnsureVisible(next);
  if (past) sqFlash(`${past === 1 ? "A clip" : `${past} clips`} on that track got pushed past the end of the video.`);
}

// A part of the footage: overwrite puts it over what's there (as dragging a
// part does), insert pushes everything after it along.
function sqPastePiece(c, at, insert) {
  if (normPath(c.path) !== normPath(S.clip?.path)) {
    return sqFlash("That part is from another clip. To put two clips together, use Add clip.");
  }
  const dur = S.meta.dur, src = c.item;
  const np = { id: sqId(), in: Math.max(0, src.in), out: Math.min(dur, src.out), gap: 0, speed: sqSpeed(src), look: sqClone(src.look) };
  if (np.out - np.in < sqFrame() * 0.5) return sqFlash("That part isn't in this clip any more.");
  const T = Math.max(0, at ?? SQ.t);
  sqEdit(() => {
    if (insert) sqInsertPiece(np, T); else sqOverwrite(np, T);
    SQ.sel = { kind: "piece", id: np.id };
  });
  const k = SQ.pieces.findIndex((q) => q.id === np.id);
  if (k < 0) return;
  const next = sqStarts()[k] + sqLen(SQ.pieces[k]);
  sqSeek(next);
  sqEnsureVisible(next);
}

/* Room for a song on a music lane: the free stretch nearest `start` that
   fits it, so a dragged song stops against its neighbour and can hop past
   it. Returns the start to use. */
function sqFitStart(lane, start, dur, ignore) {
  const others = SQ.music.filter((m) => m.lane === lane && m !== ignore).sort((a, b) => a.start - b.start);
  const gaps = [];
  let from = 0;
  for (const m of others) {
    if (m.start - from >= dur - 1e-6) gaps.push([from, m.start - dur]);
    from = Math.max(from, m.start + m.dur);
  }
  gaps.push([from, Infinity]);
  let best = null, bestD = Infinity;
  for (const [a, b] of gaps) {
    const s = clamp(start, a, b), d = Math.abs(s - start);
    if (d < bestD) { best = s; bestD = d; }
  }
  return best;
}

function sqOverlaps(lane, start, dur, ignore) {
  return SQ.music.some((m) => m.lane === lane && m !== ignore && start < m.start + m.dur - 1e-6 && m.start < start + dur - 1e-6);
}

// The volume a new song gets on an unmatched track: the last one set there.
let sqLastDb = -12;
try { const v = parseFloat(localStorage.getItem("live.musicDb")); if (Number.isFinite(v)) sqLastDb = v; } catch {}
// ...and a new sound effect: as loud as the file is, until one is turned down.
let sqLastSfxDb = 0;
try { const v = parseFloat(localStorage.getItem("live.sfxDb")); if (Number.isFinite(v)) sqLastSfxDb = v; } catch {}

function sqPlaceSong(song, lane, start) {
  start = Math.max(0, start);
  let dur = song.dur || 30;
  const room = sqDur() - start;
  if (room > 1) dur = Math.min(dur, room);       // ends with the video rather than past it
  let pick = null;
  for (const l of [lane, lane ^ 1]) {         // then the other track of the pair
    if (!sqOverlaps(l, start, Math.min(dur, SQ_MIN_MUSIC * 2), null)) {
      const next = SQ.music.filter((m) => m.lane === l && m.start > start).sort((a, b) => a.start - b.start)[0];
      pick = { lane: l, dur: next ? Math.min(dur, next.start - start) : dur };
      break;
    }
  }
  if (!pick || pick.dur < SQ_MIN_MUSIC) {
    return sqFlash(`No room there. Drop it on an empty spot of ${sqLaneName(lane)} or ${sqLaneName(lane ^ 1)}.`);
  }
  const m = {
    id: sqId(), rel: song.rel, name: song.name, songDur: song.dur, lane: pick.lane, start, in: 0, dur: pick.dur,
    gain: sqTrack(pick.lane).match ? 1 : sqGain(sqIsSfxLane(pick.lane) ? sqLastSfxDb : sqLastDb), fadeIn: 0, fadeOut: 0,
  };
  sqEdit(() => { SQ.music.push(m); SQ.sel = { kind: "music", id: m.id }; });
}

/* ================= snapping ================= */

// Where every piece starts and ends on the timeline.
function sqPieceEdges() {
  const pts = [];
  sqStarts().forEach((s, k) => pts.push(s, s + sqLen(SQ.pieces[k])));
  return pts;
}

function sqSnapPoints(exclude) {
  const pts = [0, sqDur(), SQ.t, ...sqPieceEdges()];
  if (SQ.intro.on) pts.push(sqIntroDur());
  for (const m of SQ.music) if (m !== exclude) pts.push(m.start, m.start + m.dur);
  for (const t of [...SQ.texts, ...SQ.overlays]) if (t !== exclude) pts.push(t.start, t.start + t.dur);
  return pts;
}

// The nearest snap point within SQ_SNAP_PX of any of `ts`; returns the shift.
// `pts` overrides the points to snap to.
function sqSnapShift(ts, exclude, pts) {
  SQ.snapLine = null;
  if (!SQ.snap) return 0;
  const tol = SQ_SNAP_PX / sqPps();
  let best = null;
  for (const p of pts || sqSnapPoints(exclude)) {
    for (const t of ts) {
      const d = p - t;
      if (Math.abs(d) <= tol && (best === null || Math.abs(d) < Math.abs(best.d))) best = { d, p };
    }
  }
  if (!best) return 0;
  SQ.snapLine = best.p;
  return best.d;
}

/* ================= view ================= */

const sqPps = () => (SQ.W || 1) / Math.max(1e-6, SQ.view.end - SQ.view.start);
const sqX = (t) => (t - SQ.view.start) * sqPps();
const sqT = (x) => SQ.view.start + x / sqPps();

function sqSetView(a, b) {
  const full = sqFull();
  const span = clamp(b - a, Math.min(1, full), full);
  a = clamp(a, 0, Math.max(0, full - span));
  SQ.view = { start: a, end: a + span };
}

function sqZoom(factor, around) {
  const span = SQ.view.end - SQ.view.start;
  const c = around ?? SQ.t;
  const frac = clamp((c - SQ.view.start) / span, 0, 1);
  const ns = span * factor;
  sqSetView(c - frac * ns, c - frac * ns + ns);
  sqDraw();
}

const sqFit = () => { SQ.view = { start: 0, end: sqFull() }; sqDraw(); };

function sqLayout() {
  let y = 0;
  SQ.layout = sqLanes().map((L) => { const o = { ...L, y }; y += L.h + SQ_LANE_GAP; return o; });
  $("sqTracks").style.height = (y - SQ_LANE_GAP) + "px";
}

const sqLane = (id) => SQ.layout.find((L) => L.id === id);

/* The tracks drawn follow SQ.vTracks (undo can change it) and the heads
   follow which video tracks are empty (only an empty one has its x). */
let sqHeadsSig = "";
function sqSyncLanes() {
  const sig = `${SQ.vTracks}|${[...new Set(SQ.overlays.map((o) => o.lane))].sort().join(",")}`;
  if (sig === sqHeadsSig && SQ.layout.length) return;
  sqHeadsSig = sig;
  sqBuildHeads();
  sqLayout();
}

// Take an empty video track away; the ones above it move down a number.
function sqDeleteVTrack(lane) {
  if (SQ.vTracks <= SQ_V_MIN || SQ.overlays.some((o) => o.lane === lane)) return;
  sqEdit(() => {
    for (const o of SQ.overlays) if (o.lane > lane) o.lane--;
    SQ.vTracks--;
  });
}
const sqLaneAt = (y) => SQ.layout.find((L) => y >= L.y && y < L.y + L.h + SQ_LANE_GAP) || null;

function sqBuildHeads() {
  const box = $("sqHeads");
  box.innerHTML = "";
  for (const L of sqLanes()) {
    const row = document.createElement("div");
    row.className = `sq-head sq-head-${L.kind}`;
    row.style.height = L.h + "px";
    row.innerHTML = `<b>${L.tag}</b><span>${L.name}</span>`;
    if (L.kind === "audio") {
      const btn = document.createElement("button");
      btn.className = "btn ghost small sq-mix";
      btn.textContent = "Tracks";
      btn.title = "Which of the clip's OBS tracks play, and how loud";
      btn.addEventListener("click", () => openAudioModal());
      row.append(btn);
    }
    if (L.kind === "overlay") {
      // + on the top video track adds one above it (Premiere's Add Track);
      // an empty one past the first two has an x to take it away.
      if (L.lane === SQ.vTracks - 1 && SQ.vTracks < SQ_V_MAX) {
        const add = document.createElement("button");
        add.className = "btn ghost small sq-mix";
        add.textContent = "+";
        add.title = "Add a video track above this one (or drop an image above the video tracks)";
        add.addEventListener("click", (e) => { e.currentTarget.blur(); sqEdit(() => { SQ.vTracks++; }); });
        row.append(add);
      }
      if (L.lane >= SQ_V_MIN && !SQ.overlays.some((o) => o.lane === L.lane)) {
        const del = document.createElement("button");
        del.className = "btn ghost small sq-mix";
        del.textContent = "×";
        del.title = `Delete ${L.tag} (it's empty); the tracks above move down`;
        del.addEventListener("click", (e) => { e.currentTarget.blur(); sqDeleteVTrack(L.lane); });
        row.append(del);
      }
    }
    if (L.kind === "music") {
      const btn = document.createElement("button");
      btn.className = "btn ghost small sq-mix sq-match";
      btn.dataset.lane = L.lane;
      btn.title = "Match loudness: every song on this track plays at the same level";
      btn.addEventListener("click", () => { SQ.sel = { kind: "track", lane: L.lane }; sqInspector(); sqDraw(); });
      row.append(btn);
    }
    box.append(row);
  }
  sqHeadsState();
}

// The music heads show their track's match setting, lit while it's selected.
function sqHeadsState() {
  for (const b of document.querySelectorAll("#sqHeads .sq-match")) {
    const lane = +b.dataset.lane, tr = sqTrack(lane);
    if (!tr) continue;
    b.textContent = tr.match ? `Match ${tr.target}` : "Match off";
    b.setAttribute("aria-pressed", String(tr.match));
    b.closest(".sq-head").classList.toggle("sel", SQ.sel?.kind === "track" && SQ.sel.lane === lane);
  }
}

/* ================= drawing ================= */

function sqCanvas(cv) {
  const r = cv.getBoundingClientRect(), dpr = devicePixelRatio || 1;
  const W = Math.max(1, Math.round(r.width)), H = Math.max(1, Math.round(r.height));
  if (cv.width !== Math.round(W * dpr)) cv.width = Math.round(W * dpr);
  if (cv.height !== Math.round(H * dpr)) cv.height = Math.round(H * dpr);
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  return { ctx, W, H };
}

function sqDraw() {
  if (!SQ.on || !SQ.layout.length) return;
  sqDrawTracks();
  sqDrawRuler();
  sqPositionScroll();
  $("sqDur").textContent = fmtTime(sqDur(), true);
  $("sqZoomLbl").textContent = fmtTime(SQ.view.end - SQ.view.start) + " shown";
  sqTickUI();
}

function sqDrawRuler() {
  const { ctx, W, H } = sqCanvas($("sqRulerCanvas"));
  const span = SQ.view.end - SQ.view.start, pps = W / span;
  const [step, minor] = RULER_STEPS.find(([s]) => s * pps >= 90) || RULER_STEPS[RULER_STEPS.length - 1];
  const per = Math.round(step / minor);
  ctx.font = '500 10.5px "Segoe UI", system-ui, sans-serif';
  ctx.textBaseline = "top";
  const last = Math.floor(SQ.view.end / minor + 1e-6);
  for (let i = Math.ceil(SQ.view.start / minor - 1e-6); i <= last; i++) {
    const major = i % per === 0, t = i * minor;
    const x = Math.round((t - SQ.view.start) * pps);
    ctx.fillStyle = major ? "rgba(255,255,255,.45)" : "rgba(255,255,255,.18)";
    ctx.fillRect(x, H - (major ? 9 : 4), 1, major ? 9 : 4);
    if (major) {
      ctx.fillStyle = "#8b93a3";
      ctx.fillText(step >= 1 ? fmtTime(t) : fmtTime(t, true).slice(0, -1), x + 4, 3);
    }
  }
  // Every cut, and both ends of every gap, as a tick on the ruler.
  ctx.fillStyle = SQ_COLOR.video;
  const end = sqDur();
  for (const s of new Set(sqPieceEdges())) if (s > 1e-6 && s < end - 1e-6) ctx.fillRect(Math.round(sqX(s)) - 1, 0, 2, H);
}

// Quiet game audio still has to read, so heights are on a dB scale.
const sqLevel = (v) => clamp((20 * Math.log10(v + 1e-9) + 50) / 50, 0, 1);

/* A waveform over [x0, x1): src(x) gives the audio-file second under pixel x,
   scale(x) the gain to draw it at. */
function sqWave(ctx, peaks, x0, x1, top, h, src, scale, color) {
  if (!peaks) return;
  const W = SQ.W, mid = top + h / 2;
  ctx.fillStyle = color;
  const a = Math.max(0, Math.floor(x0)), b = Math.min(W, Math.ceil(x1));
  for (let x = a; x < b; x++) {
    const s0 = src(x), s1 = src(x + 1);
    let i0 = Math.floor(Math.min(s0, s1) * SQ_PPS), i1 = Math.ceil(Math.max(s0, s1) * SQ_PPS);
    if (i1 <= i0) i1 = i0 + 1;
    let v = 0;
    for (let i = Math.max(0, i0); i < i1 && i < peaks.length; i++) if (peaks[i] > v) v = peaks[i];
    const hh = Math.max(1, sqLevel(v * scale(x)) * (h - 6));
    ctx.fillRect(x, mid - hh / 2, 1, hh);
  }
}

function sqBox(ctx, x0, x1, L, color, sel, label, dashed) {
  const x = Math.max(-4, x0), w = Math.min(SQ.W + 4, x1) - x;
  if (w <= 0) return;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x + 0.5, L.y + 0.5, Math.max(1, w - 1), L.h - 1, 4);
  if (dashed) {
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = "rgba(255,255,255,.28)";
    ctx.stroke();
  } else {
    ctx.fillStyle = color + "33";
    ctx.fill();
    ctx.strokeStyle = sel ? "#fff" : color + "aa";
    ctx.lineWidth = sel ? 2 : 1;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fillRect(x + 1, L.y + 1, Math.max(0, w - 2), 2);
  }
  if (label && w > 24) {
    ctx.beginPath();
    ctx.rect(x + 2, L.y, w - 4, L.h);
    ctx.clip();
    ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
    ctx.textBaseline = "top";
    ctx.fillStyle = dashed ? "#8b93a3" : "#e8ebf1";
    ctx.fillText(label, Math.max(x, 0) + 6, L.y + 6);
  }
  ctx.restore();
}

function sqGainY(m, L) {
  return L.y + 5 + (1 - sqDbFrac(sqDb(m.gain))) * (L.h - 10);
}

function sqDrawTracks() {
  const { ctx, W, H } = sqCanvas($("sqCanvas"));
  SQ.W = W;
  for (const L of SQ.layout) {
    ctx.fillStyle = L.kind === "music" ? "#0c1110" : "#0b0d12";
    ctx.fillRect(0, L.y, W, L.h);
  }
  const dur = sqDur();

  // V2 / A2: the intro, from the very start.
  const v2 = sqLane("v2"), a2 = sqLane("a2");
  if (SQ.introInfo?.exists) {
    const d = sqIntroDur(), x1 = sqX(Math.min(d, dur));
    const sel = SQ.sel?.kind === "intro";
    if (SQ.intro.on) {
      sqBox(ctx, sqX(0), x1, v2, SQ_COLOR.intro, sel, "AirKirbyLIVE intro");
      sqBox(ctx, sqX(0), x1, a2, SQ_COLOR.intro, sel, SQ.introInfo.has_audio ? "" : "no sound");
      if (SQ.introPeaks) {
        sqWave(ctx, SQ.introPeaks, sqX(0), x1, a2.y + 2, a2.h - 2, (x) => sqT(x),
          () => SQ.intro.gain, SQ_COLOR.intro + "cc");
      }
    } else {
      sqBox(ctx, sqX(0), x1, v2, SQ_COLOR.intro, false, "Intro off", true);
    }
  }

  // V1 / A1: the kept pieces of the clip, back to back.
  const v1 = sqLane("v1"), a1 = sqLane("a1");
  const starts = sqStarts();
  // The selected gap: a light block across its empty time, on the track it
  // was clicked on (Premiere's look; FilmCraft draws it the same way).
  const gapSel = SQ.sel?.kind === "gap" ? sqFind() : null;
  if (gapSel) {
    const s = starts[SQ.pieces.indexOf(gapSel)], L = sqLane(SQ.sel.lane) || v1;
    const gx0 = Math.max(-2, sqX(s - sqGap(gapSel))), gx1 = Math.min(W + 2, sqX(s));
    if (gx1 > gx0) {
      ctx.fillStyle = "rgba(224,228,236,.32)";
      ctx.fillRect(gx0, L.y + 1, gx1 - gx0, L.h - 2);
      ctx.strokeStyle = "rgba(255,255,255,.75)";
      ctx.lineWidth = 1;
      ctx.strokeRect(gx0 + 0.5, L.y + 1.5, gx1 - gx0 - 1, L.h - 3);
    }
  }
  SQ.pieces.forEach((p, k) => {
    const s = starts[k], len = sqLen(p), sp = sqSpeed(p);
    const x0 = sqX(s), x1 = sqX(s + len);
    if (x1 < -2 || x0 > W + 2) return;
    const sel = sqIsSel("piece", p.id);
    const look = S.format === "vertical" ? ` · ${sqLookName(p.look)}` : "";
    // Premiere shows a changed speed in the clip's name, as a percent.
    const speed = sp !== 1 ? ` [${sqPct(p)}]` : "";
    const label = SQ.pieces.length > 1 ? `${k + 1} · ${fmtTime(len)}${speed}${look}` : S.clip.name + speed + look;
    sqBox(ctx, x0, x1, v1, SQ_COLOR.video, sel, label);
    sqBox(ctx, x0, x1, a1, SQ_COLOR.audio, sel, sp !== 1 ? sqPct(p) : "");
    sqWave(ctx, SQ.mixPeaks, x0, x1, a1.y + 2, a1.h - 2, (x) => p.in + (sqT(x) - s) * sp, () => 1,
      SQ_COLOR.audio + "cc");
  });
  if (!SQ.mixPeaks && SQ.pieces.length) {
    ctx.font = '500 11px "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = "#8b93a3";
    ctx.textBaseline = "middle";
    ctx.fillText(E.tracks.some((t) => t.enabled) ? "Loading audio…" : "Every track is off (Tracks)",
      Math.max(8, sqX(0) + 8), a1.y + a1.h / 2);
  }

  // A3 / A4: music, A5 / A6: sound effects.
  for (const m of SQ.music) {
    const L = sqLane(`m${m.lane}`);
    const x0 = sqX(m.start), x1 = sqX(m.start + m.dur);
    if (x1 < -2 || x0 > W + 2) continue;
    const sel = sqIsSel("music", m.id);
    const song = SQ.songs.get(m.rel);
    const color = sqLaneColor(m.lane);
    sqBox(ctx, x0, x1, L, color, sel, m.name + (song?.loading ? "  (loading)" : song?.error ? "  (missing)"
      : sqMeasuring(m) ? "  (measuring)" : ""));
    const env = (x) => {
      const r = sqT(x) - m.start;
      let f = 1;
      if (m.fadeIn > 0 && r < m.fadeIn) f = Math.min(f, r / m.fadeIn);
      if (m.fadeOut > 0 && r > m.dur - m.fadeOut) f = Math.min(f, (m.dur - r) / m.fadeOut);
      return sqMusicGain(m) * clamp(f, 0, 1);
    };
    if (song?.peaks) {
      sqWave(ctx, song.peaks, x0, x1, L.y + 2, L.h - 2, (x) => m.in + (sqT(x) - m.start), env, color + "aa");
    }
    // Fades: shade above the ramp, Premiere-style.
    const gy = sqGainY(m, L), bot = L.y + L.h - 3;
    ctx.save();
    ctx.beginPath();
    ctx.rect(Math.max(0, x0), L.y, Math.min(W, x1) - Math.max(0, x0), L.h);
    ctx.clip();
    ctx.fillStyle = "rgba(6,8,12,.55)";
    const xi = sqX(m.start + m.fadeIn), xo = sqX(m.start + m.dur - m.fadeOut);
    if (m.fadeIn > 0) {
      ctx.beginPath(); ctx.moveTo(x0, L.y + 3); ctx.lineTo(xi, L.y + 3); ctx.lineTo(x0, bot); ctx.closePath(); ctx.fill();
    }
    if (m.fadeOut > 0) {
      ctx.beginPath(); ctx.moveTo(x1, L.y + 3); ctx.lineTo(xo, L.y + 3); ctx.lineTo(x1, bot); ctx.closePath(); ctx.fill();
    }
    // The volume line: flat at the clip's gain, ramped through the fades.
    ctx.strokeStyle = SQ_COLOR.band;
    ctx.lineWidth = sel ? 2 : 1.5;
    ctx.beginPath();
    ctx.moveTo(x0, m.fadeIn > 0 ? bot : gy);
    ctx.lineTo(m.fadeIn > 0 ? xi : x0, gy);
    ctx.lineTo(m.fadeOut > 0 ? xo : x1, gy);
    ctx.lineTo(x1, m.fadeOut > 0 ? bot : gy);
    ctx.stroke();
    // Fade handles on the top edge, where the fades end.
    ctx.fillStyle = "#fff";
    for (const hx of [xi, xo]) ctx.fillRect(Math.round(hx) - 4, L.y + 2, 8, 8);
    if (sel && x1 - x0 > 80) {
      ctx.font = '600 10.5px "Segoe UI", system-ui, sans-serif';
      ctx.textBaseline = "bottom";
      ctx.fillStyle = SQ_COLOR.band;
      const txt = sqFmtDb(m.gain);
      ctx.fillText(txt, Math.min(x1, W) - ctx.measureText(txt).width - 8, gy - 3);
    }
    ctx.restore();
  }

  // The overlay tracks and the text track.
  ovDrawTrack(ctx, W);
  txDrawTrack(ctx, W);

  // A song on its way in from the library.
  if (SQ.ghost?.img) ovDrawGhost(ctx);
  else if (SQ.ghost) {
    const L = sqLane(`m${SQ.ghost.lane}`);
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = sqLaneColor(SQ.ghost.lane);
    ctx.lineWidth = 2;
    const gx0 = sqX(SQ.ghost.start), gx1 = sqX(SQ.ghost.start + SQ.ghost.dur);
    ctx.strokeRect(gx0 + 1, L.y + 1, Math.max(2, gx1 - gx0 - 2), L.h - 2);
    ctx.restore();
  }

  // Past the end of the footage: shaded, nothing renders there.
  const xe = sqX(dur);
  if (xe < W) {
    ctx.fillStyle = "rgba(6,7,10,.6)";
    ctx.fillRect(Math.max(0, xe), 0, W - Math.max(0, xe), H);
    ctx.fillStyle = "rgba(255,255,255,.35)";
    ctx.fillRect(Math.round(xe), 0, 1, H);
  }

  if (SQ.snapLine !== null) {
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = "rgba(255,255,255,.8)";
    ctx.beginPath();
    ctx.moveTo(Math.round(sqX(SQ.snapLine)) + 0.5, 0);
    ctx.lineTo(Math.round(sqX(SQ.snapLine)) + 0.5, H);
    ctx.stroke();
    ctx.restore();
  }
}

/* ================= scroll bar and wheel ================= */

const SQ_HS_MIN = 30;

function sqHsGeom() {
  const w = $("sqScroll").getBoundingClientRect().width;
  const full = sqFull(), span = SQ.view.end - SQ.view.start;
  const thumb = Math.min(w, Math.max(SQ_HS_MIN, (span / full) * w));
  return { w, full, span, thumb, room: Math.max(0, w - thumb), free: Math.max(0, full - span) };
}

function sqPositionScroll() {
  const g = sqHsGeom();
  $("sqThumb").style.left = (g.free > 0 ? (SQ.view.start / g.free) * g.room : 0) + "px";
  $("sqThumb").style.width = g.thumb + "px";
}

$("sqScroll").addEventListener("pointerdown", (ev) => {
  if (!SQ.on || ev.button !== 0) return;
  ev.preventDefault();
  const hs = $("sqScroll"), g = sqHsGeom();
  const end = ev.target.closest(".hs-end");
  if (!ev.target.closest("#sqThumb")) {
    const r = $("sqThumb").getBoundingClientRect();
    const step = (ev.clientX < r.left ? -1 : 1) * g.span;
    sqSetView(SQ.view.start + step, SQ.view.end + step);
    sqDraw();
    return;
  }
  hs.setPointerCapture(ev.pointerId);
  hs.classList.add("dragging");
  const x0 = ev.clientX, s0 = SQ.view.start, e0 = SQ.view.end;
  const onMove = (mv) => {
    const dx = mv.clientX - x0;
    if (end) {
      const d = (dx / g.w) * g.full;
      if (end.dataset.end === "l") sqSetView(clamp(s0 + d, 0, e0 - 1), e0);
      else sqSetView(s0, clamp(e0 + d, s0 + 1, g.full));
    } else {
      const d = g.room > 0 ? (dx / g.room) * g.free : 0;
      sqSetView(s0 + d, e0 + d);
    }
    sqDraw();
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

// Same feel as the cut timeline: scroll down moves forward, alt+scroll zooms.
function sqWheel(ev) {
  if (!SQ.on) return;
  ev.preventDefault();
  const delta = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
  if (!delta) return;
  if (ev.altKey) {
    const r = $("sqCanvas").getBoundingClientRect();
    sqZoom(Math.exp(delta * 0.0015), sqT(clamp(ev.clientX - r.left, 0, r.width)));
    return;
  }
  const span = SQ.view.end - SQ.view.start;
  const notches = Math.min(3, Math.abs(delta) / (ev.deltaMode === 1 ? 3 : ev.deltaMode === 2 ? 1 : 100));
  const step = span * ((S.config?.timeline_scroll ?? 8) / 100) * notches * (delta > 0 ? 1 : -1);
  sqSetView(SQ.view.start + step, SQ.view.end + step);
  sqDraw();
}
for (const id of ["sqCanvas", "sqRuler", "sqScroll"]) $(id).addEventListener("wheel", sqWheel, { passive: false });

/* ================= mouse on the timeline ================= */

function sqPos(ev) {
  const r = $("sqCanvas").getBoundingClientRect();
  return { x: ev.clientX - r.left, y: ev.clientY - r.top };
}

// What's under the pointer: {kind, item, part, lane}.
function sqHit(x, y) {
  const L = sqLaneAt(y);
  if (!L) return null;
  const t = sqT(x);
  if (L.kind === "video" || L.kind === "audio") {
    const starts = sqStarts(), n = SQ.pieces.length;
    // The nearest end within reach. On a cut, the side the pointer is on
    // decides which piece's end it is; next to a gap, either side grabs it.
    let edge = null;
    for (let k = 0; k < n; k++) {
      const p = SQ.pieces[k], x0 = sqX(starts[k]), x1 = sqX(starts[k] + sqLen(p));
      const openL = k === 0 || sqGap(p) > 0, openR = k === n - 1 || sqGap(SQ.pieces[k + 1]) > 0;
      for (const [part, ex, ok] of [["left", x0, x >= x0 || openL], ["right", x1, x <= x1 || openR]]) {
        const d = Math.abs(x - ex);
        if (ok && d <= SQ_EDGE && (!edge || d < edge.d)) edge = { d, item: p, part };
      }
    }
    if (edge) return { kind: "piece", item: edge.item, part: edge.part, lane: L };
    for (let k = 0; k < n; k++) {
      const p = SQ.pieces[k], s = starts[k];
      if (t >= s && t <= s + sqLen(p)) return { kind: "piece", item: p, part: "body", lane: L };
      // Empty time before a piece is a gap; after the last one it isn't.
      if (sqGap(p) && t >= s - sqGap(p) && t < s) return { kind: "gap", item: p, part: "body", lane: L };
    }
  } else if (L.kind === "music") {
    for (const m of SQ.music) {
      if (m.lane !== L.lane) continue;
      const x0 = sqX(m.start), x1 = sqX(m.start + m.dur);
      if (x < x0 - SQ_EDGE || x > x1 + SQ_EDGE) continue;
      const xi = sqX(m.start + m.fadeIn), xo = sqX(m.start + m.dur - m.fadeOut);
      if (y <= L.y + 13) {
        if (Math.abs(x - xi) <= 6) return { kind: "music", item: m, part: "fadeIn", lane: L };
        if (Math.abs(x - xo) <= 6) return { kind: "music", item: m, part: "fadeOut", lane: L };
      }
      if (Math.abs(x - x0) <= SQ_EDGE) return { kind: "music", item: m, part: "left", lane: L };
      if (Math.abs(x - x1) <= SQ_EDGE) return { kind: "music", item: m, part: "right", lane: L };
      if (x >= x0 && x <= x1) {
        if (Math.abs(y - sqGainY(m, L)) <= 5) return { kind: "music", item: m, part: "gain", lane: L };
        return { kind: "music", item: m, part: "body", lane: L };
      }
    }
  } else if (L.kind === "text") {
    const h = txHit(L, x);
    if (h) return h;
  } else if (L.kind === "overlay") {
    const h = ovHit(L, x);
    if (h) return h;
  } else if (SQ.introInfo?.exists && SQ.intro.on && t >= 0 && t <= Math.min(sqIntroDur(), sqDur())) {
    return { kind: "intro", item: SQ.intro, part: "body", lane: L };
  }
  return { kind: "empty", lane: L, t };
}

const SQ_CURSOR = { left: "ew-resize", right: "ew-resize", fadeIn: "ew-resize", fadeOut: "ew-resize", gain: "ns-resize" };
// Track Select's pointer: a bar and the arrows pointing the way it picks.
const sqArrowCursor = (path) => `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none' stroke-linecap='round' stroke-linejoin='round'>`
  + `<path d='${path}' stroke='black' stroke-width='4'/><path d='${path}' stroke='white' stroke-width='2'/></svg>`)}") 12 12, pointer`;
const SQ_TOOL_CURSOR = {
  razor: "crosshair",
  trackFwd: sqArrowCursor("M4 5v14M9 7l5 5-5 5M14 7l5 5-5 5"),
  trackBack: sqArrowCursor("M20 5v14M15 7l-5 5 5 5M10 7l-5 5 5 5"),
};
const sqToolCursor = () => SQ_TOOL_CURSOR[SQ.tool] || "default";

$("sqCanvas").addEventListener("pointermove", (ev) => {
  if (!SQ.on || SQ.drag) return;
  const { x, y } = sqPos(ev);
  const h = sqHit(x, y);
  const cv = $("sqCanvas");
  const movable = h && (h.kind === "music" || h.kind === "text" || h.kind === "overlay");
  if (SQ.tool === "razor") {
    cv.style.cursor = h && (h.kind === "piece" || movable) ? "crosshair" : "default";
    sqRazorShow(ev, x, h);
  } else if (SQ.tool !== "select") cv.style.cursor = sqToolCursor();
  else cv.style.cursor = !h || h.kind === "empty" ? "default"
    : SQ_CURSOR[h.part] || (movable ? "grab" : "pointer");
});

$("sqCanvas").addEventListener("pointerleave", () => { if (SQ.tool === "razor" && !SQ.drag) sqRazorHide(); });

/* The razor's cut line (Aaron's ask, 2026-12-12): where a click would cut,
   drawn across every track under the pointer, with the time beside it. With
   the magnet on it snaps like Premiere's razor: to the playhead, every cut,
   and the ends of songs, effects, texts and overlays, but not to the ends of
   the clip it's over (cutting there would do nothing). */
const sqCuttable = (h) => !!h && ["piece", "music", "text", "overlay"].includes(h.kind);

function sqRazorAt(x, h) {
  let t = Math.max(0, sqT(x));
  if (!SQ.snap) return { t, snapped: false };
  let pts;
  if (h?.kind === "piece") {
    const k = SQ.pieces.indexOf(h.item), a = sqStarts()[k], b = a + sqLen(h.item);
    pts = sqSnapPoints(null).filter((p) => Math.abs(p - a) > 1e-6 && Math.abs(p - b) > 1e-6);
  } else if (sqCuttable(h)) {
    pts = sqSnapPoints(h.item).filter((p) => Math.abs(p - h.item.start) > 1e-6 && Math.abs(p - h.item.start - h.item.dur) > 1e-6);
  }
  const d = sqSnapShift([t], null, pts);
  SQ.snapLine = null;
  return { t: t + d, snapped: d !== 0 };
}

function sqRazorShow(ev, x, h) {
  const { t, snapped } = sqRazorAt(x, h);
  const line = $("sqRazor");
  line.hidden = false;
  line.style.left = sqX(t) + "px";
  line.classList.toggle("snapped", snapped);
  line.classList.toggle("idle", !sqCuttable(h) && !ev.shiftKey);
  sqTip(ev, `${fmtTime(t, true)}${ev.shiftKey ? " \u00b7 every track" : ""}${snapped ? " \u00b7 snapped" : ""}`);
}

function sqRazorHide() {
  $("sqRazor").hidden = true;
  $("sqTip").hidden = true;
}

// Shift+razor: cut everything under the line, every track (Premiere's and FilmCraft's).
function sqRazorAll(t) {
  sqSplitPiece(t);
  for (const m of [...SQ.music]) if (t > m.start && t < m.start + m.dur) sqSplitMusic(m, t);
  for (const x of [...SQ.texts]) if (t > x.start && t < x.start + x.dur) sqSplitText(x, t);
  for (const o of [...SQ.overlays]) if (t > o.start && t < o.start + o.dur) sqSplitOverlay(o, t);
}

function sqTip(ev, text) {
  const tip = $("sqTip");
  if (!text) { tip.hidden = true; return; }
  const r = $("sqTracksWrap").getBoundingClientRect();
  tip.textContent = text;
  tip.hidden = false;
  tip.style.left = clamp(ev.clientX - r.left + 14, 0, r.width - 120) + "px";
  tip.style.top = Math.max(0, ev.clientY - r.top - 28) + "px";
}

$("sqCanvas").addEventListener("pointerdown", (ev) => {
  if (!SQ.on || ev.button !== 0) return;
  const cv = $("sqCanvas");
  const { x, y } = sqPos(ev);
  const h = sqHit(x, y);
  if (!h) return;

  // Razor: cut what's under the pointer, there (on the playhead if it's close).
  if (SQ.tool === "razor") {
    if (ev.shiftKey) {
      const { t } = sqRazorAt(x, null);
      if (!sqEdit(() => sqRazorAll(t))) sqFlash("Nothing to cut there.");
      return;
    }
    if (!sqCuttable(h)) return;
    const { t } = sqRazorAt(x, h);
    const ok = sqEdit(() => (h.kind === "piece" ? sqSplitPiece(t)
      : h.kind === "text" ? sqSplitText(h.item, t)
      : h.kind === "overlay" ? sqSplitOverlay(h.item, t) : sqSplitMusic(h.item, t)));
    if (!ok) sqFlash("Too close to the end of the clip to cut there.");
    return;
  }

  // Track Select: pick from the pointer on (or back), then a drag moves them.
  if (SQ.tool === "trackFwd" || SQ.tool === "trackBack") {
    const items = sqTrackPick(sqT(x), SQ.tool === "trackBack", ev.shiftKey ? h.lane : null);
    SQ.sel = items.length ? { kind: "group", items } : null;
    sqInspector();
    sqDraw();
    if (items.length) sqGroupDrag(ev, x);
    return;
  }

  // A Selection-tool drag on any clip in Track Select's pick moves them all.
  if (SQ.sel?.kind === "group" && h.part === "body" && !ev.altKey && h.item && sqIsSel(h.kind, h.item.id)) {
    sqGroupDrag(ev, x);
    return;
  }

  // Empty space: deselect and move the playhead (drag to scrub).
  if (h.kind === "empty") {
    SQ.sel = null;
    sqInspector();
    sqSeek(sqT(x));
    sqDraw();
    cv.setPointerCapture(ev.pointerId);
    SQ.drag = { type: "scrub" };
    const onMove = (mv) => sqSeek(sqT(sqPos(mv).x));
    const onUp = () => {
      SQ.drag = null;
      cv.removeEventListener("pointermove", onMove);
      cv.removeEventListener("pointerup", onUp);
    };
    cv.addEventListener("pointermove", onMove);
    cv.addEventListener("pointerup", onUp);
    return;
  }

  // A gap: select it, for Delete to close it. Like clicking a piece, the
  // playhead stays where it is.
  if (h.kind === "gap") {
    SQ.sel = { kind: "gap", id: h.item.id, lane: h.lane.id };
    sqInspector();
    sqDraw();
    return;
  }

  SQ.sel = { kind: h.kind, id: h.item.id };
  // A text or an overlay is edited by eye on the Program monitor, so picking
  // one that isn't under the playhead brings the playhead to its start.
  if ((h.kind === "text" || h.kind === "overlay") && !SQ.playing && !(SQ.t >= h.item.start && SQ.t < h.item.start + h.item.dur)) {
    sqSeek(Math.min(h.item.start, sqDur()));
  }
  sqInspector();
  sqDraw();
  if (h.kind === "intro") return;

  const before = sqSnapshot();
  const orig = JSON.parse(before);
  const x0 = x, y0 = y;
  cv.setPointerCapture(ev.pointerId);
  SQ.drag = { type: h.part };
  // Alt+drag on a clip's body copies it (Premiere's Option-drag; FilmCraft's
  // timeline_option_drag_ui): the original stays, the copy goes where the
  // pointer lets go, by the same rules as a move, and is selected. One undo
  // takes the copy away; Alt+click without moving does nothing.
  const dup = ev.altKey && h.part === "body" && ["piece", "music", "text", "overlay"].includes(h.kind);
  let hd = h;                 // what the drag moves: the copy, once there is one
  if (dup) ev.preventDefault();
  const fps = sqFrame();
  const clipDur = S.meta.dur;
  // Premiere's keys, decided on the press: a plain drag on a piece's end is a
  // regular trim, Ctrl+drag a ripple trim.
  const ripple = ev.ctrlKey || ev.metaKey;
  const tag = ripple ? "Ripple  ·  " : "";

  const onMove = (mv) => {
    const p = sqPos(mv);
    const dt = (p.x - x0) / sqPps();
    if (dup && !SQ.drag.moved) {
      if (Math.abs(p.x - x0) < 4 && Math.abs(p.y - y0) < 4) return;
      SQ.drag.moved = true;
      const list = h.kind === "piece" ? orig.pieces : h.kind === "music" ? orig.music : h.kind === "text" ? orig.texts : orig.overlays;
      const copy = { ...sqClone(list.find((q) => q.id === h.item.id)), id: sqId() };
      if (h.kind !== "piece") {
        // It joins the timeline as it was, so every move starts over with it there.
        list.push(copy);
        sqSetClipList(h.kind, sqClipList(h.kind).concat(sqClone(copy)));
      }
      hd = { ...h, item: copy };
      SQ.sel = { kind: h.kind, id: copy.id };
      cv.style.cursor = "copy";
    }
    if (h.kind === "piece") {
      // A press on a part's middle that hasn't really moved is a click.
      if (h.part === "body" && !SQ.drag.moved) {
        if (Math.abs(p.x - x0) < 4) return;
        SQ.drag.moved = true;
      }
      // Every move starts over from the timeline as it was on the press.
      SQ.pieces = JSON.parse(JSON.stringify(orig.pieces));
      SQ.music = JSON.parse(JSON.stringify(orig.music));
      SQ.texts = JSON.parse(JSON.stringify(orig.texts));
      SQ.overlays = JSON.parse(JSON.stringify(orig.overlays));
      const k = SQ.pieces.findIndex((q) => q.id === h.item.id);
      // A copy isn't one of the parts until sqOverwrite puts it down.
      const o = orig.pieces[k], live = dup ? { ...sqClone(o), id: hd.item.id } : SQ.pieces[k], next = SQ.pieces[k + 1];
      // Timeline time to clip time: a part at 50% uses half a second of the
      // clip per second dragged. `sp` turns one into the other.
      const sp = sqSpeed(o);
      const start = sqStarts()[k], end = start + sqLen(o);
      // An end can go as far as the clip has footage, as in Premiere: parts
      // are separate clips of the same recording and may show the same
      // stretch of it twice (so a part can grow back what a cut took).
      const srcLo = 0, srcHi = clipDur;
      // Snap to everything but the end being dragged (and, in a ripple,
      // what moves along with it; the playhead stays put).
      const pts = sqSnapPoints(null).filter((t) => Math.abs(t - (h.part === "right" ? end : start)) > 1e-6);
      if (h.part === "body") {
        // Move the part (Premiere's default drag: overwrite). It goes where
        // it's dropped, past the end too, and covers what was there; nothing
        // else moves. Snaps by either end, never to its own old ones.
        const own = pts.filter((t) => Math.abs(t - end) > 1e-6);
        let s = Math.max(0, start + dt);
        s += sqSnapShift([s, s + sqLen(o)], null, own);
        s = Math.max(0, s);
        sqOverwrite(live, s);
        sqTip(mv, `${s >= start ? "+" : "-"}${fmtTime(Math.abs(s - start), true)}  ·  starts ${fmtTime(s, true)}`);
      } else if (h.part === "right") {
        // Regular: shortening leaves a gap before the next piece, and
        // lengthening stops at it. Ripple: everything after slides along.
        const hi = ripple || !next ? srcHi : Math.min(srcHi, o.out + sqGap(next) * sp);
        let out = clamp(o.out + dt * sp, o.in + fps, hi);
        out += sp * sqSnapShift([end + (out - o.out) / sp], null, ripple ? [...pts.filter((t) => t < end), SQ.t] : pts);
        out = Math.min(hi, sqFrameSnap(clamp(out, o.in + fps, hi)));
        const d = (out - o.out) / sp;       // on the timeline
        live.out = out;
        if (ripple) sqRippleMusic(end + Math.min(0, d), d);
        else if (next) next.gap = Math.max(0, sqGap(next) - d);
        sqTip(mv, `${tag}${d >= 0 ? "+" : "-"}${fmtTime(Math.abs(d), true)}  ·  ${fmtTime(sqLen(live), true)} long`);
      } else {
        // Regular: the start follows the pointer, leaving a gap behind it or
        // growing into the gap before it. Ripple: the piece keeps its start
        // and everything after it slides.
        const lo = ripple ? srcLo : Math.max(srcLo, o.in - sqGap(o) * sp);
        let inn = clamp(o.in + dt * sp, lo, o.out - fps);
        if (ripple) SQ.snapLine = null;
        else inn += sp * sqSnapShift([start + (inn - o.in) / sp], null, pts);
        inn = clamp(sqFrameSnap(clamp(inn, lo, o.out - fps)), lo, o.out - fps);
        const d = (inn - o.in) / sp;  // > 0 takes time off the head (timeline time)
        live.in = inn;
        if (ripple) sqRippleMusic(start, -d, true);
        else live.gap = Math.max(0, sqGap(o) + d);
        const gap = sqGap(live);
        sqTip(mv, `${tag}${d >= 0 ? "-" : "+"}${fmtTime(Math.abs(d), true)}  ·  ${fmtTime(sqLen(live), true)} long`
          + (!ripple && gap ? `  ·  gap ${fmtTime(gap, true)}` : ""));
      }
    } else if (h.kind === "text") {
      txDragMove(hd, orig, dt, mv);
    } else if (h.kind === "overlay") {
      ovDragMove(hd, orig, dt, mv, p.y);
    } else {
      const o = orig.music.find((q) => q.id === hd.item.id);
      const m = SQ.music.find((q) => q.id === o.id);
      const songDur = o.songDur || SQ.songs.get(o.rel)?.buf?.duration || Infinity;
      if (h.part === "body") {
        const target = sqLaneAt(p.y);
        let lane = target?.kind === "music" ? target.lane : m.lane;
        let start = Math.max(0, o.start + dt);
        start += sqSnapShift([start, start + o.dur], m);
        start = Math.max(0, start);
        if (lane !== o.lane && sqOverlaps(lane, start, o.dur, m)) lane = m.lane;
        m.lane = lane;
        m.gain = sqGainOnLane(o, lane);
        m.start = sqFitStart(lane, start, o.dur, m);
        sqTip(mv, fmtTime(m.start, true));
      } else if (h.part === "left") {
        const prevEnd = Math.max(0, ...SQ.music.filter((q) => q.lane === o.lane && q !== m && q.start + q.dur <= o.start + 1e-6).map((q) => q.start + q.dur));
        let d = clamp(dt, Math.max(-o.in, prevEnd - o.start), o.dur - SQ_MIN_MUSIC);
        d += sqSnapShift([o.start + d], m);
        d = clamp(d, Math.max(-o.in, prevEnd - o.start), o.dur - SQ_MIN_MUSIC);
        m.start = o.start + d;
        m.in = o.in + d;
        m.dur = o.dur - d;
        m.fadeIn = Math.min(o.fadeIn, m.dur - m.fadeOut);
        sqTip(mv, `starts ${fmtTime(m.start, true)} · ${fmtTime(m.dur, true)} long`);
      } else if (h.part === "right") {
        const nextStart = Math.min(Infinity, ...SQ.music.filter((q) => q.lane === o.lane && q !== m && q.start >= o.start + o.dur - 1e-6).map((q) => q.start));
        const hi = Math.min(songDur - o.in, nextStart - o.start);
        let dur = clamp(o.dur + dt, SQ_MIN_MUSIC, hi);
        dur += sqSnapShift([o.start + dur], m);
        dur = clamp(dur, SQ_MIN_MUSIC, hi);
        m.dur = dur;
        m.fadeOut = Math.min(o.fadeOut, m.dur - m.fadeIn);
        sqTip(mv, `${fmtTime(m.dur, true)} long` + (dur >= songDur - o.in - 0.01 ? " (end of the song)" : ""));
      } else if (h.part === "gain") {
        const L = sqLane(`m${o.lane}`);
        const frac = clamp((p.y - L.y - 5) / (L.h - 10), 0, 1);
        const db = sqFracDb(1 - frac);
        m.gain = sqGain(db);
        sqTip(mv, sqFmtDb(m.gain));
      } else if (h.part === "fadeIn") {
        m.fadeIn = clamp(sqT(p.x) - o.start, 0, o.dur - o.fadeOut);
        sqTip(mv, `fade in ${m.fadeIn.toFixed(2)} s`);
      } else if (h.part === "fadeOut") {
        m.fadeOut = clamp(o.start + o.dur - sqT(p.x), 0, o.dur - o.fadeIn);
        sqTip(mv, `fade out ${m.fadeOut.toFixed(2)} s`);
      }
    }
    sqDraw();
    sqInspector(true);
  };
  const onUp = (up) => {
    if (dup) cv.style.cursor = sqToolCursor();
    SQ.drag = null;
    SQ.snapLine = null;
    sqTip(up, null);
    cv.removeEventListener("pointermove", onMove);
    cv.removeEventListener("pointerup", onUp);
    cv.removeEventListener("lostpointercapture", onUp);
    const dragged = h.part === "gain" && SQ.music.find((q) => q.id === h.item.id);
    if (dragged && !sqTrack(dragged.lane).match) {
      sqLastDb = sqDb(dragged.gain);
      try { localStorage.setItem("live.musicDb", String(sqLastDb)); } catch {}
    }
    if (!sqCommit(before)) sqDraw();
  };
  cv.addEventListener("pointermove", onMove);
  cv.addEventListener("pointerup", onUp);
  cv.addEventListener("lostpointercapture", onUp);
});

// The ruler: click or drag to move the playhead.
$("sqRuler").addEventListener("pointerdown", (ev) => {
  if (!SQ.on || ev.button !== 0) return;
  const ru = $("sqRuler");
  ru.setPointerCapture(ev.pointerId);
  const at = (e) => sqT(e.clientX - ru.getBoundingClientRect().left);
  sqSeek(at(ev));
  const onMove = (mv) => sqSeek(at(mv));
  const onUp = () => {
    ru.removeEventListener("pointermove", onMove);
    ru.removeEventListener("pointerup", onUp);
  };
  ru.addEventListener("pointermove", onMove);
  ru.addEventListener("pointerup", onUp);
});

/* Songs dragged in from the library. The drop lands where the dashed box
   showed: on the lane under the pointer, at the snapped time. */
function sqDropTarget(ev) {
  const { x, y } = sqPos(ev);
  const L = sqLaneAt(y);
  const song = SQ.lib?.songs.find((s) => s.rel === SQ.dragSong);
  if (!song) return null;
  // Off the music and SFX tracks, a sound effect heads for SFX 1, a song for Music 1.
  const lane = L?.kind === "music" ? L.lane : song.rel.startsWith("@sfx/") ? 2 : 0;
  let start = Math.max(0, sqT(x));
  start = Math.max(0, start + sqSnapShift([start], null));
  const room = sqDur() - start;
  const dur = room > 1 ? Math.min(song.dur || 30, room) : (song.dur || 30);
  return { song, lane, start, dur };
}

const sqWrap = $("sqTracksWrap");
sqWrap.addEventListener("dragover", (ev) => {
  if (SQ.on && !SQ.dragSong && ovHasFiles(ev)) return ovFileDragOver(ev);
  if (!SQ.on || !SQ.dragSong) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "copy";
  const d = sqDropTarget(ev);
  SQ.ghost = d && { lane: d.lane, start: d.start, dur: d.dur };
  sqDraw();
});
sqWrap.addEventListener("dragleave", (ev) => {
  if (sqWrap.contains(ev.relatedTarget)) return;
  SQ.ghost = SQ.snapLine = null;
  sqDraw();
});
sqWrap.addEventListener("drop", (ev) => {
  if (SQ.on && !SQ.dragSong && ovHasFiles(ev)) return ovFileDrop(ev);
  if (!SQ.on || !SQ.dragSong) return;
  ev.preventDefault();
  const d = sqDropTarget(ev);
  SQ.ghost = SQ.snapLine = null;
  SQ.dragSong = null;
  if (d) sqPlaceSong(d.song, d.lane, d.start);
  else sqDraw();
});

/* ================= the inspector (selected clip) ================= */

function sqInspector(live) {
  const box = $("sqInspector");
  const item = sqFind();
  if (live && SQ.drag) {
    // Mid-drag: only refresh the numbers, never rebuild the inputs.
    if (SQ.sel?.kind === "music" && item) {
      const v = $("sqInVol");
      if (v) { v.value = sqVolPos(item.gain); $("sqInVolLbl").textContent = sqFmtDb(item.gain); }
      if ($("sqInFi")) $("sqInFi").value = item.fadeIn.toFixed(2);
      if ($("sqInFo")) $("sqInFo").value = item.fadeOut.toFixed(2);
    }
    return;
  }
  // The text already shown just updates (text.js says why).
  if (SQ.sel?.kind === "text" && item && txRefreshInspector(item)) return;
  txFlush();
  box.innerHTML = "";
  sqHeadsState();
  seqSyncLook();                // the look panel follows the selection
  ovSyncSrc();                  // so does the Source panel's box, for an overlay
  const add = (html) => { box.insertAdjacentHTML("beforeend", html); };
  // Nothing selected: the strip stays empty (the keys are in the line under the tracks).
  if (!item) return;
  if (SQ.sel.kind === "group") {
    const n = item.length;
    add(`<span class="sq-in-name" style="--c:#e0e4ec">${n} clip${n === 1 ? "" : "s"} selected</span>
      <span class="dim">Drag any of them to move them all. Delete takes them out.</span>`);
    return;
  }
  if (SQ.sel.kind === "text") {
    add(txInspectorHtml(item));
    $("sqInDel").addEventListener("click", sqDeleteSelected);
    txBindInspector(item);
    return;
  }
  if (SQ.sel.kind === "overlay") {
    add(ovInspectorHtml(item));
    $("sqInDel").addEventListener("click", sqDeleteSelected);
    ovBindInspector(item);
    return;
  }
  if (SQ.sel.kind === "piece") {
    const k = SQ.pieces.indexOf(item);
    const pct = Math.round(sqSpeed(item) * 1000) / 10;
    add(`<span class="sq-in-name" style="--c:${SQ_COLOR.video}">Video, part ${k + 1} of ${SQ.pieces.length}</span>
      <span class="dim">${fmtTime(sqLen(item), true)} long · ${fmtTime(item.in, true)} to ${fmtTime(item.out, true)} in the clip</span>
      <label class="sq-in-num">Speed <input type="number" id="sqInSpeed" min="${SQ_SPEED_MIN * 100}" max="${SQ_SPEED_MAX * 100}"
        step="5" value="${pct}"> %</label>
      <span class="sq-in-speeds">${SQ_SPEED_PICKS.map((v) =>
        `<button class="btn ghost small${Math.abs(v - pct) < 0.05 ? " active" : ""}" data-speed="${v}">${v}%</button>`).join("")}</span>
      <span class="dim">Ctrl+R. Under 100% slows it down, over speeds it up; what comes after moves along. The sound changes pitch with it.</span>
      ${S.format === "vertical" ? `<span class="dim">Look: ${sqLookName(item.look)} (set it in the panel beside the Program monitor)</span>` : ""}
      <span class="dim">Drag it to move it (it covers what it's dropped on). Drag its ends to trim, as far as the clip goes; Ctrl+drag ripples. To slow down just a moment, cut (C) at both ends of it first.</span>
      <button class="btn ghost small" id="sqInDel">Delete (leaves a gap)</button>
      <button class="btn ghost small sq-in-ripple" id="sqInRipple">Ripple delete (Shift+Delete)</button>`);
    $("sqInRipple").addEventListener("click", () => sqDeleteSelected(true));
    const box = $("sqInSpeed");
    const apply = (v) => { sqSetSpeed(item, Number(v) / 100); };
    box.addEventListener("change", () => { apply(box.value); box.blur(); });
    box.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); box.blur(); }
      // Ctrl+R again while typing: stay here rather than reload the page.
      else if ((ev.ctrlKey || ev.metaKey) && (ev.key === "r" || ev.key === "R")) { ev.preventDefault(); box.select(); }
    });
    // On press, not click: a typed speed applies when its box loses focus,
    // which rebuilds this panel under the button before a click could land.
    document.querySelectorAll("[data-speed]").forEach((b) =>
      b.addEventListener("pointerdown", (ev) => { ev.preventDefault(); apply(b.dataset.speed); }));
  } else if (SQ.sel.kind === "gap") {
    const k = SQ.pieces.indexOf(item), s = sqStarts()[k];
    add(`<span class="sq-in-name" style="--c:#e0e4ec">Gap</span>
      <span class="dim">${fmtTime(sqGap(item), true)} of black and silence · ${fmtTime(s - sqGap(item), true)} to ${fmtTime(s, true)}</span>
      <button class="btn ghost small" id="sqInDel">Close the gap (Delete)</button>`);
  } else if (SQ.sel.kind === "intro") {
    add(`<span class="sq-in-name" style="--c:${SQ_COLOR.intro}">AirKirbyLIVE intro</span>
      <span class="dim">${sqIntroDur().toFixed(1)} s over the start</span>
      <label class="sq-in-vol">Volume <input type="range" id="sqInVol" min="0" max="1000" step="1"
        value="${sqVolPos(SQ.intro.gain)}"><span id="sqInVolLbl">${sqFmtDb(SQ.intro.gain)}</span></label>
      <button class="btn ghost small" id="sqInDel">Turn off</button>`);
  } else if (SQ.sel.kind === "track") {
    add(`<span class="sq-in-name" style="--c:${sqLaneColor(SQ.sel.lane)}">${sqLaneName(SQ.sel.lane)} track</span>
      <label class="loop-toggle"><input type="checkbox" id="sqInMatch"${item.match ? " checked" : ""}> Match loudness</label>
      <label class="sq-in-vol">Level <input type="range" id="sqInLevel" min="${SQ_LEVEL_MIN}" max="${SQ_LEVEL_MAX}" step="0.5"
        value="${item.target}"${item.match ? "" : " disabled"}><span id="sqInLevelLbl">${item.target.toFixed(1)} LUFS</span></label>
      <span class="dim">${item.match ? "Every song on this track plays at this level. A song's volume line turns it up or down from there."
        : "Songs play at their own volume lines."}</span>`);
    const bad = item.match ? SQ.music.filter((m) => m.lane === SQ.sel.lane && SQ.songs.get(m.rel)?.lufs === null).length : 0;
    if (bad) add(`<span class="sq-in-warn">${bad} song${bad === 1 ? "" : "s"} on this track couldn't be measured, so ${bad === 1 ? "it plays" : "they play"} unmatched</span>`);
  } else {
    const song = SQ.songs.get(item.rel), tr = sqTrack(item.lane);
    const note = !tr.match ? "" : song?.lufs === undefined ? "Measuring its loudness…"
      : song.lufs === null ? "Couldn't measure its loudness, so it plays unmatched"
      : `Matched to ${tr.target} LUFS (the song is ${song.lufs.toFixed(1)}) · 0 dB is the track's level`;
    add(`<span class="sq-in-name" style="--c:${sqLaneColor(item.lane)}" title="${escapeHtml(item.rel)}">${escapeHtml(item.name)}</span>
      <label class="sq-in-vol">Volume <input type="range" id="sqInVol" min="0" max="1000" step="1"
        value="${sqVolPos(item.gain)}"><span id="sqInVolLbl">${sqFmtDb(item.gain)}</span></label>
      <label class="sq-in-num">Fade in <input type="number" id="sqInFi" min="0" step="0.1" value="${item.fadeIn.toFixed(2)}"> s</label>
      <label class="sq-in-num">Fade out <input type="number" id="sqInFo" min="0" step="0.1" value="${item.fadeOut.toFixed(2)}"> s</label>
      <span class="dim">${fmtTime(item.start, true)} to ${fmtTime(item.start + item.dur, true)}</span>
      ${note ? `<span class="dim">${note}</span>` : ""}
      <button class="btn ghost small" id="sqInDel">Delete</button>`);
  }
  $("sqInDel")?.addEventListener("click", sqDeleteSelected);

  const match = $("sqInMatch");
  if (match) {
    match.addEventListener("change", () => { sqEdit(() => sqSetMatch(SQ.sel.lane, match.checked)); match.blur(); });
    const lvl = $("sqInLevel");
    lvl.addEventListener("input", () => {
      if (!SQ.inspBefore) SQ.inspBefore = sqSnapshot();
      item.target = Number(lvl.value);
      $("sqInLevelLbl").textContent = item.target.toFixed(1) + " LUFS";
      sqHeadsState();
      sqDraw();
    });
    lvl.addEventListener("change", () => {
      const b = SQ.inspBefore;
      SQ.inspBefore = null;
      lvl.blur();
      if (b) sqCommit(b);
    });
  }

  const vol = $("sqInVol");
  if (vol) {
    vol.addEventListener("input", () => {
      if (!SQ.inspBefore) SQ.inspBefore = sqSnapshot();
      const g = sqGain(sqPosDb(vol.value));
      const target = SQ.sel.kind === "intro" ? SQ.intro : sqFind();
      if (!target) return;
      target.gain = g;
      $("sqInVolLbl").textContent = sqFmtDb(g);
      sqDraw();
    });
    vol.addEventListener("change", () => {
      const lane = sqFind()?.lane;
      if (SQ.sel?.kind === "music" && !sqTrack(lane).match) {
        if (sqIsSfxLane(lane)) {
          sqLastSfxDb = sqPosDb(vol.value);
          try { localStorage.setItem("live.sfxDb", String(sqLastSfxDb)); } catch {}
        } else {
          sqLastDb = sqPosDb(vol.value);
          try { localStorage.setItem("live.musicDb", String(sqLastDb)); } catch {}
        }
      }
      const b = SQ.inspBefore;
      SQ.inspBefore = null;
      vol.blur();
      if (b) sqCommit(b);
    });
  }
  for (const [id, key] of [["sqInFi", "fadeIn"], ["sqInFo", "fadeOut"]]) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener("change", () => {
      const m = sqFind();
      if (!m) return;
      const other = key === "fadeIn" ? m.fadeOut : m.fadeIn;
      const v = clamp(Number(el.value) || 0, 0, Math.max(0, m.dur - other));
      sqEdit(() => { m[key] = v; });
    });
    el.addEventListener("keydown", (e) => { if (e.key === "Enter") el.blur(); });
  }
}

/* ================= the music library ================= */

const sqLibSfx = () => SQ.libKind === "sfx";
const sqLibWord = () => (sqLibSfx() ? "sound effects library" : "music library");

async function sqLoadLibrary(force) {
  const list = $("musicList");
  sqLibTabs();
  if (!SQ.lib || force) {
    const kind = SQ.libKind;
    list.innerHTML = `<div class="empty">Reading the ${sqLibWord()}…</div>`;
    let lib;
    try {
      lib = await api("/api/music" + (kind === "sfx" ? "?lib=sfx" : ""));
    } catch (e) {
      if (kind !== SQ.libKind) return;
      list.innerHTML = "";
      list.append(Object.assign(document.createElement("div"), { className: "error", textContent: `Couldn't read the ${sqLibWord()}: ` + e.message }));
      return;
    }
    if (kind !== SQ.libKind) { (SQ.libStash[kind] ||= sqLibBlank()).lib = lib; return; }   // switched tabs meanwhile
    // A server from before sound effects answers every library with the music.
    if (kind === "sfx" && lib.exists && lib.kind !== "sfx") {
      list.innerHTML = `<div class="empty">Restart Content Core to load the sound effects (close it and open the shortcut again).</div>`;
      return;
    }
    SQ.lib = lib;
  }
  if (!SQ.on) return;
  sqLibTabs();
  sqRenderFolders();
  sqRenderLibrary();
}

/* The panel group: Music and Sound effects tabs. Each tab keeps its own
   library, folder, tag and filters while the other one shows. */
const SQ_LIB_KEYS = ["lib", "libFolder", "libTag", "libMood", "libEnergy", "libTagsAll"];
const sqLibBlank = () => ({ lib: null, libFolder: "", libTag: "", libMood: "", libEnergy: "", libTagsAll: false, q: "" });

function sqLibTabs() {
  for (const b of document.querySelectorAll("#musicPanel .lib-tab")) b.setAttribute("aria-selected", String(b.dataset.lib === SQ.libKind));
  $("musicSearch").placeholder = sqLibSfx() ? "Search sound effects" : "Search songs";
  $("musicSearch").setAttribute("aria-label", $("musicSearch").placeholder);
  $("musicPanel").classList.toggle("lib-sfx", sqLibSfx());
}

function sqSwitchLib(kind) {
  if (kind === SQ.libKind) return;
  sqStopPreview();
  SQ.libStash[SQ.libKind] = { ...Object.fromEntries(SQ_LIB_KEYS.map((k) => [k, SQ[k]])), q: $("musicSearch").value };
  const o = SQ.libStash[kind] || sqLibBlank();
  for (const k of SQ_LIB_KEYS) SQ[k] = o[k];
  $("musicSearch").value = o.q || "";
  SQ.libKind = kind;
  SQ.retagRel = null;
  try { localStorage.setItem("live.libTab", kind); } catch {}
  $("musicFolders").innerHTML = "";
  sqLoadLibrary();
}

try { if (localStorage.getItem("live.libTab") === "sfx") SQ.libKind = "sfx"; } catch {}
document.querySelectorAll("#musicPanel .lib-tab").forEach((b) => b.addEventListener("click", () => { b.blur(); if (SQ.on) sqSwitchLib(b.dataset.lib); }));

function sqRenderFolders() {
  const box = $("musicFolders");
  box.innerHTML = "";
  const lib = SQ.lib;
  if (!lib?.exists) return;
  const chip = (label, value) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mk-chip";
    b.textContent = label;
    b.style.setProperty("--tc", sqLibSfx() ? SQ_COLOR.sfx : SQ_COLOR.music);
    b.setAttribute("aria-pressed", String(SQ.libFolder === value));
    b.addEventListener("click", () => { SQ.libFolder = value; sqRenderFolders(); sqRenderLibrary(); });
    box.append(b);
  };
  chip("All", "");
  // Top-level folders only; each one's subfolders come along with it.
  for (const f of new Set(lib.folders.map((f) => f.split("/")[0]))) chip(f, f);
  // Tags (the songs' Genre field) cut across folders. Clicking the picked one
  // again lets go of it; a folder and a tag can be picked together. His own
  // tags always show; Epidemic Sound's genres fold behind a button.
  const allTags = lib.tags || [];
  const esTags = allTags.filter((t) => !t.mine);
  let tags = SQ.libTagsAll ? allTags : allTags.filter((t) => t.mine);
  if (SQ.libTag && !tags.some((t) => t.tag.toLowerCase() === SQ.libTag.toLowerCase()))
    tags = [...tags, ...allTags.filter((t) => t.tag.toLowerCase() === SQ.libTag.toLowerCase())];
  for (const { tag, count, mine } of tags) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mk-chip song-tag-chip" + (mine ? "" : " es");
    b.textContent = `#${tag}`;
    b.title = `${count} song${count === 1 ? "" : "s"}`;
    b.setAttribute("aria-pressed", String(SQ.libTag.toLowerCase() === tag.toLowerCase()));
    b.addEventListener("click", () => {
      SQ.libTag = SQ.libTag.toLowerCase() === tag.toLowerCase() ? "" : tag;
      sqRenderFolders(); sqRenderLibrary();
    });
    box.append(b);
  }
  if (esTags.length) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "mk-chip song-tag-more";
    more.textContent = SQ.libTagsAll ? "Hide Epidemic genres" : `+ ${esTags.length} Epidemic genres`;
    more.addEventListener("click", () => { SQ.libTagsAll = !SQ.libTagsAll; sqRenderFolders(); });
    box.append(more);
  }
  // Epidemic Sound's moods and energy, read from the files (never written).
  const moods = lib.moods || [], energies = lib.energies || [];
  if (moods.length || energies.length) {
    const row = document.createElement("div");
    row.className = "song-filters";
    const pick = (label, items, value, set) => {
      const sel = document.createElement("select");
      sel.setAttribute("aria-label", label);
      sel.append(new Option(`Any ${label.toLowerCase()}`, ""));
      for (const [v, t] of items) sel.append(new Option(t, v, false, v === value));
      sel.addEventListener("change", () => { set(sel.value); sqRenderLibrary(); });
      row.append(sel);
    };
    if (moods.length) pick("Mood", moods.map((m) => [m.tag, `${m.tag} (${m.count})`]), SQ.libMood, (v) => { SQ.libMood = v; });
    if (energies.length) pick("Energy", energies.map((e) => [e, `${e} energy`]), SQ.libEnergy, (v) => { SQ.libEnergy = v; });
    box.append(row);
  }
}

/* Retag a song: its tags are its Genre field (what Explorer shows in
   Properties > Details), so nothing is renamed and edits keep their songs. */
async function sqRetag(s, text) {
  const tags = String(text || "").split(/[,;]+/).map((t) => t.trim().replace(/^#/, "")).filter(Boolean);
  SQ.retagRel = null;
  try {
    await post("/api/music/tags", { rel: s.rel, tags });
  } catch (e) {
    sqFlash("Couldn't change the tags: " + e.message);
    sqRenderLibrary();
    return;
  }
  await sqLoadLibrary(true);
}

function sqRenderLibrary() {
  const list = $("musicList");
  const lib = SQ.lib;
  list.innerHTML = "";
  if (!lib?.exists) {
    list.innerHTML = `<div class="empty"></div>`;
    list.firstChild.textContent = `No ${sqLibSfx() ? "sound effects" : "music"} folder at ${lib?.root || "the configured path"}. Pick one in Settings.`;
    $(sqLibSfx() ? "sfxCount" : "musicCount").textContent = "";
    return;
  }
  const q = $("musicSearch").value.trim().toLowerCase();
  const tag = SQ.libTag.toLowerCase(), mood = SQ.libMood.toLowerCase();
  const has = (list, v) => (list || []).some((t) => t.toLowerCase() === v);
  const mineTags = new Set((lib.tags || []).filter((t) => t.mine).map((t) => t.tag.toLowerCase()));
  const songs = lib.songs.filter((s) =>
    (!SQ.libFolder || s.folder === SQ.libFolder || s.folder.startsWith(SQ.libFolder + "/"))
    && (!tag || has(s.tags, tag)) && (!mood || has(s.moods, mood))
    && (!SQ.libEnergy || s.energy === SQ.libEnergy)
    && (!q || s.name.toLowerCase().includes(q) || s.folder.toLowerCase().includes(q)
        || [...(s.tags || []), ...(s.moods || [])].some((t) => t.toLowerCase().includes(q))));
  $(sqLibSfx() ? "sfxCount" : "musicCount").textContent = String(lib.songs.length);
  if (!songs.length) {
    list.innerHTML = `<div class="empty">No ${sqLibSfx() ? "sound effects" : "songs"} match.</div>`;
    return;
  }
  const lanes = sqLibSfx() ? "SFX 1 or SFX 2" : "Music 1 or Music 2", home = sqLibSfx() ? 2 : 0;
  for (const s of songs) {
    const row = document.createElement("div");
    row.className = "song-row" + (SQ.previewRel === s.rel ? " playing" : "");
    row.draggable = true;
    row.title = `${s.rel.replace(/^@sfx\//, "")}\nDrag onto ${lanes}, or + to drop it at the playhead`;
    const play = document.createElement("button");
    play.className = "song-play";
    play.setAttribute("aria-label", SQ.previewRel === s.rel ? `Stop ${s.name}` : `Listen to ${s.name}`);
    play.innerHTML = SQ.previewRel === s.rel
      ? '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg>';
    play.addEventListener("click", () => sqPreview(s));
    const name = document.createElement("div");
    name.className = "song-name";
    if (SQ.retagRel === s.rel) {
      // Typing tags: "TikTok, Memes". Enter saves, Esc or clicking away doesn't.
      row.draggable = false;
      const inp = Object.assign(document.createElement("input"), {
        type: "text", className: "song-retag", value: (s.tags || []).join(", "),
        placeholder: "TikTok, Memes", spellcheck: false,
      });
      inp.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") sqRetag(s, inp.value);
        if (e.key === "Escape") { SQ.retagRel = null; sqRenderLibrary(); }
      });
      inp.addEventListener("blur", () => { if (SQ.retagRel === s.rel) { SQ.retagRel = null; sqRenderLibrary(); } });
      name.append(Object.assign(document.createElement("small"), { textContent: s.name }), inp);
      setTimeout(() => inp.focus(), 0);
    } else {
      name.textContent = s.name;
      for (const t of s.tags || []) name.append(Object.assign(document.createElement("span"), {
        className: "song-tag" + (mineTags.has(t.toLowerCase()) ? "" : " es"), textContent: `#${t}` }));
      // Second line: where it is, then Epidemic's moods, energy and tempo.
      const sub = [s.folder && !SQ.libFolder ? s.folder : "", (s.moods || []).join(", "),
        s.energy ? `${s.energy} energy` : "", s.bpm ? `${s.bpm} BPM` : ""].filter(Boolean).join(" \u00b7 ");
      if (sub) name.append(Object.assign(document.createElement("small"), { textContent: sub }));
    }
    const dur = document.createElement("span");
    dur.className = "song-dur dim";
    dur.textContent = s.dur ? fmtTime(s.dur) : "";
    const addBtn = document.createElement("button");
    addBtn.className = "btn ghost small song-add";
    addBtn.textContent = "+";
    addBtn.setAttribute("aria-label", `Add ${s.name} at the playhead`);
    addBtn.addEventListener("click", () => sqPlaceSong(s, home, SQ.t));
    const tagBtn = document.createElement("button");
    tagBtn.className = "btn ghost small song-tag-btn";
    tagBtn.textContent = "#";
    tagBtn.title = "Tags (saved in the song's Genre, so Explorer shows them in Properties > Details)";
    tagBtn.setAttribute("aria-label", `Tags for ${s.name}`);
    tagBtn.addEventListener("mousedown", (e) => e.preventDefault());   // keep an open tag box from blurring first
    tagBtn.addEventListener("click", () => { SQ.retagRel = SQ.retagRel === s.rel ? null : s.rel; sqRenderLibrary(); });
    row.append(play, name, dur, tagBtn, addBtn);
    row.addEventListener("dragstart", (ev) => {
      SQ.dragSong = s.rel;
      ev.dataTransfer.setData("text/plain", s.name);
      ev.dataTransfer.effectAllowed = "copy";
    });
    row.addEventListener("dragend", () => {
      SQ.dragSong = null;
      if (SQ.ghost) { SQ.ghost = SQ.snapLine = null; sqDraw(); }
    });
    list.append(row);
  }
}

$("musicSearch").addEventListener("input", () => { if (SQ.on) sqRenderLibrary(); });
$("musicSearch").addEventListener("keydown", (e) => { if (e.key === "Escape") e.target.blur(); });
$("musicRefresh").addEventListener("click", () => { if (SQ.on) sqLoadLibrary(true); });

// Listening in the library is its own little player, so the timeline's
// playback and a song being auditioned never talk over each other.
function sqPreview(song) {
  if (SQ.previewRel === song.rel) { sqStopPreview(); return; }
  sqStopPreview();
  sqPause();
  const a = new Audio(`/api/music/file?rel=${encodeURIComponent(song.rel)}`);
  a.volume = Math.min(1, volGain());
  a.addEventListener("ended", sqStopPreview);
  a.play().catch((e) => sqFlash("Couldn't play it: " + e.message));
  SQ.preview = a;
  SQ.previewRel = song.rel;
  sqRenderLibrary();
}

function sqStopPreview() {
  if (!SQ.preview) return;
  SQ.preview.pause();
  SQ.preview.removeAttribute("src");
  SQ.preview = null;
  SQ.previewRel = null;
  if (SQ.on) sqRenderLibrary();
}

/* ================= toolbar, keys ================= */

function sqSetTool(tool) {
  SQ.tool = tool;
  document.querySelectorAll(".sq-tool[data-tool]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tool === tool)));
  $("sqCanvas").style.cursor = sqToolCursor();
  if (tool !== "razor") sqRazorHide();
}

// The tools column: the tools take data-tool; Add text and Add overlay act at once.
document.querySelectorAll(".sq-tool[data-tool]").forEach((b) => b.addEventListener("click", () => { sqSetTool(b.dataset.tool); b.blur(); }));
$("sqPlay").addEventListener("click", (e) => { e.currentTarget.blur(); sqToggle(); });
$("sqZoomIn").addEventListener("click", () => sqZoom(0.5));
$("sqZoomOut").addEventListener("click", () => sqZoom(2));
$("sqZoomFit").addEventListener("click", sqFit);
$("sqSnap").addEventListener("change", (e) => {
  SQ.snap = e.target.checked;
  try { localStorage.setItem("live.snap", SQ.snap ? "1" : "0"); } catch {}
  e.target.blur();
});
$("sqIntro").addEventListener("change", (e) => {
  e.target.blur();
  sqEdit(() => { SQ.intro.on = e.target.checked; if (!SQ.intro.on && SQ.sel?.kind === "intro") SQ.sel = null; });
});
$("liveName").addEventListener("input", () => { if (SQ.on) sqSave(); });
$("liveName").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });

// Previous / next place something starts or ends (Premiere's up and down).
function sqEditPoints() {
  const pts = new Set([0, sqDur()]);
  for (const s of sqPieceEdges()) pts.add(s);
  if (SQ.intro.on) pts.add(Math.min(sqIntroDur(), sqDur()));
  for (const m of SQ.music) { pts.add(m.start); pts.add(m.start + m.dur); }
  for (const t of [...SQ.texts, ...SQ.overlays]) { pts.add(t.start); pts.add(t.start + t.dur); }
  return [...pts].filter((t) => t <= sqDur() + 1e-6).sort((a, b) => a - b);
}

function sqJump(dir) {
  const pts = sqEditPoints();
  const t = dir > 0 ? pts.find((p) => p > SQ.t + 1e-3) : [...pts].reverse().find((p) => p < SQ.t - 1e-3);
  if (t !== undefined) { sqSeek(t); sqEnsureVisible(t); }
}

function sqEnsureVisible(t) {
  const span = SQ.view.end - SQ.view.start;
  if (t < SQ.view.start || t > SQ.view.end) { sqSetView(t - span * 0.3, t - span * 0.3 + span); sqDraw(); }
}

function sqStep(frames) {
  if (SQ.playing) sqPause();
  sqSeek(SQ.t + frames * sqFrame());
  sqEnsureVisible(SQ.t);
}

/* Premiere's keys where it has one: V selection, A / Shift+A track select
   forward / backward, C razor, Ctrl+K add edit,
   Delete, S snapping, arrows step frames, up/down jump between edits, = and
   - zoom, backslash fits the sequence. */
document.addEventListener("keydown", (ev) => {
  if (!SQ.on || !editorShown() || E.mode !== "live") return;
  if (typingIn(document.activeElement)) return;
  if (!$("audioModal").hidden || !$("settingsModal").hidden || !$("speedModal").hidden) return;
  const k = ev.key, ctrl = ev.ctrlKey || ev.metaKey;
  let done = true;
  if (k === " ") sqToggle();
  else if (ctrl && (k === "k" || k === "K")) sqCutAtPlayhead();
  else if (ctrl && !ev.shiftKey && (k === "r" || k === "R")) sqSpeedKey();
  else if (ctrl && !ev.shiftKey && (k === "z" || k === "Z")) sqUndo();
  else if (ctrl && !ev.shiftKey && (k === "c" || k === "C")) sqCopy(false);
  else if (ctrl && !ev.shiftKey && (k === "x" || k === "X")) sqCopy(true);
  else if (ctrl && (k === "v" || k === "V")) sqPaste(undefined, ev.shiftKey);
  else if (ctrl && ((ev.shiftKey && (k === "z" || k === "Z")) || k === "y" || k === "Y")) sqRedo();
  else if (ctrl || ev.altKey) done = false;
  else if (k === "v" || k === "V") sqSetTool("select");
  else if (k === "a" || k === "A") sqSetTool(ev.shiftKey ? "trackBack" : "trackFwd");
  else if (k === "c" || k === "C") sqSetTool("razor");
  else if (k === "t" || k === "T") txAdd();
  else if (k === "s" || k === "S") {
    SQ.snap = !SQ.snap;
    $("sqSnap").checked = SQ.snap;
    try { localStorage.setItem("live.snap", SQ.snap ? "1" : "0"); } catch {}
    sqFlash(SQ.snap ? "Snapping on" : "Snapping off");
  }
  else if (k === "Delete" || k === "Backspace") sqDeleteSelected(ev.shiftKey);
  else if (k === "ArrowLeft") sqStep(ev.shiftKey ? -5 : -1);
  else if (k === "ArrowRight") sqStep(ev.shiftKey ? 5 : 1);
  else if (k === "ArrowUp") sqJump(-1);
  else if (k === "ArrowDown") sqJump(1);
  else if (k === "Home") { sqSeek(0); sqEnsureVisible(0); }
  else if (k === "End") { sqSeek(sqDur()); sqEnsureVisible(sqDur()); }
  else if (k === "=" || k === "+") sqZoom(0.5);
  else if (k === "-" || k === "_") sqZoom(2);
  else if (k === "\\") sqFit();
  else if (k === "Escape") { SQ.sel = null; sqInspector(); sqDraw(); }
  else done = false;
  if (done) {
    ev.preventDefault();
    if (document.activeElement?.tagName === "BUTTON") document.activeElement.blur();
  }
});

window.addEventListener("resize", () => { if (SQ.on) sqDraw(); });

/* ================= export ================= */

function sqSummary() {
  if (!SQ.on) return;
  const cuts = SQ.pieces.length - 1;
  const gaps = SQ.pieces.filter((p) => sqGap(p)).length;
  const tracks = E.tracks.map((t, i) => (t.enabled ? trackLabel(i) : null)).filter(Boolean);
  $("liveSummary").innerHTML = [
    `${outW()}x${outHpx()} · ${fmtTime(sqDur(), true)} long`,
    cuts ? `${cuts} cut${cuts === 1 ? "" : "s"}` : "no cuts",
    ...(gaps ? [`${gaps} gap${gaps === 1 ? "" : "s"} (black)`] : []),
    ...(S.format === "vertical" ? [] : [SQ.intro.on && SQ.introInfo?.exists ? "intro on" : "no intro"]),
    SQ.music.length ? `${SQ.music.length} song${SQ.music.length === 1 ? "" : "s"}` : "no music",
    ...(SQ.texts.length ? [`${SQ.texts.length} text${SQ.texts.length === 1 ? "" : "s"}`] : []),
    ...(SQ.overlays.length ? [`${SQ.overlays.length} overlay${SQ.overlays.length === 1 ? "" : "s"}`] : []),
  ].join(" · ") + `<br>Clip audio: ${tracks.length ? tracks.map(escapeHtml).join(", ") : "none"}`;
}

$("liveExportBtn").addEventListener("click", async () => {
  if (!SQ.on || SQ.exporting) return;
  SQ.exporting = true;
  const btn = $("liveExportBtn");
  btn.disabled = true;
  $("liveQueueAdd").disabled = $("liveQueueRun").disabled = true;
  $("liveDone").hidden = $("liveError").hidden = true;
  $("liveProgress").hidden = false;
  $("liveFill").style.width = "0%";
  $("livePct").textContent = "0%";
  if (SQ.lookBefore) sqLookCommit();
  txFlush();
  await sqSaveNow();
  try {
    // Matched songs need their loudness before their volumes are final.
    await Promise.all(SQ.music.map((m) => SQ.songs.get(m.rel)?.lufsP));
    await txReady();                        // text is drawn in TikTok Sans
    const res = await post("/api/live/export", {
      session_id: S.sessionId,
      name: $("liveName").value.trim() || S.clip.name,
      ...sqRenderReq(),
    });
    const job = await pollJob(res.job_id, (p) => {
      $("liveFill").style.width = `${Math.round(p * 100)}%`;
      $("livePct").textContent = `${Math.round(p * 100)}%`;
    });
    const dir = S.format === "vertical" ? S.config.stage2_dir : S.config.live_dir;
    $("liveDone").textContent = `Saved ${job.result.name} (${fmtTime(job.result.dur)}) to ${dir}` +
      (S.format !== "vertical" ? "" : job.result.caption ? ` · posts at the next open ${job.result.slot || "5:00pm"}` : " · no caption, so it won't be posted");
    $("liveDone").hidden = false;
  } catch (e) {
    $("liveError").textContent = "Export failed: " + e.message;
    $("liveError").hidden = false;
  } finally {
    SQ.exporting = false;
    btn.disabled = false;
    $("liveQueueAdd").disabled = false;
    $("liveProgress").hidden = true;
    sqRenderQueue();
  }
});

/* ---- caption for Metricool (posting.py) ----
   Verticals only. The text plus the hashtag preset's tags is what posts: every
   network's caption and the YouTube Short's title, which YouTube caps at 100
   characters, so the count warns past that. Blank means the final isn't
   posted. It's saved with the edit (sqDoc), so a reopened clip keeps it. The
   caption lives in CAP.cur, not the page, so a save during opening can't
   catch a half-filled box. A campaign (RLCRAFT No Guide Challenge) posts on
   its own daily slot instead of 5:00pm and brings its hashtag preset. */
const CAP = { presets: [], campaigns: [], last: null, ytMax: 100, loading: null,
  cur: { text: "", preset: null, campaign: null }, pickDefault: false };

function capLoad() {
  CAP.loading ??= api("/api/posting/presets").then((d) => {
    CAP.presets = d.presets || [];
    CAP.campaigns = d.campaigns || [];
    CAP.last = d.last ?? null;
    CAP.ytMax = d.yt_title_max || 100;
  }).catch(() => { CAP.loading = null; });
  return CAP.loading;
}

const capTags = (name) => CAP.presets.find((p) => p.name === name)?.tags || "";

function capFull() {
  const text = CAP.cur.text.trim();
  if (!text) return "";
  const tags = capTags(CAP.cur.preset);
  return tags && !text.endsWith(tags) ? `${text} ${tags}` : text;
}

function sqCaption() { return { text: CAP.cur.text.trim(), preset: CAP.cur.preset || null, campaign: CAP.cur.campaign || null }; }
const capCampaign = () => CAP.campaigns.find((c) => c.id === CAP.cur.campaign) || null;
// "10:00" -> "10:00am"
const capClock = (t) => { const [h, m] = t.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")}${h < 12 ? "am" : "pm"}`; };

function capRender() {
  const full = capFull();
  const n = full.replace(/\s+/g, " ").length;           // a title has no line breaks
  const over = n > CAP.ytMax;
  const cnt = $("liveCaptionCount");
  cnt.textContent = full ? `${n} / ${CAP.ytMax}` + (over ? " · YouTube cuts the title" : "") : "";
  cnt.classList.toggle("over", over);
  cnt.title = over ? `Past YouTube's ${CAP.ytMax}-character title limit: the Short's title is cut to fit`
    : "Length of the YouTube Short's title (the caption)";
  const pv = $("liveCaptionPreview");
  const camp = capCampaign();
  pv.textContent = full ? (camp ? `${full}\n${camp.name}: posts at the next open ${capClock(camp.time)}` : full)
    : "No caption: this final won't be posted.";
  pv.classList.toggle("off", !full);
}

function capFillPresets() {
  if (CAP.pickDefault) {                    // a new edit starts on the last campaign and preset used here
    let last = null;
    try { last = localStorage.getItem("acc.cap.campaign"); } catch {}
    CAP.cur.campaign = CAP.campaigns.some((c) => c.id === last) ? last : null;
    CAP.cur.preset = capCampaign()?.preset ?? CAP.last ?? CAP.presets[0]?.name ?? null;
    CAP.pickDefault = false;
  }
  const cs = $("liveCampaign");
  cs.innerHTML = "";
  cs.append(new Option("No campaign · 5:00pm", ""));
  for (const c of CAP.campaigns) cs.append(new Option(`${c.name} · ${capClock(c.time)}`, c.id));
  if (!capCampaign()) CAP.cur.campaign = null;
  cs.value = CAP.cur.campaign || "";
  cs.hidden = !CAP.campaigns.length;
  const sel = $("liveTags");
  sel.innerHTML = "";
  sel.append(new Option("No hashtags", ""));
  for (const p of CAP.presets) sel.append(new Option(p.name, p.name));
  sel.value = [...sel.options].some((o) => o.value === (CAP.cur.preset || "")) ? CAP.cur.preset || "" : "";
  capRender();
}

function capOpen(ed, vertical) {
  $("liveCaptionWrap").hidden = !vertical;
  const c = ed?.caption && typeof ed.caption === "object" ? ed.caption : null;
  CAP.cur = { text: String(c?.text || ""), preset: c ? c.preset || null : null, campaign: c ? c.campaign || null : null };
  CAP.pickDefault = !c || (!c.text && !c.preset);       // nothing chosen yet: last preset
  $("liveCaption").value = CAP.cur.text;
  capRender();
  capLoad().then(capFillPresets);
}

$("liveCaption").addEventListener("input", () => {
  CAP.cur.text = $("liveCaption").value;
  CAP.pickDefault = false;
  capRender();
  sqSave();
});
$("liveCampaign").addEventListener("change", () => {
  CAP.cur.campaign = $("liveCampaign").value || null;
  try { localStorage.setItem("acc.cap.campaign", CAP.cur.campaign || ""); } catch {}
  // A campaign brings its hashtags; back to no campaign, the last preset used.
  CAP.cur.preset = capCampaign()?.preset ?? CAP.last ?? CAP.presets[0]?.name ?? null;
  CAP.pickDefault = false;
  capFillPresets();
  sqSave();
});
$("liveTags").addEventListener("change", () => {
  CAP.cur.preset = $("liveTags").value || null;
  CAP.pickDefault = false;
  capRender();
  sqSave();
});

// What a render of this edit takes: Export sends it now, the queue keeps it.
function sqRenderReq() {
  return {
    format: S.format,
    pieces: SQ.pieces.map((p) => ({ in: p.in, out: p.out, gap: sqGap(p), speed: sqSpeed(p), look: p.look })),
    audio: E.tracks.map((t) => ({ enabled: t.enabled, volume: t.volume })),
    out_h: E.outH,
    watermark: sqWatermark(),
    intro: { on: SQ.intro.on, volume: SQ.intro.gain },
    music: SQ.music.map((m) => ({ rel: m.rel, start: m.start, in: m.in, dur: m.dur, volume: sqMusicGain(m),
      fade_in: m.fadeIn, fade_out: m.fadeOut })),
    texts: txRenderList(),               // drawn here, laid over by live.py
    overlays: ovRenderList(),            // parts of the clip, cut and placed by live.py
    caption: S.format === "vertical" ? sqCaption() : {},   // posting.py: text = goes to Metricool
  };
}

/* ---- the export queue ----
   Add to Queue keeps this edit whole (the same render Export would make,
   under the Name above) and opens the next clip that still needs an edit in
   this format, so a pass through a folder keeps moving; Export Queue renders
   them all, and each one that renders comes off the queue (server.py). A
   clip's vertical and horizontal edits queue separately. Shares EXPORT_QUEUE
   with the old editor (editor.js), whose queued items still render. */

const sqQueueFmt = (i) => i.format || "vertical";

function sqQueueLabel(i) {
  if (!i.edit) return `${LAYOUT_SHORT[i.layout] || "Vertical"}${RATIO_SHORT[i.out_h] || ""}`;
  return i.format === "horizontal" ? "Horizontal" : `Vertical${RATIO_SHORT[i.edit.out_h] || " 9:16"}`;
}

function sqRenderQueue() {
  const n = EXPORT_QUEUE.length;
  const run = $("liveQueueRun");
  run.textContent = n ? `Export Queue (${n})` : "Export Queue";
  run.disabled = !n || SQ.exporting;
  const box = $("liveQueue");
  box.innerHTML = n ? `<div class="ql-head">Queued (${n})</div>` : "";
  for (const i of EXPORT_QUEUE) {
    const mine = normPath(i.path) === normPath(S.clip?.path) && sqQueueFmt(i) === S.format;
    const row = phoneEl("div", "ql-row" + (mine ? " mine" : ""));
    const name = phoneEl("span", "ql-name", i.name);         // text, never markup
    name.title = i.path;
    const del = phoneEl("button", "ql-del", "×");
    del.title = "Take it off the queue";
    del.addEventListener("click", async () => {
      try {
        EXPORT_QUEUE = (await post("/api/export-queue/remove", { paths: [i.path], format: sqQueueFmt(i) })).items || [];
      } catch (e) { sqFlash("Couldn't take it off: " + e.message); }
      sqRenderQueue();
    });
    row.append(name, phoneEl("span", "ql-layout dim", sqQueueLabel(i)), del);
    box.append(row);
  }
  const queued = EXPORT_QUEUE.some((i) => normPath(i.path) === normPath(S.clip?.path) && sqQueueFmt(i) === S.format);
  $("liveQueueAdd").textContent = queued ? "Update in Queue" : "Add to Queue";
}

async function sqLoadQueue() {
  try { EXPORT_QUEUE = (await api("/api/export-queue")).items || []; } catch { EXPORT_QUEUE = []; }
  if (SQ.on) sqRenderQueue();
}

// The next clip that still needs an edit in this format: not exported in it,
// not queued in it. Forward from this one, then round to the ones skipped.
async function sqNextClip() {
  let q;
  try { q = await api("/api/queue"); } catch { return null; }
  const flat = (q.groups || []).flatMap((g) => g.clips);
  const queued = new Set(EXPORT_QUEUE.filter((i) => sqQueueFmt(i) === S.format).map((i) => normPath(i.path)));
  const here = flat.findIndex((c) => normPath(c.path) === normPath(S.clip?.path));
  const order = here >= 0 ? [...flat.slice(here + 1), ...flat.slice(0, here)] : flat;
  const edited = (c) => (S.format === "horizontal" ? c.live === "exported" : c.done);
  return order.find((c) => !edited(c) && !queued.has(normPath(c.path))) || null;
}

async function sqQueueAdd() {
  if (!SQ.on || SQ.exporting) return;
  const btn = $("liveQueueAdd");
  btn.disabled = true;
  $("liveDone").hidden = $("liveError").hidden = true;
  if (SQ.lookBefore) sqLookCommit();
  txFlush();
  try {
    await sqSaveNow();
    await Promise.all(SQ.music.map((m) => SQ.songs.get(m.rel)?.lufsP));     // final song volumes
    await txReady();
    EXPORT_QUEUE = (await post("/api/export-queue/add-edit", {
      path: S.clip.path, name: $("liveName").value.trim() || S.clip.name, format: S.format, edit: sqRenderReq(),
    })).items || [];
    sqRenderQueue();
    const next = await sqNextClip();
    if (!next) {
      $("liveDone").textContent = `Queued. That was the last clip that needs a ${S.format} edit; ` +
        `Export Queue renders all ${EXPORT_QUEUE.length}.`;
      $("liveDone").hidden = false;
      return;
    }
    const fmt = S.format;
    teardownEditor();                       // saves; the next clip opens fresh
    await openClip(next, fmt);
    if (!E.active) { show("clips"); loadCutClips(); }      // it couldn't open (openClip said why)
  } catch (e) {
    $("liveError").textContent = "Couldn't queue it: " + e.message;
    $("liveError").hidden = false;
  } finally {
    btn.disabled = false;
  }
}

async function sqQueueRun() {
  if (!SQ.on || SQ.exporting || !EXPORT_QUEUE.length) return;
  SQ.exporting = true;
  const btns = ["liveExportBtn", "liveQueueAdd", "liveQueueRun"];
  btns.forEach((id) => { $(id).disabled = true; });
  $("liveDone").hidden = $("liveError").hidden = true;
  $("liveProgress").hidden = false;
  $("liveFill").style.width = "0%";
  $("livePct").textContent = "0%";
  if (SQ.lookBefore) sqLookCommit();
  await sqSaveNow();
  try {
    const res = await post("/api/export/queue", {});
    const job = await pollJob(res.job_id, (p) => {
      $("liveFill").style.width = `${Math.round(p * 100)}%`;
      $("livePct").textContent = `${Math.round(p * 100)}%`;
    });
    const r = job.result || {};
    $("liveDone").textContent = `Saved ${r.count} of ${r.total}` +
      (r.failed?.length ? "" : `: ${(r.saved || []).join(", ")}`);
    $("liveDone").hidden = false;
    if (r.failed?.length) {
      // Failed ones stay queued, to fix and run again.
      $("liveError").textContent = "Still queued, these failed: " +
        r.failed.map((f) => `${f.name} (${f.format}): ${f.error}`).join(" · ");
      $("liveError").hidden = false;
    }
  } catch (e) {
    $("liveError").textContent = "Queue export failed: " + e.message;
    $("liveError").hidden = false;
  } finally {
    SQ.exporting = false;
    btns.forEach((id) => { $(id).disabled = false; });
    $("liveProgress").hidden = true;
    await sqLoadQueue();
  }
}

$("liveQueueAdd").addEventListener("click", sqQueueAdd);
$("liveQueueRun").addEventListener("click", sqQueueRun);

$("liveFolderBtn").addEventListener("click", () => post("/api/live/open-folder", {}).catch((e) => {
  $("liveError").textContent = e.message;
  $("liveError").hidden = false;
}));

/* ================= right-click menu ================= */

/* Right-click a clip on the timeline: its menu, Premiere's and FilmCraft's
   clip menu cut down to what this editor does (Aaron's ask, 2026-12-12).
   The clicked clip is selected first, as in Premiere, so the menu acts on it. */
function sqCtxClose() {
  $("sqCtx").hidden = true;
  $("sqCtx").innerHTML = "";
}

function sqCtxOpen(ev, items) {
  const menu = $("sqCtx");
  menu.innerHTML = "";
  for (const it of items) {
    if (it === "-") { menu.append(Object.assign(document.createElement("div"), { className: "sq-ctx-sep" })); continue; }
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ov-menu-item sq-ctx-item";
    b.setAttribute("role", "menuitem");
    b.innerHTML = `<span>${escapeHtml(it.label)}</span>${it.key ? `<kbd>${escapeHtml(it.key)}</kbd>` : ""}`;
    // pointerdown, not click: the menu goes before anything can steal the release.
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); e.stopPropagation(); sqCtxClose(); it.run(); });
    menu.append(b);
  }
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(ev.clientX, innerWidth - r.width - 8) + "px";
  menu.style.top = Math.min(ev.clientY, innerHeight - r.height - 8) + "px";
}

$("sqCanvas").addEventListener("contextmenu", (ev) => {
  if (!SQ.on) return;
  ev.preventDefault();
  if (SQ.drag) return;
  const { x, y } = sqPos(ev);
  const h = sqHit(x, y);
  // On an empty spot: Paste here, at the time clicked, on the copied clip's track.
  if (!h || h.kind === "empty") {
    if (!SQ_CLIPBOARD) return sqCtxClose();
    const T = Math.max(0, sqT(x));
    const what = sqClipName(SQ_CLIPBOARD.kind, SQ_CLIPBOARD.item);
    return sqCtxOpen(ev, [
      { label: `Paste ${what} here`, key: "Ctrl+V", run: () => sqPaste(T) },
      { label: `Paste insert ${what} here`, key: "Ctrl+Shift+V", run: () => sqPaste(T, true) },
    ]);
  }
  if (h.kind === "gap") SQ.sel = { kind: "gap", id: h.item.id, lane: h.lane.id };
  else SQ.sel = { kind: h.kind, id: h.item.id };
  sqInspector();
  sqDraw();
  let items;
  const T = Math.max(0, sqT(x));
  const clipItems = [
    { label: "Copy", key: "Ctrl+C", run: () => sqCopy(false) },
    { label: "Cut", key: "Ctrl+X", run: () => sqCopy(true) },
    ...(SQ_CLIPBOARD ? [
      { label: "Paste here", key: "Ctrl+V", run: () => sqPaste(T) },
      { label: "Paste insert here", key: "Ctrl+Shift+V", run: () => sqPaste(T, true) },
    ] : []),
  ];
  if (h.kind === "piece") {
    items = [
      { label: "Speed/Duration\u2026", key: "Ctrl+R", run: () => sqSpeedOpen(h.item) },
      "-",
      ...clipItems,
      "-",
      { label: "Delete (leaves a gap)", key: "Delete", run: () => sqDeleteSelected(false) },
      { label: "Ripple delete", key: "Shift+Delete", run: () => sqDeleteSelected(true) },
    ];
  } else if (h.kind === "gap") {
    items = [{ label: "Close the gap", key: "Delete", run: () => sqDeleteSelected() }];
  } else if (h.kind === "intro") {
    items = [{ label: "Turn the intro off", run: () => sqDeleteSelected() }];
  } else {
    const own = h.kind === "overlay" ? ovCtxItems(h.item) : [];
    items = [
      ...own,
      ...(own.length ? ["-"] : []),
      ...clipItems,
      "-",
      { label: "Delete", key: "Delete", run: () => sqDeleteSelected() },
    ];
  }
  sqCtxOpen(ev, items);
});

document.addEventListener("pointerdown", (ev) => {
  if (!$("sqCtx").hidden && !ev.target.closest("#sqCtx")) sqCtxClose();
}, true);
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !$("sqCtx").hidden) { ev.stopPropagation(); sqCtxClose(); }
}, true);
window.addEventListener("blur", sqCtxClose);
$("sqTracksWrap").addEventListener("wheel", sqCtxClose, { passive: true });

/* ================= Speed/Duration ================= */

/* Premiere's Speed/Duration dialog for one part: Speed and Duration are the
   same setting two ways (change one, the other follows), plus a slider and
   the usual picks. OK applies it as one undo step through sqSetSpeed, which
   ripples the parts after it. */
const SPD = { p: null };
const SPD_PICKS = [25, 50, 75, 100, 150, 200, 400];
// The slider is on a log scale with 100% in the middle: 10% .. 1000%.
const spdPos = (pct) => String(Math.round(Math.log(pct / 10) / Math.log(100) * 1000));
const spdPct = (pos) => 10 * Math.pow(100, Number(pos) / 1000);

function sqSpeedOpen(p) {
  p = SQ.pieces.find((q) => q.id === p?.id);
  if (!p) return sqFlash("Select a part of the clip first.");
  if (SQ.playing) sqPause();
  SPD.p = p;
  const k = SQ.pieces.indexOf(p);
  $("speedPart").textContent = `Part ${k + 1} of ${SQ.pieces.length} \u00b7 ${fmtTime(p.out - p.in, true)} of the clip`;
  const picks = $("speedPicks");
  picks.innerHTML = "";
  for (const v of SPD_PICKS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mk-chip speed-pick-chip";
    b.dataset.pct = v;
    b.textContent = `${v}%`;
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); spdSet(v, "pick"); });
    picks.append(b);
  }
  spdSet(sqSpeed(p) * 100, "open");
  $("speedErr").hidden = true;
  $("speedModal").hidden = false;
  setTimeout(() => { $("speedPct").focus(); $("speedPct").select(); }, 0);
}

// Show a speed in every field but the one it came from.
function spdSet(pct, from) {
  pct = clamp(pct, SQ_SPEED_MIN * 100, SQ_SPEED_MAX * 100);
  SPD.pct = pct;
  const p = SPD.p;
  if (from !== "pct") $("speedPct").value = String(Math.round(pct * 10) / 10);
  if (from !== "dur") $("speedDur").value = fmtTime((p.out - p.in) / (pct / 100), true);
  if (from !== "slider") $("speedSlider").value = spdPos(pct);
  for (const b of $("speedPicks").children) b.setAttribute("aria-pressed", String(Math.abs(+b.dataset.pct - pct) < 0.05));
  $("speedErr").hidden = true;
}

$("speedPct").addEventListener("input", (e) => {
  const v = Number(e.target.value);
  if (Number.isFinite(v) && v > 0) spdSet(v, "pct");
});
$("speedDur").addEventListener("input", (e) => {
  const d = parseTime(e.target.value);
  if (SPD.p && d && d > 0) spdSet(100 * (SPD.p.out - SPD.p.in) / d, "dur");
});
$("speedSlider").addEventListener("input", (e) => spdSet(spdPct(e.target.value), "slider"));

function spdClose() {
  $("speedModal").hidden = true;
  SPD.p = null;
}

function spdOk() {
  const p = SPD.p;
  if (!p) return spdClose();
  const typed = Number($("speedPct").value);
  if (!Number.isFinite(typed) || typed < SQ_SPEED_MIN * 100 || typed > SQ_SPEED_MAX * 100) {
    $("speedErr").textContent = `Speed has to be between ${SQ_SPEED_MIN * 100}% and ${SQ_SPEED_MAX * 100}%.`;
    $("speedErr").hidden = false;
    return;
  }
  spdClose();
  sqSetSpeed(p, SPD.pct / 100);
}

$("speedOk").addEventListener("click", spdOk);
$("speedCancel").addEventListener("click", spdClose);
$("speedModal").addEventListener("pointerdown", (e) => { if (e.target === $("speedModal")) spdClose(); });
$("speedModal").addEventListener("keydown", (e) => {
  e.stopPropagation();                      // the timeline's keys wait while it's open
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && (e.key === "r" || e.key === "R")) e.preventDefault();      // not Chrome's reload
  else if (e.key === "Enter") { e.preventDefault(); spdOk(); }
  else if (e.key === "Escape") { e.preventDefault(); spdClose(); }
});
