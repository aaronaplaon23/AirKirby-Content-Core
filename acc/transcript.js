/* Scripts > Transcript: what was said, for the recording on the player.

   Two transcripts per recording, made by Clip Catcher after each stream
   (transcribe.py: Whisper on OBS track 4, the mic, and track 5, voice chat):
   shown together by time (Both) or one at a time. The line being said is lit
   as the video plays and, with Follow on, kept in view; scrolling yourself
   leaves it alone for a few seconds. A click on a line plays it; + puts it
   in the doc being written as "[1:23:45] "what was said"" (in the But /
   Therefore it fills an empty But: or Therefore:, like a marker's +). Find
   narrows the list to the lines with those words.

   A recording from before Clip Catcher (or one it hasn't got to) has a Make
   transcripts button: a few minutes (reading the file, then the GPU).

   The top right button moves the panel into its own window, for another
   monitor (the same node, moved, like the video pop-out's timeline; its
   keys go to the player here). The markers take its height meanwhile.

   A recording's workspace (Cut & mark) has it too, as the side panel's
   Transcript tab: the same panel moves there while the workspace is open
   (clips.js calls trWork / trWorkEnd) and back to Scripts after. There a
   click plays the line on the workspace's player, the flag makes a marker
   on that recording, and + (into a doc) isn't there, having no doc. */

