/* Clip Editor -- Scripts: one per video, written from its recordings' markers.

   A script is its own thing, not part of a recording: a video can pull from
   several (Day 1, Day 2...). Its two docs, 1 · But / Therefore (the beats,
   "But: …" / "Therefore: …" pairs) and 2 · Script, are files in the Marker
   Sync Dropbox folder's scripts/<id>/, with script.json holding its name and
   its recordings. Saved a moment after you stop typing, and picked up from
   elsewhere every few seconds while you're not mid-edit. If both sides save at
   once, the other version is kept beside it as "<name> (other copy <time>).md".
   (Scripts from before 2026-10-24 lived in their recording's clip folder.
   They're copied over once; the phone's Script view still reads the old copy.)

   The Scripts page lists them (double-click a name to rename the script, never
   the recording) and starts new ones. Opening one is layout A: the But /
   Therefore down the left while you write the script, the doc in the middle,
   the recording and its markers on the right, and the Markers tab's timeline
   under all three (see "the player"). Drag a gap between columns to resize.
   Every marker sits under the beat its time falls in, flagged when the But /
   Therefore skipped it and ticked once it's in the script. Picking a beat
   moves the video, the markers and the timeline to it, and with Follow on the
   markers also go to the beat the cursor is in. How far the script has got is
   the latest time its written sections mention; a section that's only a
   header and a line is an outline and doesn't count (see "how far").

   Each recording has a number in the script that it keeps for good. While the
   script has only recording 1, a marker goes in as "[0:40] dies to lava"; with
   more, as "[2 · 0:40] dies to lava". A plain time is recording 1's.

   In both docs a line's "But:" is highlighted red and its "Therefore:" green,
   and a marker put in is underlined yellow: click it to go there on the
   player, its tags ("[FM TT]" after its note) highlighted in its marker's
   color, and bold in the script. A beat goes in the script as just its number,
   "[Beat 3]" (see "beat links"): click it and the left scrolls to that beat.
   G (Settings > Hotkeys) adds a beat while you're not typing; Esc leaves a doc.
   Select text and right-click to highlight it in a color (see "color
   highlights"). In the script, a line starting "# " is a header for a story
   arc, shown bigger ("## " a little less), and **bold** / *italic* show as such
   (Ctrl+B / Ctrl+I); that doc is a richdoc.js box, since a textarea has one
   text size and style.

   The markers are a third doc too, the marker notes: every marker a line,
   typed around and formatted like the script, and a marker's line edited is
   that marker edited (see "marker notes"). It has its own tab before the two
   steps (Markers), full size, with the grouped list on the right; while
   writing the other two, the markers panel shows it small (Notes) or the
   list (List). It's one box, moved between the two places. */

const SC_DOCS = {
  beats: { label: "But / Therefore", box: "scBeats" },
  script: { label: "Script", box: "scText" },
  markers: { label: "marker notes", box: "scMkDoc" },
};
// The two you write the video in, one at a time (the step switch).
const SC_STEPS = ["beats", "script"];

const scDocState = () => ({
  sig: null,           // the version this page last loaded or saved
  dirty: false,
  saving: null,        // the save in flight
  timer: 0,
  paint: [],           // color highlights: [start, end, color], in order, apart
  prev: "",            // the text as of the last edit, to move them with it
});

const SC = {
  script: null,        // {id, name, recordings} from /api/scripts
  recs: [],            // its recordings [{n, clip_id, name, duration, source_exists, missing}], by number
  rec: null,           // the number of the one the player has
  byRec: new Map(),    // number -> {sig, markers}
  markers: [],         // every recording's, by recording then time; each carries .rn, its number
  tags: [],
  docs: { beats: scDocState(), script: scDocState(), markers: scDocState() },
  doc: "beats",        // the one being written
  beats: [],           // the But / Therefore, parsed (scParseBeats)
  order: [],           // its numbered beats by time, for which beat a moment falls in
  reach: null,         // {key, beat, secs}: how far the script has got (see "how far")
  found: { beats: new Set(), script: new Set(), markers: new Set() },  // the markers each doc has in it
  mkView: "notes",     // the markers panel: "notes" (a doc) or "list"
  mk: null,            // the marker notes' sync (scMkReset)
  lit: null,           // the beat picked on the left, or the one the cursor's in (Follow)
  follow: true,
  hideDone: false,
  notInBeats: false,   // the markers filter: only the ones the But / Therefore skipped
  pollTimer: 0,
  filter: new Set(),
  filterOpen: false,
  msgTimer: 0,
  later: 0,
};
try {
  SC.follow = localStorage.getItem("script.follow") !== "0";
  SC.hideDone = localStorage.getItem("script.hideDone") === "1";
  if (localStorage.getItem("script.mkView") === "list") SC.mkView = "list";
} catch {}

const scBox = (d = SC.doc) => $(SC_DOCS[d].box);
const scDocOf = (ta) => Object.keys(SC_DOCS).find((d) => scBox(d) === ta);

// 2 · Script's box, before anything listens to it. Its undo also takes back
// a color highlight put on or off.
// The marker notes' box is one too.
for (const d of ["script", "markers"]) {
  makeRichDoc($(SC_DOCS[d].box), {
    save: () => SC.docs[d].paint.map((r) => [...r]),
    restore: (paint, text) => Object.assign(SC.docs[d], { paint: paint || [], prev: text }),
    format: (kind) => scEmph(kind === "bold" ? "**" : "*", d),
    guard: d === "markers" ? (a, b, ins, v) => scMkGuard(a, b, ins, v) : null,
  });
}
// Where a doc's marks are drawn: the layer behind a textarea, or the rich box itself.
const scLayer = (ta) => (ta.isRich ? ta : ta.previousElementSibling);

/* ---------------- recordings and times ----------------
   A moment is [its recording's number, its time there]; as one number (a
   "key", for sorting and comparing) recording 2's 0:40 comes after all of
   recording 1. */
const SC_DOT = "·";
const scKey = (n, t) => n * 1e6 + t;
const scKeyRec = (k) => Math.floor(k / 1e6);
const scKeyT = (k) => k - scKeyRec(k) * 1e6;
// Marker lines carry their recording's number unless recording 1 is all there is.
const scLabeled = () => !(SC.recs.length === 1 && SC.recs[0].n === 1);
const scRecOf = (n) => SC.recs.find((r) => r.n === n) || null;
const scWhen = (n, t) => (scLabeled() ? `${n} ${SC_DOT} ` : "") + fmtTime(t);
const scWhenKey = (k) => scWhen(scKeyRec(k), scKeyT(k));
const scPlural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

function scDur(s) {
  if (!s) return "";
  const m = Math.round(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

// A recording's name as Recordings shows it (Clip Catcher's title, without the
// channel), else its OBS file name as a date.
const scShortTitle = (t) => String(t || "").replace(/\s*\|\s*AirKirby\s*$/i, "");
function scStemTitle(stem) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ _](\d{2})-(\d{2})-(\d{2})/.exec(stem || "");
  if (!m) return stem || "";
  return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
function scRecTitle(r) {
  const row = SCL.rows.find((x) => (r.clip_id && x.clip_id === r.clip_id) || x.stem === r.name);
  return row ? row.title : scStemTitle(r.name || r.clip_id);
}

/* "But:" red and "Therefore:" green at the start of a line, in both docs. A
   textarea can't color its own text, so each sits on a layer (.sc-hl) with the
   same box, font and wrapping, holding the same text invisibly with the two
   words marked; it follows the box's scroll. Typing, undo and spellcheck stay
   the textarea's own. */
const HL_RE = /^([ \t]*)(but|therefore)([ \t]*:)/gim;
// A story arc's header: "# " (or "## ") at the start of a line. Bigger in the
// script; in the But / Therefore (a textarea, one size) a band.
const HEAD_RE = /^(#{1,2})[ \t].*$/gm;

/* **bold**, *italic* and ***both***, within a line, markdown's way: the text
   inside starts and ends with something other than a space or a star. Each
   kind's stars are blanked out before the next kind is looked for, so a
   bold's ** is never read as two italics. Only the script shows them (a
   textarea's text has one style). -> [{s, e, n (stars a side), b, i}] */
const EMPH = [
  [/\*\*\*(?![\s*])([^\n]*?[^\s*])\*\*\*(?!\*)/g, 3, true, true],
  [/(?<!\*)\*\*(?![\s*])([^\n]*?[^\s*])\*\*(?!\*)/g, 2, true, false],
  [/(?<!\*)\*(?![\s*])([^\n]*?[^\s*])\*(?!\*)/g, 1, false, true],
];

function scEmphRanges(v) {
  let w = v;
  const out = [];
  for (const [re, n, b, i] of EMPH) {
    const found = [...w.matchAll(re)].map((m) => ({ s: m.index, e: m.index + m[0].length, n, b, i }));
    for (const r of found) {
      const stars = "\u0001".repeat(n);
      w = w.slice(0, r.s) + stars + w.slice(r.s + n, r.e - n) + stars + w.slice(r.e);
    }
    out.push(...found);
  }
  return out;
}

/* A marker in a doc ("[0:40] dies to lava", "[2 · 0:40] ...") is underlined
   yellow and is a link (see "links" below). Any [time] or [time to time] is
   one, with its recording's number in front or not; the text after it is too
   while it's still that marker's own note. */
const T_PART = "\\d{1,2}(?::\\d{2}){1,2}(?:\\.\\d+)?";
const R_PART = `(?:(\\d{1,3})\\s*${SC_DOT}\\s*)?`;
const MK_RE = new RegExp(`\\[${R_PART}(${T_PART})(?:\\s+to\\s+${T_PART})?\\]`, "g");
// A beat in the script, by its number on the left ("[Beat 3]"); typed by hand too.
const BEAT_REF_RE = /\[beat\s*(\d{1,3})\]/gi;
const scBeatRef = (n) => `[Beat ${n}]`;
const scEsc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let scHover = null;     // the link under the mouse

function scHighlight(ta) {
  const hl = scLayer(ta);
  const d = scDocOf(ta);
  // Rebuilt under the mouse: the next move finds the link again.
  if (scHover && hl.contains(scHover)) scSetHover(ta, null);
  const v = ta.value;
  const spans = [];     // [start, end, opening tag]
  for (const m of v.matchAll(HL_RE)) {
    const a = m.index + m[1].length;
    spans.push([a, a + m[2].length + m[3].length, `<mark class="hl-${m[2].toLowerCase()}">`]);
  }
  const heads = [];     // [start, end, level]
  for (const m of v.matchAll(HEAD_RE)) {
    heads.push([m.index, m.index + m[0].length, m[1].length]);
    spans.push([m.index, m.index + m[1].length, `<mark class="hl-hash">`]);
  }
  const lines = new Map();   // "[0:40]" -> that time's markers, [line, id]
  const byId = new Map();
  const labeled = scLabeled();
  for (const m of SC.markers) {
    byId.set(m.id, m);
    // As put in now ("[FM]"), as before 2026-10-14 ("(FM)"), and recording
    // 1's from before it had a number ("[0:40]").
    const forms = [scLine(m), scLine(m, true), scMkLine(m)];
    if (labeled && m.rn === 1) forms.push(scLine(m, false, true), scLine(m, true, true), scMkLine(m, true));
    for (const l of new Set(forms)) {
      const key = l.slice(0, l.indexOf("]") + 1);
      lines.set(key, [...(lines.get(key) || []), [l, m.id]]);
    }
  }
  const found = new Set();
  let k = 0;            // a link's number: a highlight edge can cut it in two
  const tagRs = [];     // [start, end, marker color]: a marker's tags, "[FM TT]"
  const hits = [...v.matchAll(MK_RE)];
  // The marker notes: a line's marker is the one the sync gave it, and only
  // its time is the link (the note is there to be typed in). A line whose
  // marker is gone is struck through.
  const notes = d === "markers";
  const own = notes ? new Map(scMkLines(v).filter((l) => l.id).map((l) => [l.a, l.id])) : null;
  if (notes) SC.mk.own = own;
  const sel = notes && scPlayerOn() ? MK.selected : null;
  hits.forEach((m, n) => {
    const rn = m[1] ? Number(m[1]) : 1;
    const t = parseTime(m[2]);
    let end = m.index + m[0].length;
    const same = lines.get(m[0]) || [];
    // Which marker it is, to pick it when clicked: the one whose line it is,
    // else the one at that time.
    let id = same.length ? same[0][1] : scMarkerNear(t, rn);
    for (const [l, mid] of same) {
      if (m.index + l.length > end && v.startsWith(l, m.index)) { end = m.index + l.length; id = mid; }
    }
    let cls = "hl-mk";
    if (notes) {
      end = m.index + m[0].length;
      const lineStart = m.index === 0 || v[m.index - 1] === "\n";
      if (lineStart) {
        id = own.get(m.index) || null;
        cls += id ? " own" : " hl-dead";
      }
      if (id && id === sel) cls += " sel";
    }
    if (id) found.add(id);
    // Its tags: " [FM TT]" (or " (FM TT)", from before) on its line, before
    // the next marker's time, even with the note changed since.
    const mk = id && byId.get(id);
    const sfx = mk ? mk.tags.filter((x) => x.suffix).map((x) => x.suffix).join(" ") : "";
    if (sfx) {
      const eol = v.indexOf("\n", m.index);
      const next = hits[n + 1];
      const stop = Math.min(eol < 0 ? v.length : eol, next ? next.index : Infinity);
      // Looked for in just that stretch: from the end of the whole doc, a
      // missing one was a search back to the top for every marker.
      const from = m.index + m[0].length;
      const seg = v.slice(from, stop);
      let at = -1;
      for (const g of [` [${sfx}]`, ` (${sfx})`]) at = Math.max(at, seg.lastIndexOf(g));
      if (at >= 0) tagRs.push([from + at + 1, from + at + 3 + sfx.length, colorHex(mk.color)]);
    }
    spans.push([m.index, end, `<mark class="${cls}" data-i="${k++}" data-t="${t}" data-r="${rn}"` +
      `${id ? ` data-id="${scEsc(id)}"` : ""}>`]);
  });
  SC.found[d] = found;
  if (d === "script") {
    [...v.matchAll(BEAT_REF_RE)].forEach((m, j) => {
      spans.push([m.index, m.index + m[0].length, `<mark class="hl-bt" data-i="b${j}" data-b="${Number(m[1])}">`]);
    });
  }
  spans.sort((x, y) => x[0] - y[0]);
  const marks = [];
  let at = 0;
  for (const sp of spans) {
    if (sp[0] < at) continue;   // a [time] inside a marker's note
    marks.push(sp);
    at = sp[1];
  }
  // Color highlights go around the marks: the text is cut wherever either
  // starts or ends, and each piece gets the ones it's in.
  const paint = SC.docs[d].paint;
  const ends = (list) => list.flatMap((x) => [x[0], x[1]]);
  // Bold / italic, as a style per letter: 1 bold, 2 italic, 4 one of the stars.
  const emph = ta.isRich ? scEmphRanges(v) : [];
  const style = new Uint8Array(v.length + 1);
  const emphEnds = [];
  for (const r of emph) {
    for (let j = r.s; j < r.e; j++) {
      style[j] |= j < r.s + r.n || j >= r.e - r.n ? 4 : (r.b ? 1 : 0) | (r.i ? 2 : 0);
    }
    emphEnds.push(r.s, r.s + r.n, r.e - r.n, r.e);
  }
  const cuts = [...new Set([0, v.length, ...ends(marks), ...ends(paint), ...ends(heads), ...ends(tagRs), ...emphEnds])]
    .filter((x) => x <= v.length).sort((x, y) => x - y);
  let html = "";
  let mi = 0;
  let pi = 0;
  let hi = 0;
  let ti = 0;
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i];
    while (mi < marks.length && marks[mi][1] <= a) mi++;
    while (ti < tagRs.length && tagRs[ti][1] <= a) ti++;
    while (pi < paint.length && paint[pi][1] <= a) pi++;
    while (hi < heads.length && heads[hi][1] <= a) hi++;
    let piece = scEsc(v.slice(a, cuts[i + 1]));
    if (marks[mi] && marks[mi][0] <= a) piece = marks[mi][2] + piece + "</mark>";
    if (tagRs[ti] && tagRs[ti][0] <= a) piece = `<span class="mt" style="--mc: ${tagRs[ti][2]}">${piece}</span>`;
    const st = style[a];
    if (st) {
      const cls = [st & 1 && "em-b", st & 2 && "em-i", st & 4 && "em-mk"].filter(Boolean).join(" ");
      piece = `<span class="${cls}">${piece}</span>`;
    }
    if (paint[pi] && paint[pi][0] <= a) piece = `<span class="pt pt-${paint[pi][2]}" data-p="${pi}">${piece}</span>`;
    if (heads[hi] && heads[hi][0] <= a) piece = `<span class="${ta.isRich ? `sc-h${heads[hi][2]}` : "sc-hb"}">${piece}</span>`;
    html += piece;
  }
  if (ta.isRich) {
    ta.drawHtml(html);
    return;
  }
  // The trailing space keeps a last empty line as tall as the textarea's.
  hl.innerHTML = html + " ";
  hl.scrollTop = ta.scrollTop;
}

// A typed time's marker: the one in that recording starting (or flagged)
// within a second of it.
function scMarkerNear(t, n = 1) {
  let best = null;
  let bestD = 1;
  for (const m of SC.markers) {
    if (m.rn !== n) continue;
    const r = scRegion(m);
    const d = Math.min(Math.abs(m.t - t), r ? Math.abs(r[0] - t) : Infinity);
    if (d < bestD) { bestD = d; best = m.id; }
  }
  return best;
}

