/* Twitch clips in the Cut editor (Clip Catcher phase 3).

   The "Twitch clips" tab beside Segments lists every clip viewers made of
   this stream, most viewed first, with who made it. They're drawn as a purple
   strip along the top of the timeline. "+ Segment" turns one into a segment
   named after the clip, starting from the clip's own bounds (then I / O and
   the handles adjust it like any segment), and it exports like the rest.

   catcher.py does the finding: it asks Twitch for the stream's clips and puts
   each one on this recording with the sync map (stream drops included). The
   editor only reads that, so nothing here talks to Twitch directly. */

const TC = { data: null, path: null, pane: "segs", poll: 0 };

function initClips() {
  TC.path = S.meta.src;
  TC.data = null;
  // A recording's workspace gets the transcript tab (transcript.js moves the panel in).
  const work = E.marks && !E.hosted;
  $("paneTrTab").hidden = !work;
  if (work && typeof trWork === "function") trWork(MK.path || S.meta.src);
  showPane(TC.pane);
  renderClipsPane();
  loadClips();
}

function teardownClips() {
  if (typeof trWorkEnd === "function") trWorkEnd();   // the transcript panel goes back to Scripts
  $("paneTrTab").hidden = true;
  clearTimeout(TC.poll);
  TC.data = null;
  TC.path = null;
  $("clipLayer").innerHTML = "";
}

async function loadClips() {
  clearTimeout(TC.poll);
  const path = TC.path;
  let data;
  try {
    data = await api(`/api/catcher/clips?path=${encodeURIComponent(path)}`);
  } catch (e) {
    data = { error: e.message, clips: [] };
  }
  if (TC.path !== path) return;              // the editor moved on meanwhile
  TC.data = data;
  renderClipsPane();
  renderClipBands();
  // Still being worked out (just tracked, or Twitch not asked yet): look again.
  if (data.tracked && (data.kind == null || (data.kind === "stream" && data.connected && !data.fetched_at))) {
    TC.poll = setTimeout(loadClips, 15000);
  }
}

// Segments, the recording's markers (while Show > Markers is on), Twitch
// clips, or the transcript (a recording's workspace only). The export button
// under them belongs to the segments, so the markers tab, which has its own
// Export, and the transcript hide it.
function showPane(pane) {
  if (pane === "marks" && $("paneMarksTab").hidden) pane = "segs";
  if (pane === "tr" && $("paneTrTab").hidden) pane = "segs";
  TC.pane = pane;
  $("segPane").hidden = pane !== "segs";
  $("markPane").hidden = pane !== "marks";
  $("clipPane").hidden = pane !== "clips";
  $("trPane").hidden = pane !== "tr";
  $("segFoot").hidden = pane === "marks" || pane === "tr";
  document.querySelectorAll("#paneTabs .pane-tab").forEach((b) =>
    b.classList.toggle("on", b.dataset.pane === pane));
  if (pane === "tr" && typeof trTick === "function") trTick(true);   // a hidden list can't scroll to the line
}
document.querySelectorAll("#paneTabs .pane-tab").forEach((b) =>
  b.addEventListener("click", () => showPane(b.dataset.pane)));

function clipUsable(c) { return c.start != null && !c.outside; }
function clipSegment(c) { return E.segments.find((s) => s.twitch?.id === c.id) || null; }