const TR_WHO = { mic: "Mic", vc: "VC" };
const TR_FLAG = `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 14V2.5h7.5L9.7 5.5l1.8 3H4" ` +
  `fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
const TR = {
  rec: null,           // the script recording ({n, source_path}) these lines are for
  data: null,          // /api/transcript's reply
  items: [],           // the lines on show: {a, b, text, who}, by time
  starts: [],          // their start times, for which one is being said
  now: -1,             // the lit one's index in items
  pick: null,          // the line just clicked ({i, from, at}), lit before it starts
  who: "both",
  follow: true,
  find: "",
  userAt: 0,           // when you last scrolled the list yourself
  poll: 0,
  token: 0,
  frac: 0.45,          // the transcript's share of the column under the video
  win: null, timer: 0, geo: {},
  host: "script",      // where the panel is: "script" (Scripts page) or "work" (a recording's workspace)
};
try {
  TR.who = ["both", "mic", "vc"].includes(localStorage.getItem("script.trWho")) ? localStorage.getItem("script.trWho") : "both";
  TR.follow = localStorage.getItem("script.trFollow") !== "0";
  TR.frac = clamp(Number(localStorage.getItem("script.trFrac")) || 0.45, 0.15, 0.85);
  TR.geo = JSON.parse(localStorage.getItem("script.trPop") || "{}");
} catch {}

const trPopped = () => !!TR.win && !TR.win.closed;

// Found once: the panel moves between this page and its window, where $ can't see it.
const trEl = Object.fromEntries(["scTrPanel", "scTrBody", "scTrCount", "scTrView", "scTrFollow", "scTrPop",
  "scTrFind", "scTrNote", "scTrSplit", "trPaneNote", "scTrMsg"].map((id) => [id, document.getElementById(id)]));

/* ---------------- where it is: Scripts, or a recording's workspace ---------------- */

const trWorkOn = () => TR.host === "work";
// The note left in the panel's place while it's popped out (each home has one).
const trHomeNote = () => (trWorkOn() ? trEl.trPaneNote : trEl.scTrNote);
// No + on the Markers tab (that doc's lines are the markers') or in a workspace (no doc).
const trNoAdd = () => trWorkOn() || SC.doc === "markers";

// Is the player on the recording these lines are for?
function trHere() {
  if (!TR.rec) return false;
  if (trWorkOn()) return E.active && !E.hosted;
  return SC.rec === TR.rec.n && scPlayerOn();
}

// Scripts has a message line under its docs; a workspace's (over the Markers
// tab's list) is hidden behind this tab, so the panel has its own there.
let trMsgTimer = 0;
function trSay(text) {
  if (!trWorkOn()) { scMsg(text); return; }
  const box = trEl.scTrMsg;
  clearTimeout(trMsgTimer);
  box.textContent = text || "";
  box.hidden = !text;
  if (text) trMsgTimer = setTimeout(() => { box.hidden = true; }, 5000);
}

// Play from t on the player the panel is beside.
function trGo(t) {
  if (!trWorkOn()) { scWatch(t, TR.rec.n); return; }
  seekTo(t);                     // marks.js
  if (vid.paused) togglePlay();  // editor.js
}

// A recording's workspace opened (clips.js initClips): the panel moves into
// its Transcript tab, with that recording's lines.
function trWork(path) {
  if (trWorkOn() && TR.rec?.source_path === path) return;
  trPopIn();
  TR.token++;
  clearTimeout(TR.poll);
  TR.host = "work";
  trEl.trPaneNote.before(trEl.scTrPanel);
  trEl.scTrPanel.classList.add("in-work");
  trApplyFrac();
  Object.assign(TR, { rec: null, data: null });
  trShow({ n: null, source_path: path });
}

// It closed (clips.js teardownClips): back to the Scripts page, empty.
function trWorkEnd() {
  if (!trWorkOn()) return;
  trPopIn();
  TR.token++;
  clearTimeout(TR.poll);
  TR.host = "script";
  clearTimeout(trMsgTimer);
  trEl.scTrMsg.hidden = true;
  trEl.scTrPanel.classList.remove("in-work");
  trEl.scTrNote.before(trEl.scTrPanel);
  Object.assign(TR, { rec: null, data: null, items: [], starts: [], now: -1 });
  trApplyFrac();
  trRender();
}

/* ---------------- loading ---------------- */

const trUrl = (path, lines = 1) => `/api/transcript?path=${encodeURIComponent(path)}&lines=${lines}`;

// The player switched to recording r (scOpenPlayer): its lines.
async function trShow(r) {
  if (trWorkOn() && r.n != null) trWorkEnd();   // a script's recording: the panel's back on Scripts
  const token = ++TR.token;
  clearTimeout(TR.poll);
  if (TR.rec?.n === r.n && TR.rec?.source_path === r.source_path && TR.data?.state === "done") return;
  TR.rec = r;
  TR.data = null;
  trRender();
  if (!r.source_path) return;
  try {
    const got = await api(trUrl(r.source_path));
    if (token !== TR.token) return;
    TR.data = got;
  } catch (e) {
    if (token !== TR.token) return;
    // A server from before transcripts has no such route.
    TR.data = e.message === "Not Found" ? { state: "old" } : { state: "error", error: e.message };
  }
  trRender();
  if (TR.data.state === "running") trWatchJob(token);
}

// While they're being made: the progress every 2 s, then the lines.
function trWatchJob(token) {
  clearTimeout(TR.poll);
  TR.poll = setTimeout(async () => {
    if (token !== TR.token || !TR.rec) return;
    try {
      const got = await api(trUrl(TR.rec.source_path, 0));
      if (token !== TR.token) return;
      if (got.state === "done") {
        TR.data = await api(trUrl(TR.rec.source_path));
        if (token !== TR.token) return;
      } else {
        TR.data = got;
      }
      trRender();
    } catch { /* the next try */ }
    if (TR.data?.state === "running") trWatchJob(token);
  }, 2000);
}

async function trMake(button) {
  if (!TR.rec?.source_path) return;
  const token = TR.token;
  button.disabled = true;
  button.textContent = "Starting…";
  try {
    const got = await post("/api/transcript/make", { path: TR.rec.source_path });
    if (token !== TR.token) return;
    TR.data = got;
  } catch (e) {
    if (token !== TR.token) return;
    TR.data = { ...(TR.data || {}), state: "failed", error: e.message };
  }
  trRender();
  if (TR.data.state === "running") trWatchJob(token);
}

function trTeardown() {
  if (trWorkOn()) return;        // the Scripts page closing: the panel is in a workspace, leave it
  TR.token++;
  clearTimeout(TR.poll);
  trPopIn();
  Object.assign(TR, { rec: null, data: null, items: [], starts: [], now: -1 });
  trRender();
}

/* ---------------- the list ---------------- */

// Every line on show, by time: both tracks merged, or the one picked, then Find.
function trItems() {
  const tracks = TR.data?.tracks || {};
  const out = [];
  for (const who of ["mic", "vc"]) {
    if (TR.who !== "both" && TR.who !== who) continue;
    for (const [a, b, text] of tracks[who]?.lines || []) out.push({ a, b, text, who });
  }
  out.sort((x, y) => x.a - y.a);
  const q = TR.find.trim().toLowerCase();
  return q ? out.filter((x) => x.text.toLowerCase().includes(q)) : out;
}

function trMark(text) {
  const q = TR.find.trim();
  if (!q) return scEsc(text);
  const low = text.toLowerCase();
  const ql = q.toLowerCase();
  let html = "";
  let at = 0;
  for (let i = low.indexOf(ql); i >= 0; i = low.indexOf(ql, at)) {
    html += scEsc(text.slice(at, i)) + `<mark>${scEsc(text.slice(i, i + q.length))}</mark>`;
    at = i + q.length;
  }
  return html + scEsc(text.slice(at));
}

function trNote(text, button = null) {
  const box = el("div", "tr-empty");
  box.append(el("div", "", text));
  if (button) box.append(button);
  return box;
}

function trRender() {
  const body = trEl.scTrBody;
  const d = TR.data;
  for (const b of trEl.scTrView.querySelectorAll("button")) {
    b.classList.toggle("active", b.dataset.who === TR.who);
    b.setAttribute("aria-selected", String(b.dataset.who === TR.who));
  }
  trEl.scTrFollow.classList.toggle("on", TR.follow);
  trEl.scTrFollow.setAttribute("aria-pressed", String(TR.follow));
  trEl.scTrPanel.classList.toggle("noadd", trNoAdd());
  TR.items = [];
  TR.starts = [];
  TR.now = -1;
  TR.pick = null;
  trEl.scTrCount.textContent = "";
  const ready = d?.state === "done" && d.tracks;
  trEl.scTrFind.disabled = !ready;
  if (!TR.rec) { body.replaceChildren(trNote("Open a recording on the player to see what was said.")); return; }
  if (!TR.rec.source_path) { body.replaceChildren(trNote("This recording's file isn't known here, so there's no transcript.")); return; }
  if (!d) { body.replaceChildren(trNote("Loading the transcript…")); return; }
  if (d.state === "old") {
    body.replaceChildren(trNote("Content Core needs a restart to show transcripts (its server is older than " +
      "this page). Close it and open the AirKirby Content Core shortcut again."));
    return;
  }
  if (d.state === "error") { body.replaceChildren(trNote("Couldn't load the transcript: " + d.error)); return; }
  if (d.state === "running") {
    const pct = Math.round((d.progress || 0) * 100);
    const bar = el("div", "bar");
    const fill = el("div", "fill");
    fill.style.width = `${pct}%`;
    bar.append(fill);
    const box = trNote(`${d.stage || "Making the transcripts"}… ${pct}%`);
    box.append(bar);
    body.replaceChildren(box);
    return;
  }
  if (!ready) {
    if (d.available === false) {
      body.replaceChildren(trNote("Whisper isn't installed in Content Core's Python yet, so there are no transcripts. " +
        "Run .venv\\Scripts\\pip install -r requirements.txt in Content Core's folder (clip-editor)."));
      return;
    }
    const make = btn(d.state === "failed" ? "Try again" : "Make transcripts", "btn small", (ev) => trMake(ev.currentTarget));
    body.replaceChildren(trNote(d.state === "failed"
      ? `Making the transcripts didn't work: ${d.error}`
      : "No transcript for this recording yet. Clip Catcher makes them after each stream; for this one, " +
        "make them here (a few minutes, mostly reading the file).", make));
    return;
  }

  TR.items = trItems();
  TR.starts = TR.items.map((x) => x.a);
  const counts = Object.fromEntries(Object.entries(d.tracks).map(([k, v]) => [k, v.count]));
  const total = TR.who === "both" ? (counts.mic || 0) + (counts.vc || 0) : counts[TR.who] || 0;
  trEl.scTrCount.textContent = TR.find.trim() ? `${TR.items.length.toLocaleString()} of ${total.toLocaleString()}`
    : total.toLocaleString();
  if (!TR.items.length) {
    body.replaceChildren(trNote(TR.find.trim() ? `Nothing said with "${TR.find.trim()}" in it.`
      : TR.who === "vc" ? "Nobody said anything on voice chat in this recording."
        : TR.who === "mic" ? "Nothing on the mic in this recording." : "Nothing said in this recording."));
    return;
  }
  const both = TR.who === "both";
  // One string: a 10 hour stream is a few thousand lines.
  body.innerHTML = TR.items.map((x, i) =>
    `<div class="tr-line who-${x.who}" data-i="${i}">` +
    `<span class="tr-t">${fmtTime(x.a)}</span>` +
    (both ? `<span class="tr-who">${TR_WHO[x.who]}</span>` : "") +
    `<span class="tr-x">${trMark(x.text)}</span>` +
    `<button type="button" class="tr-mk" tabindex="-1" title="Make this line a marker (or what you've selected)" aria-label="Make a marker">${TR_FLAG}</button>` +
    `<button type="button" class="tr-add" tabindex="-1" title="Put this line in the doc you're writing" aria-label="Put this line in">+</button>` +
    `</div>`).join("");
  trTick(true);
}