const scPasses = (m) => {
  if (SC.notInBeats && SC.found.beats.has(m.id)) return false;
  if (!SC.filter.size) return true;
  return m.tags.length ? m.tags.some((t) => SC.filter.has(t.id)) : SC.filter.has(NO_TAG);
};

function scRegion(m) {
  if (!(m.pre > 0 || m.post > 0)) return null;
  return [Math.max(0, m.t - (m.pre || 0)), m.t + (m.post || 0)];
}

function scError(msg) {
  $("scError").textContent = msg || "";
  $("scError").hidden = !msg;
}

function scMsg(text) {
  clearTimeout(SC.msgTimer);
  $("scMsg").textContent = text || "";
  $("scMsg").hidden = !text;
  if (text) SC.msgTimer = setTimeout(() => { $("scMsg").hidden = true; }, 8000);
}

/* ---------------- the Scripts page ----------------
   Every script with its recordings and how far each step has got, and New
   script: a name and the recordings it pulls from (Clip Catcher's list, plus
   the older ones on the drive). */
const SCL = {
  scripts: [],
  rows: [],            // recordings to pick from [{key, path, stem, title, at, duration, clip_id, markers}]
  home: null,
  clips: [],
  picked: { new: new Set(), add: new Set() },
};

async function loadScripts() {
  // Back to the list from a script (the menu item, too): it lets go of the player.
  if (E.hosted || !$("scWork").hidden) teardownScript();
  SC.script = null;
  $("scWork").hidden = true;
  $("scListView").hidden = false;
  scError("");
  const box = $("scScripts");
  if (!box.children.length) box.innerHTML = `<div class="empty">Loading…</div>`;
  const [scripts] = await Promise.allSettled([api("/api/scripts"), scLoadRows()]);
  if (scripts.status === "rejected") {
    box.innerHTML = "";
    scError("Couldn't read the scripts: " + scripts.reason.message);
    return;
  }
  SCL.scripts = scripts.value.scripts || [];
  scBuildRows();
  renderScriptList();
  if (!$("scNew").hidden) renderScPicker("new");
}

$("scRefresh").addEventListener("click", loadScripts);

// The recordings to pick from, and their titles for the chips.
async function scLoadRows() {
  const [home, clips] = await Promise.allSettled([api("/api/catcher/home"), api("/api/marks/clips")]);
  if (home.status === "fulfilled") SCL.home = home.value;
  if (clips.status === "fulfilled") SCL.clips = clips.value.clips || [];
  scBuildRows();
}

// A recording can go in a script by its file (a clip folder is made for it)
// or by its Marker Sync clip, so one whose file is gone (archived, or the
// drive's not there) can still go in when it has markers.
function scBuildRows() {
  const out = [];
  const seen = new Set();
  const add = (row) => {
    if (seen.has(row.stem)) return;
    seen.add(row.stem);
    out.push(row);
  };
  for (const r of SCL.home?.sections.flatMap((s) => s.rows) || []) {
    add({ path: r.open?.path || null, stem: r.id, title: scShortTitle(r.title), at: r.recorded_at, duration: r.duration });
  }
  for (const u of SCL.home?.untracked?.rows || []) {
    const stem = stemOf(u.name);
    add({ path: u.path, stem, title: scStemTitle(stem), at: u.recorded_at, duration: null });
  }
  const used = new Set();
  for (const r of out) {
    const c = SCL.clips.find((x) => x.source_path && ((r.path && normPath(x.source_path) === normPath(r.path)) || stemOf(x.source_path) === r.stem));
    if (c) used.add(c.clip_id);
    r.clip_id = c?.clip_id || null;
    r.markers = c?.markers || 0;
    r.duration = r.duration || c?.duration || null;
  }
  // Marker Sync clips Clip Catcher doesn't list (older recordings, files gone).
  for (const c of SCL.clips) {
    if (!c.clip_id || used.has(c.clip_id)) continue;
    const stem = c.source_path ? stemOf(c.source_path) : c.name;
    add({ path: c.source_exists ? c.source_path : null, stem, title: scStemTitle(stem), at: c.created,
      duration: c.duration, clip_id: c.clip_id, markers: c.markers || 0 });
  }
  SCL.rows = out.filter((r) => r.path || r.clip_id).sort((a, b) => new Date(b.at) - new Date(a.at));
  for (const r of SCL.rows) {
    r.key = r.stem;
    r.in = r.clip_id ? SCL.scripts.filter((s) => s.recordings.some((x) => x.clip_id === r.clip_id)).map((s) => s.name) : [];
  }
}

function renderScriptList() {
  const box = $("scScripts");
  box.replaceChildren();
  if (!SCL.scripts.length) {
    box.append(el("div", "empty", "No scripts yet. + New script starts one: name the video and pick the recordings it pulls from."));
    return;
  }
  for (const s of SCL.scripts) box.append(scCard(s));
}

function scCard(s) {
  const card = el("article", "panel scl-card");
  const head = el("div", "scl-head");
  const name = el("h2", "scl-name", s.name);
  name.title = "Double-click to rename the script (its recordings keep their names)";
  scRenameOn(name, () => s, () => { scBuildRows(); });
  head.append(name);
  if (s.edited) head.append(el("span", "dim scl-when", `Edited ${new Date(s.edited).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`));
  if (s.live_target) {
    const badge = el("span", "pc-badge live", "Stream Deck");
    badge.title = "Recordings you mark from the Stream Deck join this script";
    head.append(badge);
  }
  head.append(el("span", "scl-gap"));
  const live = btn(s.live_target ? "Stop Stream Deck" : "Mark live here", "btn small", () => scSetLive(s.live_target ? null : s.id, live));
  live.title = s.live_target ? "Stream Deck markers stop joining this script (they still land on the recording)"
    : "Each recording you mark from the Stream Deck joins this script, as the next day";
  head.append(live, btn("Continue", "btn primary small", () => openScript(s)));
  card.append(head);

  const recs = el("div", "scl-recrow");
  recs.append(el("span", "scl-lbl", "Recordings"));
  const labeled = !(s.recordings.length === 1 && s.recordings[0].n === 1);
  const days = new Set(s.recordings.map((r) => r.day)).size > 1 || s.live_target;
  for (const r of s.recordings) {
    const chip = el("span", "scl-rec" + (r.missing ? " gone" : ""));
    if (labeled) chip.append(el("span", "sc-rec-n", String(r.n)));
    if (days && r.day) chip.append(el("b", null, `Day ${r.day}`));
    chip.append(el("span", null, scRecTitle(r)));
    if (r.live) chip.append(el("span", "pc-badge live", "Recording"));
    const meta = [r.live ? "" : scDur(r.duration), r.markers ? scPlural(r.markers, "marker") : "no markers yet"].filter(Boolean).join(" · ");
    chip.append(el("span", "dim", meta));
    chip.title = r.missing ? "Its markers aren't in the Dropbox folder any more" : r.source_path || "";
    recs.append(chip);
  }
  card.append(recs);

  const st = scStats(s);
  const grid = el("div", "scl-steps");
  const step = (n, label, pct, line, badge, cls) => {
    const b = el("div", "scl-step");
    const top = el("div", "scl-step-top");
    top.append(el("span", `sc-stepn ${cls}`, String(n)), el("b", null, label));
    if (badge) top.append(el("span", `pc-badge ${cls === "ok" ? "ok" : "busy"}`, badge));
    const bar = el("div", "sc-bar");
    const fill = el("span", cls);
    fill.style.width = `${pct}%`;
    bar.append(fill);
    b.append(top, bar, el("div", "scl-step-line", line));
    return b;
  };
  grid.append(step(1, "But / Therefore", st.cover,
    st.beats ? `${scPlural(st.beats, "beat")} · ${scPlural(st.bWords, "word")} · covers ${st.cover}% of the recordings` : "Not started",
    st.cover >= 95 ? "Covers it all" : "", "ok"));
  grid.append(step(2, "Script", st.pct,
    st.words ? [st.reach ? `Reaches beat ${st.reach} of ${st.beats}` : null, scPlural(st.words, "word"),
      st.secs ? `${st.written} of ${scPlural(st.secs, "section")} written` : null].filter(Boolean).join(" · ") : "Not started",
    st.words ? "Writing" : "", ""));
  card.append(grid);
  return card;
}

// One script at a time is where Stream Deck markers go (or none).
async function scSetLive(id, button) {
  button.disabled = true;
  try {
    await post("/api/scripts/live", { id });
    for (const x of SCL.scripts) x.live_target = x.id === id;
    renderScriptList();
  } catch (e) {
    button.disabled = false;
    scError("Couldn't change where Stream Deck markers go: " + e.message);
  }
}

// A script's numbers for its card, from its two docs (the same rules as the
// workspace: see "how far").
function scStats(s) {
  const beatsText = scSplit(s.docs.beats.text)[0];
  const scriptText = scSplit(s.docs.script.text)[0];
  const beats = scParseBeats(beatsText);
  const order = scOrderOf(beats);
  const reach = scReachOf(scriptText, beats, order);
  const nb = order.length;
  // How much of the recordings the beats get through, by their latest time.
  const durs = new Map(s.recordings.map((r) => [r.n, r.duration || 0]));
  const total = [...durs.values()].reduce((a, b) => a + b, 0);
  const pos = (k) => {
    let p = scKeyT(k);
    for (const [n, d] of durs) if (n < scKeyRec(k)) p += d;
    return p;
  };
  const last = order.length ? Math.max(...order.map((b) => b.key)) : null;
  const secs = reach.secs.filter((x) => x.title != null);
  return {
    beats: nb, bWords: scWordCount(beatsText), words: scWordCount(scriptText),
    cover: total && last != null ? Math.min(100, Math.round(pos(last) / total * 100)) : 0,
    reach: reach.beat, pct: nb && reach.beat ? Math.round(reach.beat / nb * 100) : 0,
    secs: secs.length, written: secs.filter((x) => x.written).length,
  };
}

/* Double-click a script's name (on its card, or over its workspace) to rename
   it: Enter or clicking away saves, Esc doesn't. Only the script's name. */
function scRenameOn(node, getScript, onDone) {
  node.addEventListener("dblclick", () => {
    const s = getScript();
    if (!s || node.hidden) return;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "sc-rename";
    input.maxLength = 120;
    input.value = s.name;
    input.setAttribute("aria-label", "Script name");
    node.hidden = true;
    node.after(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      input.remove();
      node.hidden = false;
      if (!save || !name || name === s.name) return;
      node.textContent = name;
      try {
        const res = await post("/api/scripts/rename", { id: s.id, name });
        s.name = node.textContent = res.name;
        onDone(res.name);
      } catch (e) {
        node.textContent = s.name;
        (SC.script ? scMsg : scError)("Couldn't rename it: " + e.message);
      }
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); finish(true); }
      if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));
  });
}

/* The recording picker, for New script and for + Add recording. */
function renderScPicker(which) {
  const box = $(which === "new" ? "scNewRecs" : "scAddRecs");
  const find = $(which === "new" ? "scNewFind" : "scAddFind").value.trim().toLowerCase();
  const picked = SCL.picked[which];
  const taken = which === "add" ? new Set(SC.recs.map((r) => r.clip_id)) : new Set();
  box.replaceChildren();
  const rows = SCL.rows.filter((r) => !(r.clip_id && taken.has(r.clip_id)))
    .filter((r) => !find || r.title.toLowerCase().includes(find) || r.stem.includes(find));
  if (!rows.length) {
    box.append(el("div", "empty-seg", SCL.rows.length ? "No recordings match." : "No recordings found on the drive."));
  }
  for (const r of rows) {
    const lab = el("label", "scl-pick" + (picked.has(r.key) ? " on" : ""));
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = picked.has(r.key);
    cb.addEventListener("change", () => {
      if (cb.checked) picked.add(r.key); else picked.delete(r.key);
      lab.classList.toggle("on", cb.checked);
      scPickerReady(which);
    });
    const text = el("span", "scl-pick-t");
    text.append(el("span", "scl-pick-name", r.title));
    const meta = [scDur(r.duration), r.markers ? scPlural(r.markers, "marker") : "no markers yet",
      r.path ? null : "file not on the drive", r.in.length ? `in ${r.in.join(", ")}` : null].filter(Boolean).join(" · ");
    text.append(el("span", "dim", meta));
    lab.title = r.path || "Its markers are in Marker Sync; the recording itself isn't on the drive";
    lab.append(cb, text);
    box.append(lab);
  }
  scPickerReady(which);
}

function scPickerReady(which) {
  const n = SCL.picked[which].size;
  if (which === "new") {
    const ok = !!$("scNewName").value.trim() && n > 0;
    const b = $("scNewCreate");
    b.disabled = !ok;
    b.textContent = n ? `Create script from ${scPlural(n, "recording")}` : "Create script";
  } else {
    const b = $("scAddGo");
    b.disabled = !n;
    b.textContent = n ? `Add ${scPlural(n, "recording")}` : "Add";
  }
}

const scPickedBody = (which) => {
  const rows = SCL.rows.filter((r) => SCL.picked[which].has(r.key));
  return { clip_ids: rows.filter((r) => r.clip_id).map((r) => r.clip_id), paths: rows.filter((r) => !r.clip_id).map((r) => r.path) };
};

function scNewError(msg) {
  $("scNewError").textContent = msg || "";
  $("scNewError").hidden = !msg;
}

$("scNewBtn").addEventListener("click", () => {
  $("scNew").hidden = false;
  SCL.picked.new = new Set();
  $("scNewName").value = "";
  $("scNewFind").value = "";
  scNewError("");
  renderScPicker("new");
  $("scNewName").focus();
});
$("scNewClose").addEventListener("click", () => { $("scNew").hidden = true; });
$("scNewName").addEventListener("input", () => scPickerReady("new"));
$("scNewName").addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !$("scNewCreate").disabled) $("scNewCreate").click(); });
$("scNewFind").addEventListener("input", () => renderScPicker("new"));

$("scNewCreate").addEventListener("click", async () => {
  const b = $("scNewCreate");
  const name = $("scNewName").value.trim();
  if (!name || !SCL.picked.new.size) return;
  b.disabled = true;
  b.textContent = "Creating…";
  scNewError("");
  try {
    const res = await post("/api/scripts/new", { name, ...scPickedBody("new") });
    $("scNew").hidden = true;
    await loadScripts();
    const s = SCL.scripts.find((x) => x.id === res.id);
    if (s) openScript(s);
  } catch (e) {
    scNewError("Couldn't make it: " + e.message);
    scPickerReady("new");
  }
});

/* ---------------- the workspace ---------------- */

const scDocUrl = (id, d, since) =>
  `/api/scripts/doc?id=${encodeURIComponent(id)}&doc=${d}` +
  (since != null ? `&since=${encodeURIComponent(since)}` : "");
const scStateUrl = (r, since) =>
  `/api/marks/state?clip_id=${encodeURIComponent(r.clip_id)}` + (since != null ? `&since=${encodeURIComponent(since)}` : "");

// One recording's markers, from /api/marks/state (a poll, or the player's own).
function scSetRecMarkers(n, st) {
  for (const m of st.markers || []) m.rn = n;
  SC.byRec.set(n, { sig: st.sig, markers: st.markers || [] });
  if (st.tags) SC.tags = st.tags;
  SC.markers = [...SC.byRec.values()].flatMap((x) => x.markers).sort((a, b) => scKey(a.rn, a.t) - scKey(b.rn, b.t));
}

async function openScript(s) {
  scError("");
  try {
    const live = s.recordings.filter((r) => !r.missing);
    const [beats, script, notes, ...states] = await Promise.all([
      api(scDocUrl(s.id, "beats")),
      api(scDocUrl(s.id, "script")),
      // A server from before the marker notes has no such doc: List only, then.
      api(scDocUrl(s.id, "markers")).catch(() => null),
      ...live.map((r) => api(scStateUrl(r)).catch(() => null)),
    ]);
    // A server from before scripts had their own folder answers some other
    // way; saving there could write over the wrong file.
    if (beats.doc !== "beats") {
      scError("Content Core needs a restart to open scripts (its server is older than this page). " +
        "Close it and open the AirKirby Content Core shortcut again.");
      return;
    }
    Object.assign(SC, {
      script: s, recs: [...s.recordings].sort((a, b) => a.n - b.n), rec: null, byRec: new Map(), markers: [],
      tags: [], docs: { beats: scDocState(), script: scDocState(), markers: scDocState() }, lit: null,
    });
    scMkReset(!notes);
    live.forEach((r, i) => { if (states[i]) scSetRecMarkers(r.n, states[i]); });
    SC.docs.beats.sig = beats.sig;
    SC.docs.script.sig = script.sig;
    SC.docs.markers.sig = notes ? notes.sig : null;
    SC.filter.clear();
    SC.filterOpen = false;
    for (const [d, got] of [["beats", beats], ["script", script], ["markers", notes || { text: "" }]]) {
      const [text, paint, known] = scSplit(got.text);
      scBox(d).value = text;
      Object.assign(SC.docs[d], { paint, prev: scBox(d).value });
      if (d === "markers" && notes) scMkTakeKnown(known, true);
    }
    // The notes' recording titles need the recordings list.
    if (notes && SC.recs.length > 1 && !SCL.rows.length) await scLoadRows().catch(() => {});
    if (notes) scMkSync("open");
    for (const d of Object.keys(SC_DOCS)) scHighlight(scBox(d));
    // Opens where you are: on the script once it's started, else the beats
    // once they are, else the markers.
    SC.doc = $("scText").value.trim() ? "script" : $("scBeats").value.trim() || !notes ? "beats" : "markers";
  } catch (e) {
    scError("Couldn't open it: " + e.message);
    return;
  }
  $("scListView").hidden = true;
  $("scWork").hidden = false;
  $("scTitle").textContent = s.name;
  $("crumb").textContent = s.name;
  scBeatsChanged();
  scStatus();
  scApplyCols();
  scSetDoc(SC.doc, false);
  renderScRecs();
  clearInterval(SC.pollTimer);
  SC.pollTimer = setInterval(scPoll, 3000);
  requestAnimationFrame(() => { scFit(); scScrollToReach(); });
  // The player starts on the recording the script has got to (else the first
  // one that's on the drive), in the background: the text is ready now.
  const at = SC.reach?.key != null ? scRecOf(scKeyRec(SC.reach.key)) : null;
  const first = (at && at.source_exists ? at : null) || SC.recs.find((r) => r.source_exists && !r.missing) || SC.recs[0];
  if (first) scOpenPlayer(first);
  if (!SCL.rows.length) scLoadRows().then(renderScRecs).catch(() => {});
}