function fmtAgo(iso) {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/* ---------- making segments ---------- */
function clipToSegment(c) {
  const have = clipSegment(c);
  if (have || !clipUsable(c)) return have;
  const inS = clamp(c.start, 0, Math.max(0, S.meta.dur - 0.2));
  const seg = {
    id: newSegId(),
    name: c.title || `clip by ${c.creator}`,
    inS,
    outS: clamp(c.start + (c.duration || 30), inS + 0.2, S.meta.dur),
    twitch: { id: c.id, title: c.title, creator: c.creator, views: c.views, url: c.url },
  };
  E.segments.push(seg);
  return seg;
}

function addClip(c) {
  pushUndo("add Twitch clip");
  const seg = clipToSegment(c);
  if (!seg) return;
  saveSegments();
  selectSegment(seg.id);
  renderClipsPane();
}

function addAllClips() {
  const todo = (TC.data?.clips || []).filter((c) => clipUsable(c) && !clipSegment(c));
  if (!todo.length) return;
  pushUndo("add all Twitch clips");
  // Recording order, so the segment list (and the exported files) read like the stream.
  todo.sort((a, b) => a.start - b.start).forEach(clipToSegment);
  renderSegments();
  saveSegments();
  renderClipsPane();
  flashUndo(todo.length === 1 ? "Added 1 Twitch clip as a segment" : `Added ${todo.length} Twitch clips as segments`);
}

function watchClip(c) {
  if (!clipUsable(c)) return;
  vid.currentTime = c.start;
  ensureVisible(c.start, c.start + (c.duration || 30));
  if (vid.paused) togglePlay();
}

/* ---------- the tab ---------- */
function tcMsg(text) { return phoneEl("div", "tc-msg", text); }

function renderClipsPane() {
  const d = TC.data;
  const head = $("clipHead");
  const list = $("clipList");
  head.innerHTML = "";
  list.innerHTML = "";
  $("clipCount").textContent = d?.clips?.length || "";
  if (!d) { list.append(tcMsg("Looking for this stream's clips…")); return; }
  if (d.error) { list.append(tcMsg("Couldn't load clips: " + d.error)); return; }

  if (!d.tracked) {
    list.append(tcMsg("Clip Catcher isn't tracking this recording, so it doesn't know its Twitch VOD. " +
      "Track it and the worker lines it up with Twitch and gets its clips within a few minutes " +
      "(it makes the compressed copy too)."));
    const b = phoneBtn("Track this recording", "", async () => {
      b.disabled = true;
      try { await post("/api/catcher/track", { path: TC.path }); loadClips(); }
      catch (e) { list.append(tcMsg("Couldn't track it: " + e.message)); b.disabled = false; }
    });
    list.append(b);
    return;
  }
  if (d.kind == null) { list.append(tcMsg("Checking with Twitch whether this was a stream…")); return; }
  if (d.kind !== "stream") {
    list.append(tcMsg("This was a recording, not a stream, so it has no Twitch clips."));
    return;
  }
  if (!d.connected) {
    list.append(tcMsg("Connect Twitch once in Settings to see this stream's clips."));
    list.append(phoneBtn("Open Settings", "", () => openSettings()));
    return;
  }

  const usable = d.clips.filter(clipUsable);
  const left = usable.filter((c) => !clipSegment(c)).length;
  head.append(phoneEl("span", "", d.fetched_at
    ? `${d.clips.length} clip${d.clips.length === 1 ? "" : "s"} · checked ${fmtAgo(d.fetched_at)}`
    : "Asking Twitch…"));
  const actions = phoneEl("span", "tc-actions");
  const refresh = phoneBtn("Refresh", "", async () => {
    refresh.disabled = true;
    refresh.textContent = "Asking Twitch…";
    try { TC.data = await post("/api/catcher/clips/refresh", { id: d.id }); }
    catch (e) { TC.data = { ...d, error: e.message }; }
    renderClipsPane();
    renderClipBands();
  });
  actions.append(refresh);
  if (left) actions.append(phoneBtn(`Add all (${left})`, "", addAllClips));
  head.append(actions);
  if (!d.synced) {
    list.append(phoneEl("div", "tc-note", "Not lined up with the Twitch VOD yet, so positions are " +
      "estimated from the start time (within a few seconds)."));
  }
  if (!d.clips.length) {
    list.append(tcMsg("No clips of this stream yet. New ones show up here; Twitch is checked every couple " +
      "of hours for two days after a stream, then daily."));
  }
  for (const c of d.clips) list.append(clipRow(c));
}

function clipRow(c) {
  const seg = clipSegment(c);
  const row = phoneEl("div", "tc-row" + (seg ? " added" : "") + (clipUsable(c) ? "" : " off"));
  const title = phoneEl("div", "tc-title", c.title || "(untitled clip)");
  title.title = c.title || "";
  const meta = phoneEl("div", "tc-meta");
  meta.append("by ", phoneEl("b", "", c.creator || "someone"),
    ` · ${c.views} view${c.views === 1 ? "" : "s"} · ${Math.round(c.duration)}s`);
  const foot = phoneEl("div", "tc-foot");
  const where = c.start == null ? "position pending (Twitch adds it after a few minutes)"
    : c.outside ? "outside this recording"
    : c.aligned ? `at ${fmtTime(c.start)} · matched by audio`
    : `at about ${fmtTime(c.start)} · estimated (its audio couldn't be checked)`;
  const pos = phoneEl("span", c.aligned || c.start == null || c.outside ? "dim" : "tc-est", where);
  foot.append(pos);
  const acts = phoneEl("span", "tc-acts");
  if (c.url) {
    const a = phoneEl("a", "btn ghost small", "Twitch");
    a.href = c.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.addEventListener("click", (ev) => ev.stopPropagation());
    acts.append(a);
  }
  if (seg) {
    acts.append(phoneBtn("In segments", "tc-in", (ev) => { ev.stopPropagation(); showPane("segs"); selectSegment(seg.id); }));
  } else if (clipUsable(c)) {
    acts.append(phoneBtn("+ Segment", "", (ev) => { ev.stopPropagation(); addClip(c); }));
  }
  foot.append(acts);
  row.append(title, meta, foot);
  row.addEventListener("click", () => watchClip(c));
  return row;
}

/* ---------- the timeline strip ---------- */
function renderClipBands() {
  const layer = $("clipLayer");
  if (!layer) return;
  layer.innerHTML = "";
  if (!E.active || E.mode !== "cut" || !S.meta) return;
  for (const c of TC.data?.clips || []) {
    if (!clipUsable(c)) continue;
    const a = c.start, b = c.start + (c.duration || 30);
    if (b < E.viewStart || a > E.viewEnd) continue;
    const left = xOfT(Math.max(a, E.viewStart));
    const band = document.createElement("div");
    band.className = "clip-band" + (clipSegment(c) ? " added" : "");
    band.style.left = `${left}px`;
    band.style.width = `${Math.max(xOfT(Math.min(b, E.viewEnd)) - left, 3)}px`;
    band.title = `${c.title}\nclipped by ${c.creator} · ${c.views} views`;
    layer.append(band);
  }
}