/* ---------------- the line being said ---------------- */

// The last line that starts at or before t.
function trIndexAt(t) {
  let lo = 0;
  let hi = TR.starts.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (TR.starts[mid] <= t + 0.05) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return at;
}

function trTick(jump = false) {
  if (!TR.items.length || !trHere()) return;
  const t = vid.currentTime;
  let i = trIndexAt(t);
  // Just clicked: that line stays lit through the lead-in before it starts.
  if (TR.pick) {
    if (t >= TR.pick.from - 0.1 && t < TR.pick.at + 0.05) i = TR.pick.i;
    else TR.pick = null;
  }
  const body = trEl.scTrBody;
  if (i !== TR.now) {
    body.querySelector(".tr-line.now")?.classList.remove("now");
    TR.now = i;
  }
  const row = i >= 0 ? body.children[i] : null;
  if (!row) return;
  // Lit while it's being said, dim after it ends (the gap to the next line).
  row.classList.add("now");
  row.classList.toggle("past", t > TR.items[i].b + 0.3);
  if (TR.follow && (jump || Date.now() - TR.userAt > 3000)) trScrollTo(row);
}

function trScrollTo(row) {
  const body = trEl.scTrBody;
  const top = row.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
  if (top < body.scrollTop + body.clientHeight * 0.15 || top > body.scrollTop + body.clientHeight * 0.7) {
    body.scrollTop = Math.max(0, top - body.clientHeight * 0.3);
  }
}