function teardownScript() {
  clearInterval(SC.pollTimer);
  clearTimeout(SC.later);
  scSaveAll();
  scClosePlayer();
  scPopIn();
  trTeardown();
}

scRenameOn($("scTitle"), () => SC.script, (name) => { $("crumb").textContent = name; });

$("scBack").addEventListener("click", async () => {
  await scSaveAll();
  teardownScript();
  loadScripts();
  $("crumb").textContent = "";
});

/* ---------------- the recordings ----------------
   One chip per recording over the video: the lit one is the player's. A
   marker or a time from another recording switches the player to it. */
function renderScRecs() {
  const box = $("scRecs");
  box.replaceChildren();
  const labeled = scLabeled();
  for (const r of SC.recs) {
    const on = r.n === SC.rec;
    const b = btn("", "sc-rec" + (on ? " on" : ""), () => scSwitchRec(r.n));
    b.setAttribute("aria-pressed", String(on));
    if (labeled) b.append(el("span", "sc-rec-n", String(r.n)));
    b.append(el("span", "sc-rec-t", scRecTitle(r)));
    if (r.duration) b.append(el("span", "dim", scDur(r.duration)));
    b.disabled = !!r.missing;
    b.title = r.missing ? "Its markers aren't in the Dropbox folder any more"
      : !r.source_exists ? "The recording isn't where it was: its markers show, but there's no video"
        : on ? "On the player" : "Play this recording";
    box.append(b);
  }
  box.append(btn("+ Add recording", "sc-rec add", scOpenAdd));
  $("scRecCount").textContent = scPlural(SC.recs.length, "recording");
}

async function scSwitchRec(n) {
  const r = scRecOf(n);
  if (!r || r.missing) return false;
  if (n === SC.rec && (scPlayerOn() || !r.source_exists)) return scPlayerOn();
  await scSaveAll();
  scClosePlayer();
  return scOpenPlayer(r);
}

async function scOpenAdd() {
  SCL.picked.add = new Set();
  $("scAddFind").value = "";
  $("scAddError").hidden = true;
  $("scAddModal").hidden = false;
  if (!SCL.rows.length) {
    $("scAddRecs").replaceChildren(el("div", "empty-seg", "Loading the recordings…"));
    await scLoadRows();
  }
  renderScPicker("add");
  $("scAddFind").focus();
}

$("scAddClose").addEventListener("click", () => { $("scAddModal").hidden = true; });
$("scAddModal").addEventListener("click", (ev) => { if (ev.target === $("scAddModal")) $("scAddModal").hidden = true; });
$("scAddModal").addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); $("scAddModal").hidden = true; } });
$("scAddFind").addEventListener("input", () => renderScPicker("add"));

$("scAddGo").addEventListener("click", async () => {
  const b = $("scAddGo");
  if (!SC.script || !SCL.picked.add.size) return;
  b.disabled = true;
  b.textContent = "Adding…";
  try {
    await post("/api/scripts/recordings", { id: SC.script.id, ...scPickedBody("add") });
    const s = ((await api("/api/scripts")).scripts || []).find((x) => x.id === SC.script.id);
    $("scAddModal").hidden = true;
    if (!s) return;
    SC.script.recordings = s.recordings;
    SC.recs = [...s.recordings].sort((a, b) => a.n - b.n);
    await Promise.all(SC.recs.filter((r) => !r.missing && !SC.byRec.has(r.n)).map(async (r) => {
      try { scSetRecMarkers(r.n, await api(scStateUrl(r))); } catch { /* shows up on the next poll */ }
    }));
    await scLoadRows();
    renderScRecs();
    scRefreshViews();
    if (scLabeled()) scMsg(`Markers from the new recording go in as "[${SC.recs[SC.recs.length - 1].n} ${SC_DOT} 0:40]". Plain times are still recording 1's.`);
  } catch (e) {
    $("scAddError").textContent = "Couldn't add it: " + e.message;
    $("scAddError").hidden = false;
    scPickerReady("add");
  }
});

/* ---------------- the player ----------------
   The Markers tab's player, borrowed rather than copied: the editor's video
   goes over the markers on the right, and its whole timeline panel (transport,
   overview, ruler, waveform lanes, scroll bar, talk jumps) goes under the
   three columns. It runs just as it does there (mark mode: the same session
   and waveforms, hotkeys, speed, saved position, M for a marker with its note
   box), on one of the script's recordings at a time, and goes back when you
   leave. Its hotkeys wait while you're typing in a doc. */
const SC_HOME = [];     // [node, parent, nextSibling] for each borrowed node
let scPlayerToken = 0;
const scPlayerOn = () => E.hosted && E.active;

function scHost() {
  SC_HOME.length = 0;
  const panel = $("timelinePanel");
  for (const node of [vid, panel]) SC_HOME.push([node, node.parentNode, node.nextSibling]);
  $("scVidSlot").append(vid);
  (scPopped() ? SC_POP.dock : $("scPlayer")).append(panel);
  E.hosted = true;
}

function scUnhost() {
  if (!E.hosted) return;
  E.hosted = false;
  for (const [node, parent, next] of SC_HOME) parent.insertBefore(node, next);
  SC_HOME.length = 0;
}

async function scOpenPlayer(r) {
  const token = ++scPlayerToken;
  SC.rec = r.n;
  renderScRecs();
  trShow(r);                              // transcript.js: that recording's lines
  const wait = $("scVidWait");
  wait.hidden = false;
  wait.textContent = r.source_exists ? "Loading the recording…"
    : "The recording isn't where it was, so there's no video or timeline here.";
  if (!r.source_exists || r.missing) return false;
  try {
    const res = await post("/api/marks/open", { clip_id: r.clip_id });
    if (token !== scPlayerToken) return false;
    startMarks(res);                      // marks.js
    await loadSession("mark", res.session_id);
    if (token !== scPlayerToken) return false;
    scHost();
    await initEditor();
    if (token !== scPlayerToken) {
      // Left while it loaded: undo what initEditor went on to start.
      if (!E.hosted && $("screen-editor").hidden) { E.active = true; teardownEditor(); }
      return false;
    }
    wait.hidden = true;
  } catch (e) {
    if (token !== scPlayerToken) return false;
    scClosePlayer();
    wait.textContent = "Couldn't load the recording here: " + e.message;
    return false;
  }
  scCaret();
  scFit();
  return true;
}

function scClosePlayer() {
  scPlayerToken++;
  if (!E.hosted) return;
  teardownEditor();
  scUnhost();
}

// The video itself: a click plays or pauses, like the timeline's Play.
vid.addEventListener("click", () => { if (scPlayerOn()) togglePlay(); });

/* ---------------- the pop-out ----------------
   The video and its timeline in their own window (the button at the video's
   top right), to put on another monitor and give the docs and markers the
   room. The player itself never moves: Chrome reloads a video that changes
   window, back to 0:00. So the window shows a live copy of its picture
   (captureStream) and the real one shrinks to nothing here, still playing
   the sound. The timeline panel and the marker box do move (plain nodes,
   found by id either way, see $ in app.js) and come back when it closes. In
   the window a click on the video plays or pauses, a double-click is full
   screen, and the player's keys work. */
const SC_POP = { win: null, video: null, note: null, dock: null, boxHome: null, timer: 0, cv: null };
let scPopGeo = {};
try {
  // Before the timeline came along the size was for the video alone: just its place.
  const old = JSON.parse(localStorage.getItem("script.popout") || "{}");
  scPopGeo = JSON.parse(localStorage.getItem("script.popout.tl") || "null") || { left: old.left, top: old.top };
} catch {}

const scPopped = () => !!SC_POP.win && !SC_POP.win.closed;

// A pop-out window's styles: this page's, so what moves there looks as it
// does here (copied as text: a <link> in a blank window never loaded), plus
// its own.
function scPopStyles(d, css) {
  const sheet = d.createElement("style");
  sheet.textContent = [...document.styleSheets].map((s) => [...s.cssRules].map((r) => r.cssText).join("\n")).join("\n");
  const style = d.createElement("style");
  style.textContent = css;
  d.head.replaceChildren(sheet, style);
}

// The player's keys live on this page: a pop-out hands them over, as if
// pressed here. Not while typing in the window or a box is open there. A doc
// that had the cursor would make them wait, so it lets go first.
function scPopKeys(win, d) {
  for (const type of ["keydown", "keyup"]) {
    win.addEventListener(type, (ev) => {
      if (ev.defaultPrevented || typingIn(d.activeElement) || d.querySelector(".modal:not([hidden])")) return;
      if (d.activeElement?.tagName === "BUTTON") d.activeElement.blur();    // Space/Enter would press it again
      if (typingIn(document.activeElement)) document.activeElement.blur();
      const copy = new KeyboardEvent(type, { key: ev.key, code: ev.code, repeat: ev.repeat, ctrlKey: ev.ctrlKey,
        shiftKey: ev.shiftKey, altKey: ev.altKey, metaKey: ev.metaKey, bubbles: true, cancelable: true });
      if (!document.dispatchEvent(copy) || ev.key === " ") ev.preventDefault();
    });
  }
}

// The timeline draws to its panel's size: after a move, or the window resizing.
const scPopRedraw = () => requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));

function scPopOut() {
  if (scPopped()) { SC_POP.win.focus(); return; }
  const g = scPopGeo;
  const feats = ["popup", `width=${g.width || 1280}`, `height=${g.height || 860}`];
  if (Number.isFinite(g.left)) feats.push(`left=${g.left}`, `top=${g.top}`);
  const win = window.open("", "scVideo", feats.join(","));
  if (!win) { scMsg("The browser blocked the window. Allow pop-ups for this page and try again."); return; }
  const d = win.document;
  scPopStyles(d, `html, body { height: 100%; min-height: 0; overflow: hidden; }
    body { display: flex; flex-direction: column; }
    .sc-pop-stage { position: relative; flex: 1; min-height: 120px; background: #000; }
    .sc-pop-stage video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; cursor: pointer; }
    .sc-pop-note { position: absolute; inset: 0; display: grid; place-items: center; padding: 16px; text-align: center;
      color: var(--dim); font-size: 13px; pointer-events: none; }
    .sc-pop-dock:empty { display: none; }
    .sc-pop-dock .timeline-panel { margin: 0; border-radius: 0; border-width: 1px 0 0; }
    .sc-pop-dock .kbd-hints { display: none; }`);
  const v = d.createElement("video");
  v.muted = true;
  v.autoplay = true;
  v.playsInline = true;
  const note = d.createElement("div");
  note.className = "sc-pop-note";
  const stage = d.createElement("div");
  stage.className = "sc-pop-stage";
  stage.append(v, note);
  const dock = d.createElement("div");
  dock.className = "sc-pop-dock";
  d.body.replaceChildren(stage, dock);
  v.addEventListener("click", () => { if (scPlayerOn()) togglePlay(); });
  v.addEventListener("dblclick", () => { d.fullscreenElement ? d.exitFullscreen() : v.requestFullscreen(); });
  scPopKeys(win, d);       // not while typing in the marker box there
  // What this page's own listeners do for the moved nodes: a box's backdrop
  // closes it only on a press that started there (app.js), and a click away
  // closes the speed menu (marks.js).
  d.addEventListener("pointerdown", (e) => { PRESSED_ON = e.target; }, true);
  d.addEventListener("click", (e) => {
    if (e.target.classList?.contains("modal") && PRESSED_ON !== e.target) e.stopPropagation();
  }, true);
  d.addEventListener("click", (ev) => {
    if (!$("mkSpeedMenu").hidden && !ev.target.closest(".speed-ctl")) closeSpeedMenu();
  });
  win.addEventListener("resize", scPopRedraw);
  win.addEventListener("pagehide", () => scPopIn());
  Object.assign(SC_POP, { win, video: v, note, dock });
  // The timeline (when a recording is open; scHost puts it here otherwise)
  // and the marker box, so M's note is typed where the timeline is.
  popDoc = d;
  const box = $("mkEditModal");
  SC_POP.boxHome = [box.parentNode, box.nextSibling];
  d.body.append(box);
  if (E.hosted) dock.append($("timelinePanel"));
  scPopRedraw();
  // Closing it (the X) shows up here; its place and size are kept for next time.
  SC_POP.timer = setInterval(() => {
    if (SC_POP.win.closed) { scPopIn(); return; }
    scPopSaveGeo();
    scPopWatch();
  }, 700);
  $("scVidPanel").classList.add("out");
  $("scPopNote").hidden = false;
  const b = $("scPopBtn");
  b.setAttribute("aria-pressed", "true");
  b.title = "Bring the video and timeline back";
  b.setAttribute("aria-label", b.title);
  scPopFeed();
}

function scPopSaveGeo() {
  const w = SC_POP.win;
  if (!w || w.closed || w.document.fullscreenElement) return;
  const g = { left: w.screenX, top: w.screenY, width: w.innerWidth, height: w.innerHeight };
  if (JSON.stringify(g) === JSON.stringify(scPopGeo)) return;
  scPopGeo = g;
  try { localStorage.setItem("script.popout.tl", JSON.stringify(g)); } catch {}
}

function scPopIn() {
  const win = SC_POP.win;
  if (!win) return;
  clearInterval(SC_POP.timer);
  scPopSaveGeo();
  // The borrowed nodes come home first, while the window's still there.
  const panel = $("timelinePanel");
  if (panel.ownerDocument !== document) $("scPlayer").append(panel);
  const [parent, next] = SC_POP.boxHome;
  parent.insertBefore($("mkEditModal"), next);
  popDoc = null;
  SC_POP.video.srcObject?.getTracks().forEach((t) => t.stop());
  Object.assign(SC_POP, { win: null, video: null, note: null, dock: null, boxHome: null, timer: 0, cv: null });
  SC_WATCH.src = null;
  if (!win.closed) win.close();
  $("scVidPanel").classList.remove("out");
  $("scPopNote").hidden = true;
  const b = $("scPopBtn");
  b.setAttribute("aria-pressed", "false");
  b.title = "Pop the video and timeline out into their own window (for another monitor)";
  b.setAttribute("aria-label", "Pop the video out");
  scFit();
  scPopRedraw();
}

// The window's picture: a fresh copy each time the player loads a recording
// (a copy stops following on a new source), and the player's "Loading…" when
// it has none.
function scPopFeed() {
  if (!scPopped()) return;
  const v = SC_POP.video;
  v.srcObject?.getTracks().forEach((t) => t.stop());
  v.srcObject = null;
  if (scPlayerOn() && vid.readyState > 0) {
    try { v.srcObject = vid.captureStream(); } catch {}
  }
  const wait = $("scVidWait");
  SC_POP.note.textContent = wait.hidden ? "" : wait.textContent;
  SC_POP.win.document.title = `${$("scTitle").textContent || "Script"} · video`;
}

/* The window's picture can stick after a pause and play: the sound and the
   playhead run on, the window shows one frame (2026-10-29; a clean Chrome
   wouldn't do it). Popping it back in and out cured it, so this does the same
   on its own: while playing, a tiny thumbnail of the player and of the copy
   each tick, and when the player's picture moves but the copy's hasn't for two
   ticks, a fresh copy. If instead the player itself stopped decoding (time
   runs, no new frames), a seek to where it is gets it going. Each one goes to
   marks_playback.log, to find out which of the two Chrome is doing. */
const SC_WATCH = { cv: null, src: null, pop: null, still: 0, frames: 0, t: 0, fixedAt: 0 };

function scThumb(video, cv) {
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, cv.width, cv.height);
  return ctx.getImageData(0, 0, cv.width, cv.height).data.join();
}

function scPopWatch() {
  const v = SC_POP.video, w = SC_WATCH;
  if (!scPlayerOn() || vid.paused || vid.seeking || vid.readyState < 3 || !v.srcObject) { w.src = null; return; }
  w.cv ||= Object.assign(document.createElement("canvas"), { width: 32, height: 18 });
  SC_POP.cv ||= Object.assign(SC_POP.win.document.createElement("canvas"), { width: 32, height: 18 });
  let src, pop;
  try { src = scThumb(vid, w.cv); pop = scThumb(v, SC_POP.cv); } catch { return; }
  const frames = vid.getVideoPlaybackQuality().totalVideoFrames, t = vid.currentTime;
  const first = w.src === null;
  w.still = !first && src !== w.src && pop === w.pop ? w.still + 1 : 0;
  const notDecoding = !first && frames === w.frames && t - w.t > 0.5;    // a tick at 1x is 0.7s
  Object.assign(w, { src, pop, frames, t });
  if (performance.now() - w.fixedAt < 3000 || (w.still < 2 && !notDecoding)) return;
  w.fixedAt = performance.now();
  w.still = 0;
  post("/api/marks/playback-log", {
    when: new Date().toISOString(), browser: navigator.userAgent, file: MK.name,
    popout: notDecoding ? "player stopped decoding: seeked in place" : "window's copy froze: fresh copy",
    t: +t.toFixed(2), frames, rate: vid.playbackRate, hidden: document.hidden, win_hidden: SC_POP.win.document.hidden,
    track: v.srcObject.getVideoTracks().map((k) => k.readyState + (k.muted ? "/muted" : "")).join(),
  }).catch(() => {});
  if (notDecoding) vid.currentTime = t;
  else scPopFeed();
}