// A seek goes there at once ("seeking": the time is already the new one while
// a big recording is still loading it), playing moves the lit line along.
for (const ev of ["timeupdate", "seeking", "seeked"]) vid.addEventListener(ev, () => trTick(ev !== "timeupdate"));

// Scrolling the list yourself: Follow leaves it alone for a few seconds.
for (const ev of ["wheel", "pointerdown", "touchstart", "keydown"]) {
  trEl.scTrBody.addEventListener(ev, () => { TR.userAt = Date.now(); }, { passive: true });
}

/* ---------------- clicks ---------------- */

// A line into the doc being written, the way a marker's + does it.
function trInto(x) {
  const lab = scLabeled() ? `${TR.rec.n} ${SC_DOT} ` : "";
  const line = `[${lab}${fmtTime(x.a)}] ${x.who === "vc" ? "VC: " : ""}"${x.text}"`;
  const ta = scBox();
  if (SC.doc === "beats") {
    const v = ta.value;
    const [a, b] = scLineAt(v, ta.selectionStart);
    const cur = v.slice(a, b);
    const hit = BEAT_RE.exec(cur);
    if (hit && ta.selectionEnd <= b && !cur.slice(hit[0].length).trim()) {
      ta.focus();
      ta.setSelectionRange(b, b);
      scType(ta, (/\s$/.test(cur) ? "" : " ") + line);
      return;
    }
  }
  scInsert(ta, line + "\n");
}