$("scPopBtn").addEventListener("click", () => (scPopped() ? scPopIn() : scPopOut()));
$("scPopBack").addEventListener("click", scPopIn);
vid.addEventListener("loadeddata", scPopFeed);
vid.addEventListener("emptied", scPopFeed);
new MutationObserver(scPopFeed).observe($("scVidWait"),
  { attributes: true, attributeFilter: ["hidden"], childList: true, characterData: true, subtree: true });
window.addEventListener("pagehide", () => { if (scPopped()) SC_POP.win.close(); });

// The player's marker list changed (M, a drag, the phone): show it here now
// rather than on the next poll.
function scMarkersFromPlayer(st) {
  if (!SC.script || !st.clip_id) return;
  const r = SC.recs.find((x) => x.clip_id === st.clip_id);
  if (!r) return;
  scSetRecMarkers(r.n, st);
  renderScMarkers();
  if (SC.wantSel && r.n === SC.rec && markerById(SC.wantSel)) scSelect(SC.wantSel);
}

/* The columns: the gaps between them drag (or take the arrow keys) to resize,
   remembered in this browser. The grid fills the window down to the timeline. */
const SC_COLS = { left: 300, right: 380 };
try { Object.assign(SC_COLS, JSON.parse(localStorage.getItem("script.cols") || "{}")); } catch {}

function scApplyCols() {
  $("scGrid").style.setProperty("--sc-left", `${SC_COLS.left}px`);
  $("scGrid").style.setProperty("--sc-right", `${SC_COLS.right}px`);
}

function scResize(side, w) {
  const grid = $("scGrid").clientWidth;
  const other = side === "left" ? SC_COLS.right : (SC.doc === "script" ? SC_COLS.left : 0);
  const max = Math.max(260, grid - other - 360 - 24);
  SC_COLS[side] = Math.round(clamp(w, side === "left" ? 220 : 300, max));
  scApplyCols();
}

const scSaveCols = () => { try { localStorage.setItem("script.cols", JSON.stringify(SC_COLS)); } catch {} };

for (const sp of document.querySelectorAll("#scGrid .sc-split")) {
  const side = sp.dataset.split;
  const sign = side === "left" ? 1 : -1;
  sp.tabIndex = 0;
  sp.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    sp.setPointerCapture(ev.pointerId);
    sp.classList.add("on");
    const x0 = ev.clientX;
    const w0 = SC_COLS[side];
    const move = (e) => scResize(side, w0 + sign * (e.clientX - x0));
    const up = () => {
      sp.classList.remove("on");
      sp.removeEventListener("pointermove", move);
      sp.removeEventListener("pointerup", up);
      sp.removeEventListener("pointercancel", up);
      scSaveCols();
    };
    sp.addEventListener("pointermove", move);
    sp.addEventListener("pointerup", up);
    sp.addEventListener("pointercancel", up);
  });
  sp.addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    ev.preventDefault();
    ev.stopPropagation();
    scResize(side, SC_COLS[side] + sign * (ev.key === "ArrowRight" ? 20 : -20));
    scSaveCols();
  });
}

function scFit() {
  if ($("scWork").hidden) return;
  const grid = $("scGrid");
  const top = grid.getBoundingClientRect().top + window.scrollY;
  const tl = $("scPlayer").offsetHeight;
  grid.style.height = `${Math.max(440, Math.round(window.innerHeight - top - (tl ? tl + 14 : 0) - 16))}px`;
}
window.addEventListener("resize", scFit);
new ResizeObserver(scFit).observe($("scPlayer"));

/* Which doc is open: Markers and 1 · But / Therefore drop the beats column,
   2 · Script has it on the left. */
function scSetDoc(d, focus = true) {
  if (d === "markers" && SC.mk.off) d = "beats";
  const listWas = scListShown();
  SC.doc = d;
  const script = d === "script";
  for (const k of SC_STEPS) scBox(k).parentElement.hidden = k !== d;
  for (const b of $("scDocTabs").children) {
    const on = b.dataset.doc === d;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  }
  $("scBeatsPanel").hidden = !script;
  document.querySelector('#scGrid .sc-split[data-split="left"]').hidden = !script;
  $("scGrid").classList.toggle("step1", !script);
  $("scBeat").hidden = d !== "beats";
  for (const id of ["scHead", "scBold", "scItal"]) $(id).hidden = d === "beats";
  const o = $("scOutline");
  o.hidden = d === "markers";
  o.textContent = script ? "Outline from beats" : "Outline from markers";
  o.title = script ? "Every beat's number (\"[Beat 1]\", …), a blank line apart, where the cursor is"
    : "Every marker (the filtered ones), one line each, where the cursor is";
  scRenderMkView();
  if (scListShown() && !listWas) renderScMarkers();   // the list was left empty while hidden
  renderScBeats();
  renderScSections();
  scWords();
  scCaret();
  if (focus) scBox().focus();
}

for (const b of $("scDocTabs").children) b.addEventListener("click", () => scSetDoc(b.dataset.doc));

function scStatus() {
  const docs = Object.values(SC.docs);
  const s = $("scStatus");
  s.textContent = docs.some((d) => d.saving) ? "Saving…" : docs.some((d) => d.dirty) ? "Editing" : "Saved";
  s.classList.toggle("busy", docs.some((d) => d.saving || d.dirty));
}

// A header's "#" isn't a word.
const scWordCount = (text) => text.split(/\s+/).filter((w) => w && !/^#+$/.test(w)).length;

function scWords() {
  if (SC.doc === "markers") { $("scWords").textContent = scMkMeta(); return; }
  const text = scBox().value;
  const words = scPlural(scWordCount(text), "word");
  $("scWords").textContent = SC.doc === "beats" ? `${scPlural(scBeatCount(SC.beats), "beat")} · ${words}` : words;
}

// The marker notes: how many markers, and how much you've written around them.
function scMkMeta() {
  const own = $("scMkDoc").value.split("\n").filter((l) => !SC_MK_LEAD.test(l) && !SC_HEAD_LINE.test(l)).join(" ");
  const w = scWordCount(own);
  return scPlural(SC.markers.length, "marker") + (w ? ` · ${scPlural(w, "word")} of notes` : "");
}

/* The tabs' lines: how many markers, how many beats and how many of the
   markers they have, and how far the script has got. */
function scStepMeta() {
  $("scStepMeta0").textContent = scMkMeta();
  const nb = scBeatCount(SC.beats);
  const total = SC.markers.length;
  const inBeats = SC.markers.filter((m) => SC.found.beats.has(m.id)).length;
  $("scStepMeta1").textContent = scPlural(nb, "beat") +
    (total ? ` · ${inBeats.toLocaleString()} of ${total.toLocaleString()} markers in it` : "");
  const w = scWordCount($("scText").value);
  $("scStepMeta2").textContent = (SC.reach?.beat ? `reaches beat ${SC.reach.beat} of ${nb} · ` : "") + scPlural(w, "word");
}

/* Saving: a moment after typing stops, on leaving, and on Ctrl+S. */
function scQueueSave(d) {
  const s = SC.docs[d];
  s.dirty = true;
  scStatus();
  clearTimeout(s.timer);
  s.timer = setTimeout(() => scSave(d), 800);
}

async function scSave(d) {
  const s = SC.docs[d];
  clearTimeout(s.timer);
  // Taken now: leaving the script (Back, the menu) lets go of SC.script while this waits.
  const id = SC.script?.id;
  if (!id) return;
  if (s.saving) { await s.saving; if (!s.dirty) return; }
  const text = scJoin(scBox(d).value, s.paint, d === "markers" ? scMkKnown() : null);
  s.dirty = false;
  s.saving = (async () => {
    try {
      const res = await post("/api/scripts/doc", { id, doc: d, text, base: s.sig });
      if (SC.script && SC.script.id === id) s.sig = res.sig;
      if (res.conflict) {
        scMsg(`${SC_DOCS[d].label}: another window saved a different version at the same time. Yours is ` +
          `the one here; the other is kept as "${res.conflict}" in the script's Dropbox folder.`);
      }
    } catch (e) {
      s.dirty = true;
      scMsg(`Couldn't save the ${SC_DOCS[d].label}: ${e.message} (it'll try again as you type)`);
    }
  })();
  scStatus();
  await s.saving;
  s.saving = null;
  scStatus();
}

const scSaveAll = () =>
  Promise.all(Object.keys(SC_DOCS).filter((d) => SC.docs[d].dirty).map((d) => scSave(d)));

for (const d of SC_STEPS) {
  const ta = scBox(d);
  if (!ta.isRich) ta.addEventListener("scroll", () => { ta.previousElementSibling.scrollTop = ta.scrollTop; });
  ta.addEventListener("input", () => {
    scPaintEdit(d);
    scHighlight(ta);
    scQueueSave(d);
    scWords();
    scCaret();
    if (d === "beats") scBeatsChanged(false);
    scRefreshSoon();
  });
  ta.addEventListener("keyup", scCaret);
  ta.addEventListener("click", scCaret);
  ta.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") { ev.preventDefault(); scSave(d); }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") { ev.preventDefault(); scGoto(); }
  });
}

/* Another window changed one: take theirs unless you're mid-edit, then yours
   wins on the next save and theirs is kept beside it. Every recording's
   markers are looked at too (the phone adds them). */
async function scPoll() {
  if (!SC.script || document.hidden) return;
  const id = SC.script.id;
  const recs = SC.recs.filter((r) => !r.missing);
  try {
    const [beats, script, notes, ...states] = await Promise.all([
      api(scDocUrl(id, "beats", SC.docs.beats.sig || "")),
      api(scDocUrl(id, "script", SC.docs.script.sig || "")),
      SC.mk.off ? null : api(scDocUrl(id, "markers", SC.docs.markers.sig || "")).catch(() => null),
      ...recs.map((r) => api(scStateUrl(r, SC.byRec.get(r.n)?.sig || "")).catch(() => null)),
    ]);
    if (!SC.script || SC.script.id !== id) return;
    scTake("beats", beats);
    scTake("script", script);
    if (notes) scTake("markers", notes);
    let changed = false;
    recs.forEach((r, i) => {
      if (states[i] && !states[i].same) { scSetRecMarkers(r.n, states[i]); changed = true; }
    });
    if (changed) renderScMarkers();
  } catch { /* offline for a moment; next round */ }
}

function scTake(d, got) {
  const s = SC.docs[d];
  if (got.same || s.dirty || s.saving) return;
  s.sig = got.sig;
  const ta = scBox(d);
  const [text, paint, known] = scSplit(got.text);
  if (d === "markers") scMkTakeKnown(known, false);
  if (ta.value === text && JSON.stringify(paint) === JSON.stringify(s.paint)) return;
  if (scMenuAt?.d === d) scCloseMenu();
  const at = ta.selectionStart;
  ta.value = text;
  Object.assign(s, { paint, prev: ta.value });
  scHighlight(ta);
  ta.setSelectionRange(Math.min(at, ta.value.length), Math.min(at, ta.value.length));
  if (d === SC.doc) { scWords(); scCaret(); }
  if (d === "beats") scBeatsChanged(false);
  // Theirs could have older marker lines, or miss some: put them right.
  if (d === "markers") { scMkSync("open"); scHighlight(ta); }
  scRefreshSoon();
  scMsg(`Updated the ${d === "script" ? "script" : SC_DOCS[d].label} with changes saved elsewhere.`);
}

/* After typing: the lists, how far the script has got and the sections, a
   moment later (the markers list is long). */
function scRefreshSoon() {
  clearTimeout(SC.later);
  SC.later = setTimeout(scRefreshViews, 350);
}

function scRefreshViews() {
  if (!SC.script) return;
  scReachNow();
  renderScBeats();
  renderScSections();
  renderScMarkers();
}

/* ---------------- markers ---------------- */

// A marker as put in a doc: "[0:40] dies to lava [FM TT]", or with its
// recording's number, "[2 · 0:40] ...". Its tags were in ( ) before
// 2026-10-14 (old: that form, to still know those lines); plain: without the
// number, as recording 1's went in before the script had another. bare: no
// "(no note)" for a marker without one (the marker notes' lines).
function scLine(m, old = false, plain = false, bare = false) {
  const r = scRegion(m);
  const when = r ? `${fmtTime(r[0])} to ${fmtTime(r[1])}` : fmtTime(m.t);
  const lab = !plain && scLabeled() ? `${m.rn} ${SC_DOT} ` : "";
  const sfx = m.tags.filter((t) => t.suffix).map((t) => t.suffix).join(" ");
  const note = m.note || (bare ? "" : "(no note)");
  const tags = sfx ? (old ? `(${sfx})` : `[${sfx}]`) : "";
  return `[${lab}${when}]${note ? ` ${note}` : ""}${tags ? ` ${tags}` : ""}`;
}
const scMkLine = (m, plain = false) => scLine(m, false, plain, true);

/* Every marker of every recording, under the beat its time falls in (the
   ones before the first beat on top). A marker the But / Therefore doesn't
   have is flagged, one that's in the script ticked. */
function renderScMarkers() {
  // A marker's note changed, or one came or went: the notes' lines and the
  // docs' links follow.
  scMkSync("markers");
  for (const d of Object.keys(SC_DOCS)) scHighlight(scBox(d));
  scStepMeta();
  const box = $("scMarkers");
  const total = SC.markers.length;
  const list = scListShown();
  const shown = list ? SC.markers.filter(scPasses) : SC.markers;
  $("scCount").textContent = !total ? "" : shown.length !== total
    ? `${shown.length.toLocaleString()} of ${total.toLocaleString()}` : total.toLocaleString();
  if (!list) {
    box.replaceChildren();          // drawn again when the list shows
    return;
  }
  const scroll = box.scrollTop;
  box.replaceChildren();
  renderScFilter();
  if (!total) {
    box.append(el("div", "empty-seg", "No markers on these recordings yet. Add some on the player (M) or on your phone."));
    return;
  }
  if (!shown.length) {
    box.append(el("div", "empty-seg", SC.notInBeats ? "The But / Therefore has every marker that's left." : "No markers with those tags."));
    return;
  }
  const labeled = scLabeled();
  const haveBeats = SC.order.length > 0;
  let group = null;
  let gBeat;
  for (const m of shown) {
    const b = haveBeats ? scBeatAt(scKey(m.rn, m.t)) : null;
    const bn = b ? b.n : 0;
    if (!group || bn !== gBeat) {
      gBeat = bn;
      group = el("div", "sc-mgroup");
      group.dataset.beat = String(bn);
      const head = el("div", "sc-mghead");
      if (b) {
        const i = SC.order.indexOf(b);
        const next = SC.order[i + 1];
        head.append(el("span", "sc-mgttl", `Beat ${b.n}`),
          el("span", "sc-mgrange", next ? `${scWhenKey(b.key)} to ${scWhenKey(next.key)}` : `${scWhenKey(b.key)} on`));
        head.title = "Click to pick this beat";
        head.addEventListener("click", () => scPickBeat(b.n));
      } else {
        head.append(el("span", "sc-mgttl", haveBeats ? "Before beat 1" : "No beats yet"));
      }
      group.append(head);
      box.append(group);
    }
    group.append(scMarkerRow(m, labeled));
  }
  box.scrollTop = scroll;
  scMarkLit();
}

function scMarkerRow(m, labeled) {
  const row = el("div", "mk-row sc-row" + (scPlayerOn() && m.rn === SC.rec && m.id === MK.selected ? " sel" : ""));
  row.dataset.id = m.id;
  row.style.setProperty("--mc", colorHex(m.color));
  row.title = "Click to watch it" + (m.name ? `\nIn Premiere: ${m.name}` : "");
  row.append(el("span", "mk-time", (labeled ? `${m.rn} ${SC_DOT} ` : "") + fmtTime(m.t, true)));
  const note = el("span", m.note ? "mk-note" : "mk-note dim", m.note || "No note");
  const r = scRegion(m);
  if (r) note.prepend(el("span", "mk-len", fmtLen(r[1] - r[0])));
  row.append(note);
  row.append(suffixChips(m));
  if (SC.order.length && !SC.found.beats.has(m.id)) {
    const skip = el("span", "sc-skip", "Not in beats");
    skip.title = "The But / Therefore doesn't have this marker";
    row.append(skip);
  }
  if (SC.found.script.has(m.id)) {
    const tick = el("span", "sc-tick");
    tick.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"></path></svg>';
    tick.title = "In the script";
    row.append(tick);
  }
  const add = btn("+", "mk-edit sc-add", (ev) => { ev.stopPropagation(); scAddMarker(m); });
  add.title = SC.doc === "beats"
    ? "Put this marker in the But / Therefore: on the cursor's line if it's an empty But or Therefore, else after it"
    : "Put this marker in the script where the cursor is";
  add.setAttribute("aria-label", "Put this marker in");
  row.append(add);
  row.addEventListener("click", async () => {
    await scWatch(r ? r[0] : Math.max(0, m.t - 2), m.rn);
    scSelect(m.id);
  });
  return row;
}

/* The picked marker is the player's own (MK.selected, marks.js): its flag on
   the timeline and its row here light up together, and I / O, Enter and
   Delete work on it as in the Markers tab. Picking one anywhere (its row, its
   flag, its link in a doc, Shift+M) brings the list to it (and drops a filter
   hiding it), scrolling just the list. */
function scSyncSel() {
  const sel = scPlayerOn() ? MK.selected : null;
  for (const row of $("scMarkers").querySelectorAll(".sc-row")) row.classList.toggle("sel", !!sel && row.dataset.id === sel);
  for (const mk of $("scMkDoc").querySelectorAll("mark.hl-mk[data-id]")) mk.classList.toggle("sel", !!sel && mk.dataset.id === sel);
}

function scReveal(id) {
  const m = SC.markers.find((x) => x.id === id);
  if (!m || $("scWork").hidden) return;
  if (scListShown() && !scPasses(m)) { SC.filter.clear(); SC.notInBeats = false; renderScMarkers(); }
  scSyncSel();
  if (scListShown()) revealIn($("scMarkers"), id);   // marks.js
  // Its line in the notes, brought to the middle if it's out of view.
  const mk = scMkDocShown() && scMkMarkOf(id);
  if (!mk) return;
  const box = $("scMkDoc");
  const b = box.getBoundingClientRect();
  const r = mk.getBoundingClientRect();
  if (r.top < b.top || r.bottom > b.bottom) {
    const top = box.scrollTop + (r.top - b.top) - (b.height - r.height) / 2;
    const far = Math.abs(top - box.scrollTop) > box.clientHeight * 2;
    box.scrollTo({ top, behavior: far ? "auto" : "smooth" });
  }
}

function scSelect(id) {
  const m = SC.markers.find((x) => x.id === id);
  SC.wantSel = null;
  if (scPlayerOn() && m && m.rn === SC.rec) {
    if (markerById(id)) {
      MK.selected = id;
      renderList();
      renderFlags();
      renderMiniTicks();
    } else SC.wantSel = id;   // the player's list is still loading (just opened): picked when it comes
  }
  scReveal(id);
}

function renderScFilter() {
  const b = $("scFilterBtn");
  const n = SC.filter.size + (SC.notInBeats ? 1 : 0);
  b.textContent = n ? `Filter · ${n}` : "Filter";
  b.classList.toggle("on", n > 0);
  b.setAttribute("aria-expanded", String(SC.filterOpen));
  const box = $("scFilter");
  box.hidden = !SC.filterOpen;
  if (!SC.filterOpen) return;
  box.replaceChildren();
  // The ones still to write from: not in the But / Therefore yet.
  const skip = btn("Not in beats", "mk-chip sc-chip-skip", () => { SC.notInBeats = !SC.notInBeats; renderScMarkers(); });
  skip.setAttribute("aria-pressed", String(SC.notInBeats));
  box.append(skip);
  const seen = new Map();
  let untagged = false;
  for (const m of SC.markers) {
    if (!m.tags.length) untagged = true;
    for (const t of m.tags) if (!seen.has(t.id)) seen.set(t.id, t);
  }
  const chip = (id, name, suffix, t) => {
    const c = btn("", "mk-chip", () => {
      if (SC.filter.has(id)) SC.filter.delete(id); else SC.filter.add(id);
      renderScMarkers();
    });
    c.setAttribute("aria-pressed", String(SC.filter.has(id)));
    c.append(el("span", null, name));
    if (suffix) c.append(el("span", "sfx", suffix));
    tintTag(c, t);
    return c;
  };
  for (const t of seen.values()) box.append(chip(t.id, t.name, t.suffix, t));
  if (untagged) box.append(chip(NO_TAG, "No tag"));
}

$("scFilterBtn").addEventListener("click", () => {
  SC.filterOpen = !SC.filterOpen;
  renderScFilter();
});

function scRenderFollow() {
  const b = $("scFollow");
  b.setAttribute("aria-pressed", String(SC.follow));
  b.classList.toggle("on", SC.follow);
}
$("scFollow").addEventListener("click", () => {
  SC.follow = !SC.follow;
  try { localStorage.setItem("script.follow", SC.follow ? "1" : "0"); } catch {}
  scRenderFollow();
  if (SC.follow && SC.lit != null) scRevealGroup(SC.lit);
});
scRenderFollow();

/* Watch a moment: the player goes to that recording (if it's another), jumps
   there (the timeline follows) and plays. play false: just goes there. */
async function scWatch(t, n = SC.rec, play = true) {
  if (n !== SC.rec) {
    const r = scRecOf(n);
    if (!r) { scMsg(`This script has no recording ${n}.`); return false; }
    if (!(await scSwitchRec(n))) return false;
  }
  if (!scPlayerOn()) return false;
  seekTo(t);                    // marks.js
  if (play && vid.paused) togglePlay(); // editor.js
  return true;
}

/* Typed in (execCommand), so the textarea's own undo (Ctrl+Z) takes it back
   out. "" deletes the selection. */
function scType(ta, text) {
  if (ta.isRich) {
    ta.focus();
    ta.insert(text);
    return;
  }
  ta.focus();
  if (!document.execCommand(text ? "insertText" : "delete", false, text)) {
    ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, "end");
    ta.dispatchEvent(new Event("input"));
  }
}

/* Whole lines: with the cursor partway along a line they go after that line,
   never into the middle of it. */
function scInsert(ta, text) {
  ta.focus();
  const v = ta.value;
  const a = ta.selectionStart;
  if (a === ta.selectionEnd && a > 0 && v[a - 1] !== "\n") {
    const eol = v.indexOf("\n", a);
    const at = eol < 0 ? v.length : eol;
    ta.setSelectionRange(at, at);
    text = "\n" + text.replace(/\n$/, "");
  }
  scType(ta, text);
}

// The line the cursor is on, as [start, end) in the text.
function scLineAt(v, pos) {
  const a = v.lastIndexOf("\n", pos - 1) + 1;
  const b = v.indexOf("\n", pos);
  return [a, b < 0 ? v.length : b];
}

/* In the But / Therefore, a marker fills the cursor's line when it's an empty
   "But:" or "Therefore:" (lay out the beat, then point it at the moment);
   anywhere else it's a line of its own, like in the script. A selection
   inside that line counts too (Ctrl+Z leaves the "But: " it brings back
   selected). */
function scAddMarker(m) {
  // The notes have every marker already: show its line instead.
  if (SC.doc === "markers") { scReveal(m.id); return; }
  const ta = scBox();
  if (SC.doc === "beats") {
    const v = ta.value;
    const [a, b] = scLineAt(v, ta.selectionStart);
    const line = v.slice(a, b);
    const hit = BEAT_RE.exec(line);
    if (hit && ta.selectionEnd <= b && !line.slice(hit[0].length).trim()) {
      ta.focus();
      ta.setSelectionRange(b, b);
      scType(ta, (/\s$/.test(line) ? "" : " ") + scLine(m));
      return;
    }
  }
  scInsert(ta, scLine(m) + "\n");
}

$("scOutline").addEventListener("click", () => {
  if (SC.doc === "script") {
    if (!SC.beats.length) { scMsg("No But / Therefore yet. Write it in 1 · But / Therefore first."); return; }
    scInsert(scBox(), SC.beats.map(scBeatInto).join("\n\n") + "\n");
    return;
  }
  const list = SC.markers.filter(scPasses);
  if (!list.length) { scMsg("No markers to outline (check the filter)."); return; }
  scInsert(scBox(), list.map((m) => `- ${scLine(m)}`).join("\n") + "\n");
});

/* ---------------- marker notes ----------------
   The markers panel's Notes: a doc (markers.md) with every marker of every
   recording as a line, "[0:40] dies to lava [FM]" (as + puts it in a doc),
   under its recording's title ("## ...") when the script has more than one,
   and whatever you type around them kept, formatted like the script (# / ##
   headers, Ctrl+B, Ctrl+I, right-click colors). A line is a marker's when it
   starts with that marker's time in its recording (a second off still
   counts), one line per marker.

   Typing on a marker's line changes that marker, a moment after you stop:
   its note is the text after the time, its tags the "[FM TT]" at the end
   (when every word there is a tag's suffix). Bold and italic stay in the doc,
   not in the note. The time is the timeline's to change, so a time typed over
   goes back to the marker's. Markers made elsewhere (M, the phone) go in at
   their time in their recording, one changed elsewhere has its line written
   again (unless you've changed that line since), and one deleted elsewhere
   has its line taken out (deleted while the script wasn't open too: which
   line was which marker is saved with the notes). Deleting a marker's line here doesn't delete the
   marker: the line comes back when you leave the doc. The line the cursor is
   on is never rewritten under you. Hover a marker's line for + to put it in
   the doc being written. */

const SC_MK_LEAD = new RegExp(`^\\[${R_PART}(${T_PART})(?:\\s+to\\s+${T_PART})?\\]`);
const SC_HEAD_LINE = /^#{1,2}[ \t]/;
const scBracket = (line) => line.slice(0, line.indexOf("]") + 1);
const scSquash = (s) => String(s || "").split(/\s+/).filter(Boolean).join(" ");   // as the server keeps a note
const scSameSet = (a, b) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

function scMkReset(off = false) {
  SC.mk = {
    off,                  // the server has no marker notes (older than this page): List only
    known: new Map(),     // marker id -> {text, rn}: its line as of the last time it matched
    pending: new Set(),   // markers being saved from here
    own: null,            // line start -> marker id, as last drawn
    timer: 0,
    busy: false,          // the sync is editing the doc
    saved: "",            // known as last saved with the doc
  };
}
scMkReset(true);

/* known goes in the notes' file, so a marker deleted while the script wasn't
   open (the recording's workspace, the phone) still has its line taken out
   when it's next opened. */
function scMkKnown() {
  if (SC.mk.off || !SC.mk.known.size) return null;
  return Object.fromEntries([...SC.mk.known].map(([id, k]) => [id, [k.rn, k.text]]));
}

// From the file: on opening, as it was (recordings no longer in the script
// left out); saved elsewhere, the ones not known here added.
function scMkTakeKnown(known, open) {
  if (!known || typeof known !== "object") return;
  const recs = new Set(SC.recs.map((r) => r.n));
  for (const [id, k] of Object.entries(known)) {
    if (!Array.isArray(k) || typeof k[1] !== "string" || !recs.has(k[0])) continue;
    if (open || !SC.mk.known.has(id)) SC.mk.known.set(id, { rn: k[0], text: k[1] });
  }
  if (open) SC.mk.saved = JSON.stringify(scMkKnown());
}

// Where the notes are: on their own tab in the middle, else in the markers
// panel when it's on Notes. The list shows whenever the panel isn't the notes.
const scMkMid = () => SC.doc === "markers" && !SC.mk.off;
const scMkDocShown = () => !SC.mk.off && (SC.doc === "markers" || SC.mkView === "notes");
const scListShown = () => !scMkDocShown() || scMkMid();

/* Every line of the notes that starts with a marker's time, and whose it is:
   first the lines that are a marker's exactly (as written now, or as it was
   last matched), then by the time (as written), then by a time a second off. */
function scMkLines(v) {
  const whole = new Map();    // a marker's whole line -> its markers
  const bracket = new Map();  // "[2 · 0:40]" -> its markers
  const byRec = new Map();
  const labeled = scLabeled();
  const put = (map, k, m) => map.set(k, [...(map.get(k) || []), m]);
  for (const m of SC.markers) {
    // As written now, and with the "(no note)" lines had before 2026-10-28.
    const ls = [scMkLine(m), scLine(m)];
    if (labeled && m.rn === 1) ls.push(scMkLine(m, true), scLine(m, false, true));
    const was = SC.mk.known.get(m.id)?.text;
    for (const l of new Set([...ls, ...(was ? [was] : [])])) put(whole, l, m);
    for (const l of new Set(ls.map(scBracket))) put(bracket, l, m);
    put(byRec, m.rn, m);
  }
  const out = [];
  let pos = 0;
  for (const line of v.split("\n")) {
    const hit = SC_MK_LEAD.exec(line);
    if (hit) out.push({ a: pos, b: pos + line.length, text: line, lead: hit[0], id: null });
    pos += line.length + 1;
  }
  const taken = new Set();
  const claim = (l, list) => {
    const m = (list || []).find((x) => !taken.has(x.id));
    if (!m) return;
    l.id = m.id;
    taken.add(m.id);
  };
  for (const l of out) claim(l, whole.get(l.text));
  for (const l of out) if (!l.id) claim(l, bracket.get(l.lead));
  for (const l of out) {
    if (l.id) continue;
    const hit = SC_MK_LEAD.exec(l.text);
    const t = parseTime(hit[2]);
    let best = null;
    let bestD = 1.01;
    for (const x of byRec.get(hit[1] ? Number(hit[1]) : 1) || []) {
      if (taken.has(x.id)) continue;
      const r = scRegion(x);
      const d = Math.min(Math.abs(x.t - t), r ? Math.abs(r[0] - t) : Infinity);
      if (d < bestD) { bestD = d; best = x; }
    }
    if (best) claim(l, [best]);
  }
  return out;
}

/* A marker's line read back: its note and its tags (ids). Bold (Ctrl+B's
   **) is the doc's, not the note's; a single *...* stays, as notes from the
   phone use it for actions ("*gulp*"). raw: the note with its ** left in, for
   a note that has them itself. */
function scMkParse(line, lead, m) {
  let rest = line.slice(lead.length);
  const raw = scMkNoteOf(rest, m).note;
  const stars = new Set();
  for (const r of scEmphRanges(rest)) {
    if (!r.b) continue;
    for (let j = 0; j < 2; j++) { stars.add(r.s + j); stars.add(r.e - 1 - j); }
  }
  if (stars.size) rest = Array.from(rest, (c, j) => (stars.has(j) ? "" : c)).join("");
  return { ...scMkNoteOf(rest, m), raw };
}

// The text after a marker's time -> {note, tags}.
function scMkNoteOf(rest, m) {
  rest = rest.trim();
  const bySfx = new Map();
  for (const t of [...m.tags, ...SC.tags]) if (t.suffix) bySfx.set(t.suffix.toLowerCase(), t);
  let sfx = [];
  const tm = /\s*[[(]([^[\]()]*)[\])]$/.exec(rest);
  if (tm) {
    const words = tm[1].trim().split(/\s+/).filter(Boolean);
    if (words.length && words.every((w) => bySfx.has(w.toLowerCase()))) {
      sfx = words.map((w) => bySfx.get(w.toLowerCase()));
      rest = rest.slice(0, tm.index).trim();
    }
  }
  const tags = [...new Set([...m.tags.filter((t) => !t.suffix), ...sfx].map((t) => t.id))];
  return { note: rest === "(no note)" ? "" : scSquash(rest), tags };
}

const scMkSame = (p, m) => (p.note === scSquash(m.note) || p.raw === scSquash(m.note))
  && scSameSet(p.tags, m.tags.map((t) => t.id));

/* Brings the notes and the markers together. mode: "open" (the doc was just
   loaded: the markers win), "markers" (they changed: lines follow, new ones
   go in), "typed" (a pause in typing: changed lines go to their markers),
   "blur" (left the doc: that, and deleted marker lines come back). Returns
   whether it changed the doc. */