trEl.scTrBody.addEventListener("click", (ev) => {
  const row = ev.target.closest(".tr-line");
  if (!row) return;
  const x = TR.items[Number(row.dataset.i)];
  if (!x) return;
  if (ev.target.closest(".tr-add")) {
    if (trNoAdd()) return;
    trInto(x);
    return;
  }
  if (ev.target.closest(".tr-mk")) {
    const sel = trPicked();
    trMarker(sel?.some((p) => p.x === x) ? sel : [{ x, text: x.text }]);
    return;
  }
  // Dragged over some of it to select it: not a click to play it.
  if (trPicked()) return;
  // A beat before the line, so its first word isn't cut off.
  TR.userAt = 0;
  const from = Math.max(0, x.a - 0.25);
  TR.pick = { i: Number(row.dataset.i), from, at: x.a };
  trGo(from);
});

/* ---------------- lines into a marker ----------------
   A line's flag makes it a marker at the line's start, what was said as its
   note ("VC: " before voice chat's). Select some of the transcript (part of
   a line, or across a few) and Make marker by it does the same with just
   that, at the first line's start. */

// What's selected in the list, line by line ([{x, text}]), else null.
function trPicked() {
  const body = trEl.scTrBody;
  const sel = body.ownerDocument.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!body.contains(r.commonAncestorContainer) && !r.intersectsNode(body)) return null;
  const out = [];
  for (const row of body.querySelectorAll(".tr-line")) {
    if (!r.intersectsNode(row)) continue;
    const part = body.ownerDocument.createRange();
    part.selectNodeContents(row.querySelector(".tr-x"));
    if (r.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(r.startContainer, r.startOffset);
    if (r.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(r.endContainer, r.endOffset);
    const text = part.toString().replace(/\s+/g, " ").trim();
    const x = TR.items[Number(row.dataset.i)];
    if (text && x) out.push({ x, text });
  }
  return out.length ? out : null;
}

// In quotes, one pair per run of the same voice.
function trNoteOf(parts) {
  const runs = [];
  for (const p of parts) {
    const last = runs[runs.length - 1];
    if (last && last.who === p.x.who) last.text += ` ${p.text}`;
    else runs.push({ who: p.x.who, text: p.text });
  }
  return runs.map((p) => `${p.who === "vc" ? "VC: " : ""}"${p.text}"`).join(" ");
}

async function trMarker(parts) {
  if (!parts?.length) return;
  if (!trHere()) {
    trSay("Open this recording on the player to make markers from its transcript.");
    return;
  }
  const t = parts[0].x.a;
  const note = trNoteOf(parts);
  try {
    const m = await inOrder(() => saveMarker({ t, note }));   // marks.js: the M key's add, with its undo
    pushMarkUndo("add marker", null, m);
    MK.selected = m.id;
    renderMarks();
    trEl.scTrBody.ownerDocument.getSelection()?.removeAllRanges();
    trPickShow();
    trSay(`Marker at ${fmtTime(t)}: ${note}`);
  } catch (e) {
    trSay(`Couldn't make the marker: ${e.message}`);
  }
}

const trPickBtn = document.createElement("button");
trPickBtn.type = "button";
trPickBtn.className = "tr-pick";
trPickBtn.hidden = true;
trPickBtn.innerHTML = `${TR_FLAG}<span>Make marker</span>`;
trEl.scTrPanel.append(trPickBtn);
trPickBtn.addEventListener("mousedown", (ev) => ev.preventDefault());   // keeps the selection
trPickBtn.addEventListener("click", () => trMarker(trPicked()));

// Make marker under the end of what's selected, while something is.
function trPickShow() {
  const parts = trPicked();
  trPickBtn.hidden = !parts;
  if (!parts) return;
  const sel = trEl.scTrBody.ownerDocument.getSelection();
  const rects = sel.getRangeAt(0).getClientRects();
  const end = rects[rects.length - 1];
  const panel = trEl.scTrPanel.getBoundingClientRect();
  const body = trEl.scTrBody.getBoundingClientRect();
  if (!end) { trPickBtn.hidden = true; return; }
  const w = trPickBtn.offsetWidth;
  const top = clamp(end.bottom + 4, body.top, body.bottom - trPickBtn.offsetHeight);
  trPickBtn.style.top = `${Math.round(top - panel.top)}px`;
  trPickBtn.style.left = `${Math.round(clamp(end.right - w / 2, panel.left + 8, panel.right - w - 8) - panel.left)}px`;
  trPickBtn.title = `Make a marker at ${fmtTime(parts[0].x.a)} with what's selected as its note`;
}

let trPickRaf = 0;
const trPickSoon = () => { cancelAnimationFrame(trPickRaf); trPickRaf = requestAnimationFrame(trPickShow); };
document.addEventListener("selectionchange", trPickSoon);
trEl.scTrBody.addEventListener("scroll", trPickSoon, { passive: true });

trEl.scTrView.addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-who]");
  if (!b || b.dataset.who === TR.who) return;
  TR.who = b.dataset.who;
  try { localStorage.setItem("script.trWho", TR.who); } catch {}
  trRender();
});

trEl.scTrFollow.addEventListener("click", () => {
  TR.follow = !TR.follow;
  try { localStorage.setItem("script.trFollow", TR.follow ? "1" : "0"); } catch {}
  TR.userAt = 0;
  trRender();
});

let trFindTimer = 0;
trEl.scTrFind.addEventListener("input", () => {
  clearTimeout(trFindTimer);
  trFindTimer = setTimeout(() => { TR.find = trEl.scTrFind.value; trRender(); }, 150);
});
trEl.scTrFind.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && trEl.scTrFind.value) {
    ev.stopPropagation();
    trEl.scTrFind.value = "";
    TR.find = "";
    trRender();
  }
});

// The + goes away on the Markers tab (that doc's lines are the markers'), back on the other two.
new MutationObserver(() => trEl.scTrPanel.classList.toggle("noadd", trNoAdd()))
  .observe(document.getElementById("scDocTabs"), { attributes: true, subtree: true, attributeFilter: ["aria-selected", "class"] });

/* ---------------- its share of the column ---------------- */

// As weights out of 100: grow factors adding up to under 1 would leave the
// rest of the column empty (the markers alone, while the transcript is out).
function trApplyFrac() {
  const mk = document.getElementById("scMkPanel");
  mk.style.flex = `${Math.round((1 - TR.frac) * 100)} 1 0`;
  trEl.scTrPanel.style.flex = trPopped() || trWorkOn() ? "" : `${Math.round(TR.frac * 100)} 1 0`;
}