function scMkSync(mode) {
  if (!SC.script || SC.mk.off || SC.mk.busy) return false;
  const ta = $("scMkDoc");
  const v = ta.value;
  const here = document.activeElement === ta ? scLineAt(v, ta.selectionStart)[0] : -1;
  const lines = scMkLines(v);
  const byId = new Map(SC.markers.map((m) => [m.id, m]));
  const K = SC.mk.known;
  const edits = [];       // [start, end, new text]
  const ins = new Map();  // where -> [{key, text}], new lines
  const add = (at, key, text) => ins.set(at, [...(ins.get(at) || []), { key, text }]);
  const push = [];
  const placed = new Set();
  const ofRec = new Map(); // recording -> its lines, in the doc's order
  for (const l of lines) {
    if (!l.id) continue;
    const m = byId.get(l.id);
    placed.add(l.id);
    ofRec.set(m.rn, [...(ofRec.get(m.rn) || []), { ...l, key: scKey(m.rn, m.t) }]);
    const want = scMkLine(m);
    const p = scMkParse(l.text, l.lead, m);
    if (scMkSame(p, m)) {
      // Its time as the marker has it.
      const wl = scBracket(want);
      if (!m.note && /^\s*\(no note\)/.test(l.text.slice(l.lead.length)) && l.a !== here) {
        // Written before markers without a note were just their time.
        edits.push([l.a, l.b, want]);
        K.set(l.id, { text: want, rn: m.rn });
        continue;
      }
      const fix = l.lead !== wl && l.a !== here;
      if (fix) edits.push([l.a, l.a + l.lead.length, wl]);
      K.set(l.id, { text: fix ? wl + l.text.slice(l.lead.length) : l.text, rn: m.rn });
    } else if (mode === "open" || l.text === K.get(l.id)?.text) {
      // Changed elsewhere since this line was written: the marker's version.
      if (l.a !== here && !SC.mk.pending.has(l.id)) {
        edits.push([l.a, l.b, want]);
        K.set(l.id, { text: want, rn: m.rn });
      }
    } else if ((mode === "typed" || mode === "blur") && !SC.mk.pending.has(l.id)) {
      push.push([m, p]);
    }
  }
  // Deleted elsewhere: its line goes too, if it's as it was. (Only for a
  // recording whose markers are here: one that didn't load isn't a delete.)
  for (const [id, k] of [...K]) {
    if (byId.has(id) || !SC.byRec.has(k.rn)) continue;
    const l = lines.find((x) => !x.id && !x.gone && x.text === k.text);
    if (l && l.a === here) continue;   // the cursor's on it: once it's off it
    K.delete(id);
    if (!l) continue;
    edits.push(l.b < v.length ? [l.a, l.b + 1, ""] : [Math.max(0, l.a - 1), l.b, ""]);
    l.gone = true;
  }
  // Not in the notes: a new marker, or (leaving the doc, opening it) one whose
  // line was deleted or had its time typed over.
  let back = 0;
  let timeBack = 0;
  const fresh = new Map(); // recording -> its markers, when it has no lines yet
  for (const m of SC.markers) {
    if (placed.has(m.id)) continue;
    const old = K.get(m.id);
    if (old && mode !== "blur" && mode !== "open") continue;
    const key = scKey(m.rn, m.t);
    if (old) {
      const rest = old.text.slice(scBracket(old.text).length);
      const l = lines.find((x) => !x.id && !x.gone && !x.fixed && x.a !== here && x.text.slice(x.lead.length) === rest);
      if (l) {
        l.fixed = true;
        edits.push([l.a, l.a + l.lead.length, scBracket(scMkLine(m))]);
        K.set(m.id, { text: scBracket(scMkLine(m)) + rest, rn: m.rn });
        timeBack++;
        continue;
      }
      back++;
    }
    K.set(m.id, { text: scMkLine(m), rn: m.rn });
    const mine = ofRec.get(m.rn);
    if (!mine) { fresh.set(m.rn, [...(fresh.get(m.rn) || []), m]); continue; }
    // Before the first of its recording's lines that's later, else after the
    // last one and the notes under it.
    const next = mine.find((x) => x.key > key);
    if (next) { add(next.a, key, scMkLine(m) + "\n"); continue; }
    let end = mine[mine.length - 1].b;
    while (end < v.length) {
      const [na, nb] = scLineAt(v, end + 1);
      const t = v.slice(na, nb);
      if (!t.trim() || SC_HEAD_LINE.test(t) || SC_MK_LEAD.test(t)) break;
      end = nb;
    }
    add(end, key, "\n" + scMkLine(m));
  }
  const multi = SC.recs.length > 1;
  const title = (n) => `## ${scRecTitle(scRecOf(n) || { n })}`;
  if (fresh.size) {
    const blocks = [...fresh].sort((x, y) => x[0] - y[0])
      .map(([n, ms]) => (multi ? title(n) + "\n" : "") + ms.map((m) => scMkLine(m)).join("\n") + "\n");
    const gap = !v ? "" : v.endsWith("\n\n") ? "" : v.endsWith("\n") ? "\n" : "\n\n";
    add(v.length, Infinity, gap + blocks.join("\n"));
  }
  // With several recordings, each one's lines sit under its title: one that
  // had none (it was the only one) gets it, once.
  if (multi && (mode === "open" || fresh.size)) {
    for (const [n, mine] of ofRec) {
      const first = mine[0];
      let pos = first.a;
      let titled = false;
      while (pos > 0) {
        const [pa, pb] = scLineAt(v, pos - 1);
        const t = v.slice(pa, pb);
        if (SC_HEAD_LINE.test(t)) { titled = true; break; }
        if (SC_MK_LEAD.test(t)) break;
        pos = pa;
      }
      if (titled) continue;
      const above = first.a >= 2 && v[first.a - 2] !== "\n";   // the line above has text
      add(first.a, -Infinity, (above ? "\n" : "") + title(n) + "\n");
    }
  }
  for (const [at, list] of ins) edits.push([at, at, list.sort((x, y) => x.key - y.key).map((x) => x.text).join("")]);
  // Never an edit that changes nothing: each would be an empty Ctrl+Z step.
  const real = edits.filter(([a, b, t]) => v.slice(a, b) !== t);
  if (real.length) scMkApply(real);
  for (const [m, p] of push) scMkPush(m, p);
  const known = JSON.stringify(scMkKnown());
  if (known !== SC.mk.saved) {
    SC.mk.saved = known;
    scQueueSave("markers");
  }
  if (mode === "blur" && timeBack) scMsg("A marker's time is changed on the timeline, not in the notes, so its time went back.");
  else if (mode === "blur" && back) {
    scMsg(`Deleting a marker's line doesn't delete the marker, so ${back === 1 ? "its line is" : `${back} lines are`} back. ` +
      "Delete markers on the timeline (pick one, Delete) or on your phone.");
  }
  return real.length > 0;
}

/* A marker's time is the timeline's, so the notes don't let typing into it:
   not inside "[2 · 0:40]", not in front of it on its line, not deleting part
   of it or joining its line onto the text above. Typing there puts the
   cursor after the time instead; a selection that takes the whole time (whole
   lines) is still deleted, and the line comes back when you leave the doc.
   Right after a time, a space goes in before what's typed. */
let scMkLockSaid = 0;

function scMkGuard(a, b, ins, v) {
  const own = SC.mk.own;
  if (SC.mk.off || SC.mk.busy || !own?.size) return [a, b, ins];
  const locked = (at) => {
    if (Date.now() - scMkLockSaid > 4000) {
      scMsg("A marker's time is set by where it sits on the timeline, so it can't be typed over here. Drag the marker to move it.");
      scMkLockSaid = Date.now();
    }
    return at;
  };
  for (const s of own.keys()) {
    if (s > b) continue;
    const nl = v.indexOf("\n", s);
    const hit = SC_MK_LEAD.exec(v.slice(s, nl < 0 ? v.length : nl));
    if (!hit) continue;
    const e = s + hit[0].length;
    const after = e + (v[e] === " " ? 1 : 0);
    if (a === b) {
      if (a > s && a < e) return locked(after);
      if (a === s && !ins.endsWith("\n")) return locked(after);
      if (a === e && ins && !/^\s/.test(ins) && (e === v.length || v[e] === "\n")) return [a, b, ` ${ins}`];
      continue;
    }
    if (a < e && b > s && !(a <= s && b >= e)) return locked(null);       // part of the time
    if (b === s && a > 0 && v[a - 1] !== "\n" && !ins.endsWith("\n")) return locked(null);   // onto the line above
  }
  return [a, b, ins];
}

// The marker time at the start of pos's line in the notes, as [start, end], else null.
function scMkLeadAt(v, pos) {
  const [s, nl] = scLineAt(v, pos);
  if (!SC.mk.own?.has(s)) return null;
  const hit = SC_MK_LEAD.exec(v.slice(s, nl));
  return hit ? [s, s + hit[0].length] : null;
}

/* Makes the sync's changes as one step of the doc's undo (its highlights
   moving with them), keeping the cursor on the text it was on and the doc
   scrolled where it was. */
function scMkApply(edits) {
  const ta = $("scMkDoc");
  edits.sort((x, y) => y[0] - x[0] || y[1] - x[1]);
  const shift = (c) => {
    for (const [a, b] of edits) if (a < c && c < b) c = a;
    let d = 0;
    for (const [a, b, t] of edits) if (b <= c) d += t.length - (b - a);
    return c + d;
  };
  const [s, e] = [ta.selectionStart, ta.selectionEnd];
  const top = ta.scrollTop;
  SC.mk.busy = true;
  try {
    ta.group(() => {
      for (const [a, b, t] of edits) {
        ta.setSelectionRange(a, b);
        ta.insert(t);
      }
    });
  } finally {
    SC.mk.busy = false;
  }
  ta.setSelectionRange(shift(s), shift(e));
  ta.scrollTop = top;
}

// A marker's line was changed here: the marker takes it.
async function scMkPush(m, p) {
  const r = scRecOf(m.rn);
  if (!r || r.missing) return;
  const onPlayer = () => scPlayerOn() && SC.rec === m.rn && MK.clipId === r.clip_id;
  SC.mk.pending.add(m.id);
  try {
    const body = { clip_id: r.clip_id, id: m.id, note: p.note };
    if (!scSameSet(p.tags, m.tags.map((t) => t.id))) body.tag_ids = p.tags;
    if (onPlayer()) MK.seq++;          // marks.js: a poll in flight is older than this
    const res = await post("/api/marks/marker", body);
    SC.mk.pending.delete(m.id);
    if (!SC.script || !SC.byRec.has(m.rn)) return;
    if (onPlayer()) applyState(res.state);   // marks.js: the timeline's flags, then ours (scMarkersFromPlayer)
    else {
      scSetRecMarkers(m.rn, res.state);
      renderScMarkers();
    }
  } catch (e) {
    scMsg(`Couldn't change the marker at ${scWhen(m.rn, m.t)}: ${e.message}`);
  } finally {
    SC.mk.pending.delete(m.id);
  }
}

{
  const ta = $("scMkDoc");
  ta.addEventListener("input", () => {
    scPaintEdit("markers");
    scQueueSave("markers");
    if (SC.mk.busy) return;            // the sync's own edit: it draws once it's done
    scHighlight(ta);
    clearTimeout(SC.mk.timer);
    SC.mk.timer = setTimeout(() => {
      if (scMkSync("typed")) scHighlight(ta);
      scStepMeta();
      if (scMkMid()) scWords();
    }, 700);
  });
  ta.addEventListener("blur", () => {
    clearTimeout(SC.mk.timer);
    if (scMkSync("blur")) scHighlight(ta);
  });
  // On its own tab it's the doc being written (Go to time, the list follows);
  // in the markers panel it lights up the beat.
  const caret = () => (scMkMid() ? scCaret() : scMkCaret());
  ta.addEventListener("keyup", caret);
  ta.addEventListener("click", caret);
  ta.addEventListener("keydown", (ev) => {
    if (!(ev.ctrlKey || ev.metaKey)) return;
    if (ev.key.toLowerCase() === "s") { ev.preventDefault(); scSave("markers"); }
    if (ev.key === "Enter") {
      ev.preventDefault();
      const hit = scMkCaretTime();
      if (hit) scWatch(hit.t, hit.n);
    }
  });
}

function scMkCaretTime() {
  const ta = $("scMkDoc");
  const [a, b] = scLineAt(ta.value, ta.selectionStart);
  return scTimeIn(ta.value.slice(a, b));
}

// The cursor on a marker's line lights up the beat that marker is in.
function scMkCaret() {
  const hit = scMkCaretTime();
  if (!hit || !SC.order.length) return;
  const n = scBeatAt(scKey(hit.n, hit.t))?.n;
  if (n != null && n !== SC.lit) {
    SC.lit = n;
    scMarkLit();
  }
}

// A marker's own line in the notes (its time), not a mention of it elsewhere.
const scMkMarkOf = (id) => $("scMkDoc").querySelector(`mark.own[data-id="${CSS.escape(id)}"]`);

// Follow: the notes go to a beat's first marker (else the last one before it).
function scMkRevealBeat(n) {
  const i = SC.order.findIndex((b) => b.n === n);
  if (i < 0) return;
  const from = SC.order[i].key;
  const to = SC.order[i + 1]?.key ?? Infinity;
  let pick = null;
  for (const m of SC.markers) {
    const k = scKey(m.rn, m.t);
    if (k < from) { pick = m; continue; }
    if (k < to) pick = m;
    break;
  }
  const mk = pick && scMkMarkOf(pick.id);
  if (!mk) return;
  const box = $("scMkDoc");
  const top = box.scrollTop + mk.getBoundingClientRect().top - box.getBoundingClientRect().top - 8;
  const far = Math.abs(top - box.scrollTop) > box.clientHeight * 2;
  box.scrollTo({ top, behavior: far ? "auto" : "smooth" });
}

/* Where the notes go: the middle on the Markers tab (the panel then has the
   list, no Notes | List), else the markers panel on Notes. Moved, not copied,
   so it's one doc with one undo, kept scrolled where it was. */
function scRenderMkView() {
  const mid = scMkMid();
  const list = scListShown();
  const ed = $("scMkEd");
  const doc = $("scMkDoc");
  const there = mid ? $("scMsg").parentElement : $("scMkPanel");
  if (ed.parentElement !== there) {
    const top = doc.scrollTop;
    if (mid) there.insertBefore(ed, $("scMsg"));
    else there.append(ed);
    ed.hidden = !scMkDocShown();
    doc.scrollTop = top;
  }
  ed.hidden = !scMkDocShown();
  $("scMkTab").hidden = SC.mk.off;
  $("scGrid").classList.toggle("mkmid", mid);
  for (const b of $("scMkView").children) {
    const on = b.dataset.view === (list ? "list" : "notes");
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  }
  $("scMkView").hidden = SC.mk.off || mid;
  $("scMarkers").hidden = !list;
  $("scFilterBtn").hidden = !list;
  if (!list) SC.filterOpen = false;
  $("scFilter").hidden = !list || !SC.filterOpen;
  $("scMkAdd").hidden = true;
}

for (const b of $("scMkView").children) {
  b.addEventListener("click", () => {
    SC.mkView = b.dataset.view;
    try { localStorage.setItem("script.mkView", SC.mkView); } catch {}
    scRenderMkView();
    renderScMarkers();
    if (SC.lit != null) scRevealGroup(SC.lit, true);
  });
}

/* Hovering a marker's line: + beside it puts that marker in the doc being
   written, as the list's + does. */
let scMkHoverRaf = 0;
let scMkAddId = null;

function scMkHover(x, y) {
  const ta = $("scMkDoc");
  const b = $("scMkAdd");
  b.hidden = true;
  scMkAddId = null;
  if (scMkMid()) return;               // the notes are the doc being written: nowhere to put it
  const at = document.caretRangeFromPoint ? document.caretRangeFromPoint(x, y) : null;
  if (!at || !ta.contains(at.startContainer)) return;
  const r = document.createRange();
  r.setStart(ta, 0);
  r.setEnd(at.startContainer, at.startOffset);
  const id = SC.mk.own?.get(scLineAt(ta.value, r.toString().length)[0]);
  if (!id) return;
  let box = at.getBoundingClientRect();
  if (!box.height) {
    const n = at.startContainer.nodeType === 3 ? at.startContainer.parentElement : at.startContainer;
    box = n.getClientRects()[0] || box;
  }
  const ed = $("scMkEd").getBoundingClientRect();
  if (!box.height || box.top < ed.top || box.bottom > ed.bottom) return;
  b.style.top = `${Math.round(box.top - ed.top + (box.height - 22) / 2)}px`;
  b.title = SC.doc === "beats"
    ? "Put this marker in the But / Therefore: on the cursor's line if it's an empty But or Therefore, else after it"
    : "Put this marker in the script where the cursor is";
  scMkAddId = id;
  b.hidden = false;
}

$("scMkEd").addEventListener("mousemove", (ev) => {
  if (ev.target === $("scMkAdd")) return;
  cancelAnimationFrame(scMkHoverRaf);
  if (ev.buttons) { $("scMkAdd").hidden = true; return; }
  const { clientX: x, clientY: y } = ev;
  scMkHoverRaf = requestAnimationFrame(() => scMkHover(x, y));
});
$("scMkEd").addEventListener("mouseleave", () => {
  cancelAnimationFrame(scMkHoverRaf);
  $("scMkAdd").hidden = true;
});
$("scMkDoc").addEventListener("scroll", () => { $("scMkAdd").hidden = true; });
$("scMkAdd").addEventListener("mousedown", (ev) => ev.preventDefault());
$("scMkAdd").addEventListener("click", () => {
  const m = SC.markers.find((x) => x.id === scMkAddId);
  if (m) scAddMarker(m);
});

/* ---------------- But / Therefore ---------------- */

const BEAT_RE = /^(\s*)(therefore|but)\s*:\s*/i;

/* Beats are blocks of lines: a blank line or a new "But:" starts the next
   one. Lines that are neither But nor Therefore ride along as notes. Each
   gets its first time ({n, t}, at) and a key to sort by; one with no time
   takes the key of the one before. */
function scParseBeats(text) {
  const beats = [];
  let cur = null;
  let pos = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const start = pos;
    pos += raw.length + 1;
    if (!line) { cur = null; continue; }
    const hit = BEAT_RE.exec(line);
    const kind = hit ? hit[2].toLowerCase() : "text";
    if (!cur || kind === "but") { cur = { lines: [], start }; beats.push(cur); }
    cur.lines.push({ kind, body: hit ? line.slice(hit[0].length) : line, raw: line });
  }
  // Its number, as the cards show it and "[Beat 3]" means: But / Therefore
  // blocks only, so a header or a note between beats doesn't take one.
  let n = 0;
  let last = 0;
  for (const b of beats) {
    b.text = b.lines.map((l) => l.raw).join("\n");
    b.n = b.lines.some((l) => l.kind !== "text") ? ++n : null;
    b.at = null;
    for (const l of b.lines) { const at = scTimeIn(l.raw); if (at) { b.at = at; break; } }
    b.key = b.at ? scKey(b.at.n, b.at.t) : last;
    last = b.key;
  }
  return beats;
}

const scBeatCount = (beats) => beats.filter((b) => b.n).length;
// The numbered beats by time (then number): beats can go back in time.
const scOrderOf = (beats) => beats.filter((b) => b.n).sort((a, b) => a.key - b.key || a.n - b.n);