{
  const sp = trEl.scTrSplit;
  sp.tabIndex = 0;
  sp.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    sp.setPointerCapture(ev.pointerId);
    sp.classList.add("on");
    const mk = document.getElementById("scMkPanel");
    const top = mk.getBoundingClientRect().top;
    const span = mk.offsetHeight + trEl.scTrPanel.offsetHeight;
    const move = (e) => {
      TR.frac = clamp(1 - (e.clientY - top) / span, 0.15, 0.85);
      trApplyFrac();
    };
    const up = () => {
      sp.classList.remove("on");
      sp.removeEventListener("pointermove", move);
      sp.removeEventListener("pointerup", up);
      sp.removeEventListener("pointercancel", up);
      try { localStorage.setItem("script.trFrac", String(TR.frac)); } catch {}
    };
    sp.addEventListener("pointermove", move);
    sp.addEventListener("pointerup", up);
    sp.addEventListener("pointercancel", up);
  });
  sp.addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
    ev.preventDefault();
    ev.stopPropagation();
    TR.frac = clamp(TR.frac + (ev.key === "ArrowUp" ? 0.05 : -0.05), 0.15, 0.85);
    trApplyFrac();
    try { localStorage.setItem("script.trFrac", String(TR.frac)); } catch {}
  });
}
trApplyFrac();

/* ---------------- the pop-out ---------------- */

function trPopOut() {
  if (trPopped()) { TR.win.focus(); return; }
  const g = TR.geo;
  const feats = ["popup", `width=${g.width || 560}`, `height=${g.height || 900}`];
  if (Number.isFinite(g.left)) feats.push(`left=${g.left}`, `top=${g.top}`);
  const win = window.open("", "scTranscript", feats.join(","));
  if (!win) { scMsg("The browser blocked the window. Allow pop-ups for this page and try again."); return; }
  const d = win.document;
  scPopStyles(d, `html, body { height: 100%; min-height: 0; overflow: hidden; }
    body { display: flex; flex-direction: column; padding: 10px; }
    .sc-trpanel { flex: 1 !important; min-height: 0; }`);
  const name = trWorkOn() ? document.getElementById("editorTitle").textContent
    : document.getElementById("scTitle").textContent;
  d.title = `${name || "Script"} · transcript`;
  d.body.replaceChildren(trEl.scTrPanel);
  trEl.scTrPanel.classList.add("popped");
  scPopKeys(win, d);       // Find keeps its own keys
  d.addEventListener("selectionchange", trPickSoon);
  win.addEventListener("pagehide", () => trPopIn());
  TR.win = win;
  TR.timer = setInterval(() => (TR.win.closed ? trPopIn() : trPopSaveGeo()), 700);
  trHomeNote().hidden = false;
  trEl.scTrSplit.hidden = true;
  trEl.scTrPop.setAttribute("aria-pressed", "true");
  trEl.scTrPop.title = "Bring the transcript back";
  trApplyFrac();
  trTick(true);
}

function trPopSaveGeo() {
  const w = TR.win;
  if (!w || w.closed) return;
  const g = { left: w.screenX, top: w.screenY, width: w.innerWidth, height: w.innerHeight };
  if (JSON.stringify(g) === JSON.stringify(TR.geo)) return;
  TR.geo = g;
  try { localStorage.setItem("script.trPop", JSON.stringify(g)); } catch {}
}

function trPopIn() {
  const win = TR.win;
  if (!win) return;
  clearInterval(TR.timer);
  trPopSaveGeo();
  TR.win = null;
  trEl.scTrPanel.classList.remove("popped");
  const note = trHomeNote();
  note.before(trEl.scTrPanel);
  if (!win.closed) win.close();
  note.hidden = true;
  trEl.scTrSplit.hidden = false;
  trEl.scTrPop.setAttribute("aria-pressed", "false");
  trEl.scTrPop.title = "Pop the transcript out into its own window (for another monitor)";
  trApplyFrac();
  trTick(true);
}

trEl.scTrPop.addEventListener("click", () => (trPopped() ? trPopIn() : trPopOut()));
document.getElementById("scTrBack").addEventListener("click", trPopIn);
document.getElementById("trPaneBack").addEventListener("click", trPopIn);
window.addEventListener("pagehide", () => { if (trPopped()) TR.win.close(); });

trRender();