// The beat a moment falls in: the last one (by time) starting at or before it.
function scBeatAtIn(order, key) {
  let lo = 0;
  let hi = order.length - 1;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (order[mid].key <= key) { best = order[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}
const scBeatAt = (key) => scBeatAtIn(SC.order, key);

// The But / Therefore changed: parse it again (and, now or a moment later,
// everything that reads it).
function scBeatsChanged(now = true) {
  SC.beats = scParseBeats($("scBeats").value);
  SC.order = scOrderOf(SC.beats);
  if (now) scRefreshViews();
}

/* ---------------- how far ----------------
   The script's sections are its "# " headers (and whatever comes before the
   first). One with more than a line under it is written; one with only a
   header, or a header and one line, is an outline. How far the script has got
   is the latest moment its written sections mention, by a marker's time or a
   beat's number, and the beat that moment falls in. */
function scSections(text, beats) {
  const out = [];
  let cur = { title: null, level: 0, start: 0, lines: [] };
  let pos = 0;
  for (const line of text.split("\n")) {
    const h = /^(#{1,2})[ \t]+(.*)$/.exec(line);
    if (h) {
      out.push(cur);
      cur = { title: h[2].trim() || "(untitled)", level: h[1].length, start: pos, lines: [] };
    } else {
      cur.lines.push(line);
    }
    pos += line.length + 1;
  }
  out.push(cur);
  const byN = new Map(beats.filter((b) => b.n).map((b) => [b.n, b]));
  for (const s of out) {
    const body = s.lines.filter((l) => l.trim());
    s.written = body.length > 1;
    s.max = null;
    for (const l of body) {
      for (const m of l.matchAll(MK_RE)) {
        const k = scKey(m[1] ? Number(m[1]) : 1, parseTime(m[2]));
        if (s.max == null || k > s.max) s.max = k;
      }
      for (const m of l.matchAll(BEAT_REF_RE)) {
        const b = byN.get(Number(m[1]));
        if (b?.at && (s.max == null || b.key > s.max)) s.max = b.key;
      }
    }
  }
  return out.filter((s) => s.title != null || s.lines.some((l) => l.trim()));
}

function scReachOf(text, beats, order) {
  const secs = scSections(text, beats);
  let key = null;
  for (const s of secs) if (s.written && s.max != null && (key == null || s.max > key)) key = s.max;
  const beat = key == null ? null : scBeatAtIn(order, key);
  return { key, beat: beat ? beat.n : null, secs };
}

function scReachNow() {
  SC.reach = scReachOf($("scText").value, SC.beats, SC.order);
}

/* The script's sections over the doc: green written, purple the one the
   script has got to, grey an outline. Click one to go to it. */
function renderScSections() {
  const nav = $("scSections");
  nav.replaceChildren();
  const secs = (SC.reach?.secs || []).filter((s) => s.title != null);
  nav.hidden = SC.doc !== "script" || !secs.length;
  if (nav.hidden) return;
  const here = SC.reach?.key;
  for (const s of secs) {
    const st = !s.written ? "outline" : here != null && s.max === here ? "here" : "done";
    const b = btn("", `sc-sec ${st}`, () => scGoSection(s));
    b.append(el("span", "sc-sec-dot"), el("span", null, s.title));
    b.title = st === "outline" ? "An outline so far: a header and at most a line" : st === "here" ? "Where the script is" : "Written";
    nav.append(b);
  }
}

function scGoSection(s) {
  const ta = $("scText");
  ta.focus();
  ta.setSelectionRange(s.start, s.start);
  requestAnimationFrame(() => {
    const sel = window.getSelection();
    const r = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
    const b = ta.getBoundingClientRect();
    if (r && (r.top || r.height)) ta.scrollTop += r.top - b.top - 24;
    else ta.scrollTop = ta.scrollHeight * (s.start / Math.max(1, ta.value.length)) - 24;
    scCaret();
  });
}

/* The But / Therefore down the left, while writing the script: the beats the
   script has got past are dimmed and ticked (Hide written folds them away),
   the one it's in says so, and clicking one picks it (Follow). */
function renderScBeats() {
  const n = scBeatCount(SC.beats);
  $("scBeatCount").textContent = n ? String(n) : "";
  scRenderProg();
  if (SC.doc !== "script") return;     // the column is only there for 2 · Script
  const box = $("scBeatsRef");
  const scroll = box.scrollTop;
  box.replaceChildren();
  if (!SC.beats.length) {
    box.append(el("div", "empty-seg", "No But / Therefore yet. Write it in 1 · But / Therefore, from the markers."));
    return;
  }
  const reach = SC.reach?.key;
  const here = SC.reach?.beat;
  let hidden = 0;
  const cards = [];
  for (const b of SC.beats) {
    const done = !!b.n && reach != null && b.key <= reach && b.n !== here;
    if (done && SC.hideDone) { hidden++; continue; }
    const card = el("div", "sc-beat" + (done ? " done" : "") + (b.n && b.n === here ? " here" : "") + (b.n && b.n === SC.lit ? " sel" : ""));
    if (b.n) card.dataset.n = b.n;
    const num = el("span", "sc-beat-n", b.n ? String(b.n) : "");
    if (done) {
      const tick = el("span", "sc-tick");
      tick.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"></path></svg>';
      tick.title = "The script is past this beat";
      num.append(tick);
    }
    card.append(num);
    const body = el("div", "sc-beat-body");
    if (b.n && b.n === here) body.append(el("span", "sc-here", `Script is here · ${scWhenKey(reach)}`));
    for (const l of b.lines) {
      const row = el("div", `sc-bl ${l.kind}`);
      if (l.kind !== "text") row.append(el("span", "sc-bl-k", l.kind === "therefore" ? "Therefore" : "But"));
      const t = el("span", l.body ? "sc-bl-t" : "sc-bl-t dim");
      const lead = LEAD_TIME_RE.exec(l.body);
      const at = lead ? { n: lead[1] ? Number(lead[1]) : 1, t: parseTime(lead[2]) } : scTimeIn(l.body);
      if (lead) t.append(el("span", "sc-bl-at", (lead[1] ? `${lead[1]} ${SC_DOT} ` : "") + lead[2]));
      t.append(document.createTextNode((lead ? l.body.slice(lead[0].length) : l.body) || "…"));
      row.append(t);
      if (at != null) {
        row.classList.add("timed");
        row.title = `Click to watch from ${scWhen(at.n, at.t)}`;
        row.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const id = scLineMarker(l.body, at, !!lead);
          if (b.n) scPickBeat(b.n, at, id);
          else scWatch(at.t, at.n).then(() => { if (id) scSelect(id); });
        });
      }
      body.append(row);
    }
    card.append(body);
    const add = btn("+", "mk-edit sc-add", (ev) => { ev.stopPropagation(); scInsert(scBox(), scBeatInto(b) + "\n"); });
    add.title = b.n ? `Put "${scBeatRef(b.n)}" in the script where the cursor is (click it there to come back to this beat)`
      : "Put this in the script where the cursor is";
    add.setAttribute("aria-label", b.n ? `Put beat ${b.n} in the script` : "Put this in the script");
    card.append(add);
    if (b.n) {
      card.title = "Click to pick this beat: the video, the markers and the timeline go to it";
      card.addEventListener("click", () => scPickBeat(b.n));
    }
    cards.push(card);
  }
  if (hidden) {
    const note = el("div", "sc-hidden");
    note.append(el("span", null, `${scPlural(hidden, "written beat")} hidden · `),
      btn("Show", "sc-linkbtn", () => scSetHideDone(false)));
    box.append(note);
  }
  box.append(...cards);
  box.scrollTop = scroll;
}

function scRenderProg() {
  const nb = scBeatCount(SC.beats);
  const at = SC.reach?.beat;
  $("scProgLabel").textContent = !nb ? "No beats yet" : at ? `Script reaches beat ${at} of ${nb}` : "The script hasn't reached a beat yet";
  const pct = nb && at ? Math.round(at / nb * 100) : 0;
  $("scProgPct").textContent = nb ? `${pct}%` : "";
  $("scProgBar").style.width = `${pct}%`;
  const j = $("scJump");
  j.textContent = at ? `Jump to beat ${at}` : "Jump to beat 1";
  j.disabled = !nb;
  const h = $("scHideDone");
  h.setAttribute("aria-pressed", String(SC.hideDone));
  h.classList.toggle("on", SC.hideDone);
}

function scSetHideDone(on) {
  SC.hideDone = on;
  try { localStorage.setItem("script.hideDone", on ? "1" : "0"); } catch {}
  renderScBeats();
}

$("scHideDone").addEventListener("click", () => scSetHideDone(!SC.hideDone));
$("scJump").addEventListener("click", () => {
  const n = SC.reach?.beat || 1;
  scPickBeat(n);
  scShowBeat(n);
});

/* Follow: a beat picked on the left goes on the video (paused stays paused),
   the timeline and the markers list; one of its timed lines clicked plays
   from that line instead. The beat the cursor is in (its block in the But /
   Therefore, its "[Beat N]" or time in the script) lights up there and, with
   Follow on, the list goes to it. */
function scPickBeat(n, line = null, id = null) {
  const b = SC.beats.find((x) => x.n === n);
  if (!b) return;
  SC.lit = n;
  scMarkLit();
  // A line that came from a marker picks that marker on the right too, as
  // clicking its row there does (after the player is on its recording).
  if (line && id) { scWatch(line.t, line.n).then(() => scSelect(id)); return; }
  if (line) scWatch(line.t, line.n);
  else if (b.at) scWatch(b.at.t, b.at.n, false);
  scRevealGroup(n, true);
}

// The marker a beat's line is: the one whose line it starts with (as + put
// it in, "[2:09:11] Ambush [CQ]"), else the one at its time.
function scLineMarker(body, at, lead) {
  let id = null;
  let len = 0;
  if (lead) {
    for (const m of SC.markers) {
      if (m.rn !== at.n) continue;
      for (const l of [scLine(m), scLine(m, true), scLine(m, false, true), scLine(m, true, true)]) {
        if (l.length > len && body.startsWith(l)) { id = m.id; len = l.length; }
      }
    }
  }
  return id || scMarkerNear(at.t, at.n);
}

// Opening a script: both lists start where the script has got to, and the
// script itself at the end of the section it got to.
function scScrollToReach() {
  const n = SC.reach?.beat;
  if (!n) return;
  const sec = (SC.reach.secs || []).find((s) => s.written && s.max === SC.reach.key);
  if (SC.doc === "script" && sec) {
    const v = $("scText").value;
    const next = (SC.reach.secs || []).find((s) => s.start > sec.start);
    const end = v.slice(0, next ? next.start : v.length).trimEnd().length;
    scGoSection({ start: end });
  }
  const box = $("scBeatsRef");
  const card = box.querySelector(`.sc-beat[data-n="${n}"]`);
  if (card) box.scrollTop += card.getBoundingClientRect().top - box.getBoundingClientRect().top - 6;
  SC.lit = n;
  scMarkLit();
  scRevealGroup(n, true);
}

function scMarkLit() {
  for (const g of $("scMarkers").querySelectorAll(".sc-mgroup")) g.classList.toggle("lit", SC.lit != null && g.dataset.beat === String(SC.lit));
  for (const c of $("scBeatsRef").querySelectorAll(".sc-beat[data-n]")) c.classList.toggle("sel", c.dataset.n === String(SC.lit));
}

function scRevealGroup(n, always = false) {
  if (!SC.follow && !always) return;
  // The notes in the markers panel follow; on their own tab they're what
  // you're typing in, so only the list beside them does.
  if (!scListShown()) { scMkRevealBeat(n); return; }
  const box = $("scMarkers");
  const g = box.querySelector(`.sc-mgroup[data-beat="${n}"]`)
    // A beat with no markers of its own: the nearest one before it that has some.
    || [...box.querySelectorAll(".sc-mgroup")].filter((x) => Number(x.dataset.beat) <= n).pop();
  if (!g) return;
  const top = box.scrollTop + g.getBoundingClientRect().top - box.getBoundingClientRect().top - 4;
  const far = Math.abs(top - box.scrollTop) > box.clientHeight * 2;
  box.scrollTo({ top, behavior: far ? "auto" : "smooth" });
}

function scCaretBeat() {
  const ta = scBox();
  const v = ta.value;
  const pos = ta.selectionStart;
  if (SC.doc === "beats") {
    let at = null;
    for (const b of SC.beats) { if (b.start > pos) break; if (b.n) at = b.n; }
    return at;
  }
  const [a, b] = scLineAt(v, pos);
  const line = v.slice(a, b);
  const ref = /\[beat\s*(\d{1,3})\]/i.exec(line);
  if (ref) return Number(ref[1]);
  const hit = scTimeIn(line);
  return hit && SC.order.length ? scBeatAt(scKey(hit.n, hit.t))?.n ?? null : null;
}

// What + (and Outline) puts in for a beat: in the script just its number, a
// link back to it; in the But / Therefore, or for a header or note, its text.
const scBeatInto = (b) => (SC.doc === "script" && b.n ? scBeatRef(b.n) : b.text);

/* Beat links: a "[Beat 3]" in the script, clicked, shows beat 3 on the left
   (Hide written lets go of it if it was hidden), scrolled to the top of the
   list and lit up for a moment. Just the list scrolls, and the cursor stays
   in the script. */
function scShowBeat(n) {
  const box = $("scBeatsRef");
  let card = box.querySelector(`.sc-beat[data-n="${n}"]`);
  if (!card && SC.hideDone && SC.beats.some((b) => b.n === n)) {
    scSetHideDone(false);
    card = box.querySelector(`.sc-beat[data-n="${n}"]`);
  }
  if (!card) {
    const have = scBeatCount(SC.beats);
    scMsg(have ? `There's no beat ${n}: the But / Therefore has ${scPlural(have, "beat")}.`
      : "No But / Therefore yet. Write it in 1 · But / Therefore first.");
    return;
  }
  const top = box.scrollTop + card.getBoundingClientRect().top - box.getBoundingClientRect().top - 6;
  // Smooth nearby; a far one (beat 200 from beat 3) is a jump, not a long blur.
  const far = Math.abs(top - box.scrollTop) > box.clientHeight * 2;
  box.scrollTo({ top, behavior: far ? "auto" : "smooth" });
  card.classList.remove("lit");
  void card.offsetWidth;          // restart the glow on a second click
  card.classList.add("lit");
  SC.lit = n;
  scMarkLit();
  scRevealGroup(n);
}

/* Typing beats: Enter after a But line starts its Therefore (or goes to it,
   if it's there), Enter after a Therefore starts the next beat, Enter on an
   empty But / Therefore clears it (like ending a list). Shift+Enter, or text
   after the cursor, is a plain Enter. */
$("scBeats").addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing) return;
  const ta = ev.currentTarget;
  const v = ta.value;
  const pos = ta.selectionStart;
  if (pos !== ta.selectionEnd) return;
  const [a, b] = scLineAt(v, pos);
  if (v.slice(pos, b).trim()) return;
  const line = v.slice(a, pos);
  const hit = BEAT_RE.exec(line);
  if (!hit) return;
  ev.preventDefault();
  if (!line.slice(hit[0].length).trim()) {
    ta.setSelectionRange(a, b);
    scType(ta, "");
    return;
  }
  if (hit[2].toLowerCase() === "therefore") {
    scType(ta, "\n\nBut: ");
    return;
  }
  // Its Therefore is already on the next line (+ Beat made it, or going back
  // over an old beat): Enter goes to the end of that line instead.
  const thenEnd = b < v.length ? scLineAt(v, b + 1)[1] : -1;
  if (thenEnd >= 0 && /^\s*therefore\s*:/i.test(v.slice(b + 1, thenEnd))) {
    ta.setSelectionRange(thenEnd, thenEnd);
    scCaret();
    return;
  }
  scType(ta, "\nTherefore: ");
});

/* + Beat: a new empty pair after the beat the cursor is in, the cursor on its
   But. */
function scAddBeat() {
  const ta = $("scBeats");
  const v = ta.value;
  let end = scLineAt(v, ta.selectionEnd)[1];
  while (end < v.length) {
    const nextEnd = scLineAt(v, end + 1)[1];
    const next = v.slice(end + 1, nextEnd);
    if (!next.trim() || /^\s*but\s*:/i.test(next)) break;
    end = nextEnd;
  }
  const before = v.slice(0, end);
  const after = v.slice(end);
  const lead = !before.trim() ? "" : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const tail = !after.trim() || after.startsWith("\n\n") ? "" : "\n";
  ta.focus();
  ta.setSelectionRange(end, end);
  scType(ta, `${lead}But: \nTherefore: ${tail}`);
  const at = end + lead.length + "But: ".length;
  ta.setSelectionRange(at, at);
  scCaret();
}

$("scBeat").addEventListener("click", scAddBeat);

/* Header: the cursor's line becomes a story arc's header ("# " in front),
   or stops being one. Typing "# " at a line's start does the same. */
function scToggleHead() {
  const ta = scBox(SC.doc === "markers" ? "markers" : "script");
  const v = ta.value;
  const caret = ta.selectionStart;
  const [a, b] = scLineAt(v, caret);
  const had = /^#{1,2}[ \t]/.exec(v.slice(a, b));
  ta.focus();
  if (had) {
    ta.setSelectionRange(a, a + had[0].length);
    scType(ta, "");
    const at = Math.max(a, caret - had[0].length);
    ta.setSelectionRange(at, at);
  } else {
    ta.setSelectionRange(a, a);
    scType(ta, "# ");
    ta.setSelectionRange(caret + 2, caret + 2);
  }
  scCaret();
}

$("scHead").addEventListener("click", scToggleHead);

/* Bold (Ctrl+B) and italic (Ctrl+I), as markdown: ** or * each side. On a
   selection: if it's in a bold (italic) one already, that one's stars come
   off; else each line of it is wrapped, its spaces at either end left out
   (markdown wouldn't read "** word**"). With just a cursor: inside a bold
   (italic) one, it comes off; inside a word, the word; else an empty pair
   to type into. Made as small insertions so a color highlight stays on its
   words, and one Ctrl+Z takes it all back. */
function scEmph(mark, d = "script") {
  if (d === "script" && SC.doc !== "script") return;
  const ta = scBox(d);
  const v = ta.value;
  const L = mark.length;
  let a = ta.selectionStart;
  let b = ta.selectionEnd;
  const put = (at, s) => { ta.setSelectionRange(at, at); ta.insert(s); };
  const cut = (at, n) => { ta.setSelectionRange(at, at + n); ta.insert(""); };
  const wordChar = (c) => c !== undefined && /[^\s*]/.test(c);
  // The notes: a marker's time stays as it is (bold goes on what's after it).
  const lead = (at) => (d === "markers" ? scMkLeadAt(v, at) : null);
  if (a === b) {
    const l = lead(a);
    if (l && a < l[1]) return;
  }
  ta.focus();
  // A cursor right after a bold's closing ** starts a new one; inside, or a selection in it, ends it.
  const on = scEmphRanges(v).find((r) => (L === 2 ? r.b : r.i) && (a === b ? r.s < a && a < r.e : r.s <= a && b <= r.e));
  if (on) {
    ta.group(() => { cut(on.e - L, L); cut(on.s, L); });
    if (a === b) a = b = Math.min(Math.max(a - L, on.s), on.e - 2 * L);
    else [a, b] = [on.s, on.e - 2 * L];
  } else if (a === b) {
    if (wordChar(v[a - 1]) && wordChar(v[a])) {
      let s = a;
      let e = a;
      while (wordChar(v[s - 1])) s--;
      while (wordChar(v[e])) e++;
      ta.group(() => { put(e, mark); put(s, mark); });
    } else {
      put(a, mark + mark);
    }
    a = b = a + L;
  } else {
    // Each line's part of the selection, without the spaces at its ends.
    const parts = [];
    let at = a;
    for (const line of v.slice(a, b).split("\n")) {
      const pad = line.length - line.trimStart().length;
      const body = line.trim();
      let ps = at + pad;
      const pe = at + pad + body.length;
      const l = lead(ps);
      if (l && ps < l[1]) ps = l[1] + (v.slice(l[1], pe).length - v.slice(l[1], pe).trimStart().length);
      if (pe > ps) parts.push([ps, pe]);
      at += line.length + 1;
    }
    if (!parts.length) return;
    ta.group(() => {
      for (const [s, e] of [...parts].reverse()) { put(e, mark); put(s, mark); }
    });
    a = parts[0][0] + L;
    b = parts[parts.length - 1][1] + L * (2 * parts.length - 1);
  }
  ta.setSelectionRange(a, b);
  scCaret();
}

for (const [id, mark] of [["scBold", "**"], ["scItal", "*"]]) {
  $(id).addEventListener("click", () => scEmph(mark, SC.doc === "markers" ? "markers" : "script"));
}
// The toolbar's format buttons leave the doc focused, its selection showing.
for (const id of ["scHead", "scBold", "scItal"]) $(id).addEventListener("mousedown", (ev) => ev.preventDefault());

/* ---------------- go to time ---------------- */

/* Go to time: the first [h:mm:ss] (or [2 · h:mm:ss]) on the line the cursor is on. */
const TIME_RE = new RegExp(`\\[${R_PART}(${T_PART})`);
// A marker's "[1:02:03 to 1:02:40]" at the front of a line, shown as its time.
const LEAD_TIME_RE = new RegExp(`^\\[${R_PART}(${T_PART})[^\\]]*\\]\\s*`);

function scTimeIn(text) {
  const hit = TIME_RE.exec(text);
  return hit ? { n: hit[1] ? Number(hit[1]) : 1, t: parseTime(hit[2]) } : null;
}

function scCaretTime() {
  const ta = scBox();
  const [a, b] = scLineAt(ta.value, ta.selectionStart);
  return scTimeIn(ta.value.slice(a, b));
}

function scCaret() {
  const hit = scCaretTime();
  const g = $("scGoto");
  const r = hit && scRecOf(hit.n);
  g.disabled = !r || r.missing || !r.source_exists || (hit.n === SC.rec && !scPlayerOn());
  g.textContent = hit ? `Go to ${scWhen(hit.n, hit.t)}` : "Go to time";
  g.title = "Plays the recording from the time on the cursor's line (Ctrl+Enter)";
  if (!SC.script) return;
  const n = scCaretBeat();
  if (n != null && n !== SC.lit) {
    SC.lit = n;
    scMarkLit();
    scRevealGroup(n);
  }
}

function scGoto() {
  const hit = scCaretTime();
  if (hit) scWatch(hit.t, hit.n);
}

$("scGoto").addEventListener("click", scGoto);

/* ---------------- links ----------------
   A click on a marker's yellow underline is Go to for it: the player jumps
   to its time (on its recording) and plays. The underline is on the layer
   under the text, so the click is found by where it lands on that layer. A
   drag, a double click, or a click with Ctrl (or Shift, Alt) is plain
   editing, so Ctrl+click puts the cursor in a marker's text without jumping.
   A beat's number ("[Beat 3]") is a link the same way, to that beat on the
   left (no player needed). */
function scLinkAt(ta, x, y) {
  for (const mk of scLayer(ta).querySelectorAll(".hl-mk, .hl-bt")) {
    for (const r of mk.getClientRects()) {
      if (x >= r.left && x <= r.right && y >= r.top - 2 && y <= r.bottom + 2) return mk;
    }
  }
  return null;
}

function scSetHover(ta, mk) {
  if (mk === scHover) return;
  const pieces = (x) => (x ? x.closest(".sc-hl, .sc-rich").querySelectorAll(`mark[data-i="${x.dataset.i}"]`) : []);
  for (const x of pieces(scHover)) x.classList.remove("on");
  scHover = mk;
  for (const x of pieces(mk)) x.classList.add("on");
  ta.classList.toggle("on-link", !!mk);
}

for (const d of Object.keys(SC_DOCS)) {
  const ta = scBox(d);
  ta.addEventListener("mousemove", (ev) => {
    const plain = !ev.buttons && !(ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey);
    const mk = plain ? scLinkAt(ta, ev.clientX, ev.clientY) : null;
    scSetHover(ta, mk && (mk.dataset.b || scPlayerOn()) ? mk : null);
  });
  ta.addEventListener("mouseleave", () => scSetHover(ta, null));
  ta.addEventListener("click", async (ev) => {
    if (ev.detail > 1 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
    if (ta.selectionStart !== ta.selectionEnd) return;
    const mk = scLinkAt(ta, ev.clientX, ev.clientY);
    if (!mk) return;
    if (mk.dataset.b) { scShowBeat(Number(mk.dataset.b)); return; }
    if (!scPlayerOn()) return;
    if (await scWatch(Number(mk.dataset.t), Number(mk.dataset.r) || 1) && mk.dataset.id) scSelect(mk.dataset.id);
  });
}

/* ---------------- color highlights ----------------
   Select text, right-click, pick a color; right-click highlighted text
   without selecting to recolor or remove it. Shift+right-click is the
   browser's own menu (copy, paste, spelling). They're drawn on the layer
   with the But / Therefore marks, so the text stays plain, and saved in the
   same file as a comment line at its end ("<!-- clip editor highlights:
   [[start, end, color], ...] -->"), which this page and the phone keep out of
   the text box. Typing moves them along with the text; Ctrl+Z is the text's
   own and doesn't take a color off (Remove highlight does). */
const PAINT = [
  { id: "yellow", label: "Yellow" },
  { id: "orange", label: "Orange" },
  { id: "red", label: "Red" },
  { id: "green", label: "Green" },
  { id: "blue", label: "Blue" },
  { id: "purple", label: "Purple" },
];
const PAINT_RE = /\n<!-- clip editor highlights: (\[[^\n]*\]) -->\n?$/;
// The marker notes' last line: which marker each line was ({id: [recording, line]}).
const MK_KNOWN_RE = /\n<!-- clip editor markers: (\{[^\n]*\}) -->\n?$/;

/* A doc's file -> [its text, its highlights, the marker notes' lines (or
   null)]. Line ends as the text box has them (a file saved with Windows
   ones, \r\n, reads as \n there), which is what the highlights count in. */
function scSplit(file) {
  file = (file || "").replace(/\r\n?/g, "\n");
  let known = null;
  const k = MK_KNOWN_RE.exec(file);
  if (k) {
    try { known = JSON.parse(k[1]); file = file.slice(0, k.index); } catch { known = null; }
  }
  const hit = PAINT_RE.exec(file);
  if (!hit) return [file, [], known];
  let list;
  try { list = JSON.parse(hit[1]); } catch { return [file, [], known]; }
  const text = file.slice(0, hit.index);
  return [text, scPaintClean(list, text.length), known];
}

const scJoin = (text, paint, known = null) =>
  (paint.length ? `${text}\n<!-- clip editor highlights: ${JSON.stringify(paint)} -->\n` : text) +
  (known ? `${paint.length ? "" : "\n"}<!-- clip editor markers: ${JSON.stringify(known)} -->\n` : "");

// In order, inside the text, apart (a later one starts where the one before
// ends), and two of a color that touch made one.
function scPaintClean(list, len) {
  const ok = new Set(PAINT.map((c) => c.id));
  const rs = [];
  for (const r of Array.isArray(list) ? list : []) {
    if (!Array.isArray(r) || !Number.isInteger(r[0]) || !Number.isInteger(r[1]) || !ok.has(r[2])) continue;
    const a = Math.max(0, r[0]);
    const b = Math.min(len, r[1]);
    if (b > a) rs.push([a, b, r[2]]);
  }
  rs.sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of rs) {
    const last = out[out.length - 1];
    if (last && r[0] < last[1]) {
      if (r[1] <= last[1]) continue;
      r[0] = last[1];
    }
    if (last && last[1] === r[0] && last[2] === r[2]) last[1] = r[1];
    else out.push(r);
  }
  return out;
}

/* What an edit changed: [start, old end, new end]. The text after the cursor
   is what's untouched (typing, pasting, deleting either way), which also
   settles a repeated letter; else the longest common ends. */
function scDiff(old, now, caret) {
  let suf = -1;
  if (caret != null && caret <= now.length) {
    const tail = now.slice(caret);
    if (tail.length <= old.length && old.endsWith(tail)) suf = tail.length;
  }
  if (suf < 0) {
    suf = 0;
    const most = Math.min(old.length, now.length);
    while (suf < most && old[old.length - 1 - suf] === now[now.length - 1 - suf]) suf++;
  }
  const most = Math.min(old.length, now.length) - suf;
  let p = 0;
  while (p < most && old[p] === now[p]) p++;
  return [p, old.length - suf, now.length - suf];
}

/* Moves the highlights with an edit. Text typed inside one is in it; typed
   just before or after one, it isn't; typed over the start or end of one
   (a selection replaced), the new text keeps the color. */
function scPaintEdit(d) {
  const s = SC.docs[d];
  const ta = scBox(d);
  const old = s.prev;
  const now = ta.value;
  s.prev = now;
  if (scMenuAt?.d === d) scCloseMenu();
  if (!s.paint.length || old === now) return;
  const [p, oldEnd, newEnd] = scDiff(old, now, ta.selectionEnd);
  const delta = newEnd - oldEnd;
  const start = (x) => (x < p ? x : x === p ? (oldEnd === p ? newEnd : p) : x < oldEnd ? newEnd : x + delta);
  const end = (x) => (x <= p ? x : x < oldEnd ? p : x + delta);
  s.paint = scPaintClean(s.paint.map(([a, b, c]) => [start(a), end(b), c]), now.length);
}

// Colors [a, b) (no color: takes the color off it), then saves.
function scPaint(d, a, b, color) {
  const s = SC.docs[d];
  if (scBox(d).isRich) scBox(d).checkpoint();   // Ctrl+Z takes it back
  const rs = [];
  for (const r of s.paint) {
    if (r[1] <= a || r[0] >= b) { rs.push(r); continue; }
    if (r[0] < a) rs.push([r[0], a, r[2]]);
    if (r[1] > b) rs.push([b, r[1], r[2]]);
  }
  if (color) rs.push([a, b, color]);
  s.paint = scPaintClean(rs, scBox(d).value.length);
  scHighlight(scBox(d));
  scQueueSave(d);
}

// The highlight under the mouse, found on the layer like a link.
function scPaintAt(ta, x, y) {
  for (const sp of scLayer(ta).querySelectorAll(".pt")) {
    for (const r of sp.getClientRects()) {
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return SC.docs[scDocOf(ta)].paint[Number(sp.dataset.p)];
    }
  }
  return null;
}

const scMenu = $("scPaintMenu");
let scMenuAt = null;    // what the open menu colors: {d, a, b}

for (const c of PAINT) {
  const b = btn("", `sc-swatch pt-${c.id}`, () => scMenuPick(c.id));
  b.dataset.c = c.id;
  b.title = c.label;
  b.setAttribute("aria-label", c.label);
  b.setAttribute("role", "menuitem");
  $("scPaintSwatches").append(b);
}
$("scPaintOff").addEventListener("click", () => scMenuPick(null));
// The doc keeps the focus and its selection while the menu's clicked.
scMenu.addEventListener("mousedown", (ev) => ev.preventDefault());

function scOpenMenu(d, a, b, x, y) {
  scMenuAt = { d, a, b };
  const paint = SC.docs[d].paint;
  const whole = paint.find((r) => r[0] <= a && r[1] >= b);
  for (const sw of $("scPaintSwatches").children) sw.classList.toggle("on", !!whole && sw.dataset.c === whole[2]);
  $("scPaintOff").hidden = !paint.some((r) => r[0] < b && r[1] > a);
  scMenu.hidden = false;
  const w = scMenu.offsetWidth;
  const h = scMenu.offsetHeight;
  scMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
  scMenu.style.top = `${Math.max(8, y + h + 8 > window.innerHeight ? y - h : y)}px`;
}

function scCloseMenu() {
  scMenuAt = null;
  scMenu.hidden = true;
}

function scMenuPick(color) {
  const at = scMenuAt;
  scCloseMenu();
  if (!at) return;
  scPaint(at.d, at.a, at.b, color);
  const ta = scBox(at.d);
  ta.focus();
  ta.setSelectionRange(at.b, at.b);   // the selection would hide the color
}

for (const d of Object.keys(SC_DOCS)) {
  const ta = scBox(d);
  ta.addEventListener("contextmenu", (ev) => {
    if (ev.shiftKey) return;
    let a = ta.selectionStart;
    let b = ta.selectionEnd;
    if (a === b) {
      const hit = scPaintAt(ta, ev.clientX, ev.clientY);
      if (!hit) return;               // nothing to color: the browser's menu
      [a, b] = hit;
    }
    ev.preventDefault();
    scOpenMenu(d, a, b, ev.clientX, ev.clientY);
  });
}
document.addEventListener("pointerdown", (ev) => {
  if (!scMenu.hidden && !scMenu.contains(ev.target)) scCloseMenu();
}, true);
document.addEventListener("scroll", () => { if (!scMenu.hidden) scCloseMenu(); }, true);
window.addEventListener("resize", () => { if (!scMenu.hidden) scCloseMenu(); });
window.addEventListener("blur", () => { if (!scMenu.hidden) scCloseMenu(); });

/* ---------------- a recording's workspace ----------------
   Its Script tab opens the script that pulls from it, when there is one
   (the newest, if several do). */
async function scWorkspaceLink(clipId) {
  const tabs = $("wsTabs");
  tabs.hidden = true;
  if (!clipId) return;
  try {
    const s = ((await api("/api/scripts")).scripts || []).find((x) => x.recordings.some((r) => r.clip_id === clipId));
    if (!s || MK.clipId !== clipId || !E.marks) return;
    $("wsScript").textContent = `Script: ${s.name}`;
    $("wsScript").onclick = () => { show("script"); openScript(s); };
    tabs.hidden = false;
  } catch { /* no tab, then */ }
}

/* ---------------- hotkeys ----------------
   The Script tab's own keys, changed in Hotkeys (Settings) with the rest:
   G, a new beat (in the But / Therefore, opening it if the script is up).
   Like the player's keys they wait while you're typing in a doc, so Esc
   leaves the doc. Heard before the player's, so a key here is only this. */
const SC_RUN = {
  "sc.beat": () => {
    if (SC.doc !== "beats") scSetDoc("beats", false);
    scAddBeat();
  },
};

const scOpen = () => !!SC.script && !$("screen-script").hidden && !$("scWork").hidden;

window.addEventListener("keydown", (ev) => {
  if (!scMenu.hidden && ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    scCloseMenu();
    return;
  }
  if (!scOpen() || MK.capture || ev.defaultPrevented || ev.isComposing) return;
  if (document.querySelector(".modal:not([hidden])")) return;   // the dialogs handle their own keys
  const at = document.activeElement;
  if (ev.key === "Escape" && Object.keys(SC_DOCS).some((d) => scBox(d) === at)) {
    ev.stopPropagation();         // just this: the player's Esc would also unpick the marker
    at.blur();
    return;
  }
  if (typingIn(at)) return;
  const action = scAction(ev);    // marks.js
  if (!action) return;
  ev.preventDefault();
  ev.stopPropagation();
  if (ev.repeat) return;
  if (at?.tagName === "BUTTON") at.blur();
  SC_RUN[action]();
}, true);

$("scBeat").addEventListener("mouseenter", () => {
  const k = keyLabel(MK.keys["sc.beat"] ?? actionDefault("sc.beat"));
  $("scBeat").title = "A new But / Therefore pair after the one the cursor is in" +
    (k ? ` (${k} when you're not typing)` : "");
});

// Closing the tab mid-edit: send what's there (a normal save can't finish in time).
window.addEventListener("beforeunload", () => {
  if (!SC.script) return;
  for (const d of Object.keys(SC_DOCS)) {
    if (!SC.docs[d].dirty) continue;
    const body = JSON.stringify({ id: SC.script.id, doc: d,
      text: scJoin(scBox(d).value, SC.docs[d].paint, d === "markers" ? scMkKnown() : null), base: SC.docs[d].sig });
    navigator.sendBeacon("/api/scripts/doc", new Blob([body], { type: "application/json" }));
  }
});
