/* Recordings: where the app opens. Every recording on the left, newest first,
   and everything about the picked one on the right: is it backed up, what's
   been cut from it, its markers, and how long it stays on P:. The routine
   after a stream reads top to bottom on the right: check the backup, Cut
   clips, then Archive or Keep.

   Clip Catcher's rows (/api/catcher/home) are the list; the Stage 1 folder
   (/api/archive, /api/queue) and Marker Sync (/api/marks/clips) fill in each
   one's clips and markers. Keep, Archive and Rename are Storage's own
   (home.js): same checks, same popups. */

const REC = { timer: 0, data: null, clips: null, queue: null, marks: null, tab: "onp", sel: null, menu: false,
  preview: null, speed: 1 };

const stemOf = (name) => String(name || "").replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
const newestFirst = (a, b) => new Date(b.recorded_at) - new Date(a.recorded_at);

async function loadRecordings() {
  clearTimeout(REC.timer);
  if (HM.editing) return recSchedule();      // don't wipe a title being typed
  if (!REC.data) $("recList").innerHTML = `<div class="empty">Loading…</div>`;
  const [home, arch, queue, marks, editor] = await Promise.allSettled([
    api("/api/catcher/home"), api("/api/archive"), api("/api/queue"), api("/api/marks/clips"),
    api("/api/editor-clips")]);
  if (home.status === "rejected") {
    hmError("Couldn't read the recordings: " + home.reason.message);
    if (!REC.data) $("recList").innerHTML = "";
    return recSchedule();
  }
  hmError("");
  REC.data = HM.data = home.value;
  REC.clips = arch.status === "fulfilled" ? arch.value : null;
  REC.queue = queue.status === "fulfilled" ? queue.value : null;
  REC.marks = marks.status === "fulfilled" ? marks.value.clips || [] : null;
  REC.editor = editor.status === "fulfilled" ? editor.value.clips || [] : null;
  if (!HM.editing) recRender();
  recSchedule();
}

// A new recording shows up without a click; while something is recording,
// compressing or going to the phone, the page follows it every few seconds.
function recSchedule() {
  clearTimeout(REC.timer);
  if ($("screen-recordings").hidden) return;
  const busy = REC.data?.sections.some((s) => s.key === "progress" && (s.rows.length || s.live.length))
    || (REC.marks || []).some((c) => c.processing || c.state === "processing")
    || (REC.editor || []).some((c) => c.status === "cutting" || c.status === "uploading");
  REC.timer = setTimeout(loadRecordings, busy ? 5000 : 60000);
}

$("recOpenFile").title = "Open a file Clip Catcher doesn't list, like a LosslessCut export";

/* ---------- the pieces of a recording ---------- */

function recOnP() {
  return REC.data.sections.filter((s) => s.key !== "archived" && s.key !== "gone").flatMap((s) => s.rows).sort(newestFirst);
}
function recArchived() {
  return REC.data.sections.filter((s) => s.key === "archived" || s.key === "gone").flatMap((s) => s.rows).sort(newestFirst);
}

// The Stage 1 folder keeps a recording's clips in a subfolder named after it.
function recClips(r) {
  const stem = stemOf(r.file || r.name);
  return REC.clips?.groups.find((g) => g.vod === stem)?.clips || [];
}
// Clips viewers made of it on Twitch (Clip Catcher finds them), most viewed first.
const recTwitch = (r) => r.twitch?.clips || [];
// Clips the shorts editor asked for on the desk page (editor_clips.py cuts them), newest first.
function recEditor(r) {
  if (!REC.editor) return [];
  const mc = recMarks(r);
  const stem = stemOf(r.file || r.name);
  return REC.editor.filter((c) => (mc && c.clip_id === mc.clip_id) || c.recording === stem)
    .sort((a, b) => String(b.asked_at).localeCompare(String(a.asked_at)));
}
function recEdited(c) {
  for (const g of REC.queue?.groups || []) {
    const q = g.clips.find((x) => normPath(x.path) === normPath(c.path));
    if (q) return q;
  }
  return null;
}
// Its Marker Sync clip (markers, phone), by path, or by name if it moved.
function recMarks(r) {
  const path = normPath(r.raw?.path || r.path);
  const stem = stemOf(r.file || r.name);
  return (REC.marks || []).find((c) => normPath(c.source_path) === path)
    || (REC.marks || []).find((c) => c.source_path && stemOf(c.source_path) === stem) || null;
}

// For Clips: a Stage 1 subfolder's recording title, when Clip Catcher has it.
function recTitleFor(stem) {
  if (!REC.data) return null;
  for (const s of REC.data.sections) {
    const r = s.rows.find((x) => stemOf(x.file) === stem);
    if (r) return r.title;
  }
  return null;
}

function recStatus(r) {
  const p = r.pipeline;
  if (p?.status === "running") return [`${HM_STEPS[p.step] || "Processing"} ${Math.round((p.progress || 0) * 100)}%`, "busy"];
  if (p?.status === "failed") return ["Backup failed", "bad"];
  if (p?.status === "paused") return ["Paused while OBS records", "warn"];
  if (p?.status === "interrupted" || p?.status === "stopped") return ["Backup unfinished", "warn"];
  if (r.archive_pending) return ["Archiving", "busy"];
  if (r.archived) return ["Archived", "ok"];
  const keys = ["compressed", "youtube", "audio"];
  if (keys.every((k) => r.status[k]?.state === "ok")) return ["Backed up", "ok"];
  if (keys.some((k) => r.status[k]?.state === "bad")) return ["Backup problem", "bad"];
  return ["Not backed up yet", "warn"];
}

const kindLabel = (r) => (r.kind === "stream" ? "Stream" : r.kind === "recording" ? "Recording" : null);

/* ---------- render ---------- */

function recRender() {
  const d = REC.data;
  recSpace(d.space, d);
  const working = d.sections.reduce((n, s) => n + s.live.length + s.rows.filter((r) => r.pipeline?.status === "running").length, 0);
  setNavMeta("navRecMeta", working ? `${working} working` : "", "busy");

  const lists = { onp: recOnP(), archived: recArchived(), older: [...d.untracked.rows].sort(newestFirst) };
  const tabs = $("recTabs");
  tabs.replaceChildren();
  for (const [id, label] of [["onp", `On ${hmDrive()}`], ["archived", "Archived"], ["older", "Older"]]) {
    const b = phoneBtn(`${label} · ${lists[id].length}`, "", () => { REC.tab = id; REC.menu = false; recRender(); });
    b.className = REC.tab === id ? "active" : "";
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(REC.tab === id));
    tabs.append(b);
  }

  const rows = lists[REC.tab];
  const keyOf = (r) => (REC.tab === "older" ? "u:" + r.path : r.id);
  const live = REC.tab === "onp" ? d.sections.flatMap((s) => s.live) : [];
  const liveKey = (l) => "live:" + normPath(l.path);
  if (REC.sel?.startsWith("live:") && !live.some((l) => liveKey(l) === REC.sel)) {
    // OBS stopped: stay on it, now as an ordinary recording.
    const done = rows.find((r) => "live:" + normPath(r.raw?.path || r.open?.path || "") === REC.sel);
    REC.sel = done ? keyOf(done) : null;
  }
  if (!rows.some((r) => keyOf(r) === REC.sel) && !live.some((l) => liveKey(l) === REC.sel)) {
    REC.sel = rows.length ? keyOf(rows[0]) : null;
  }

  const list = $("recList");
  list.replaceChildren();
  for (const l of live) {
    const key = liveKey(l);
    const mc = recMarks({ path: l.path, name: l.name });
    const it = phoneBtn("", "", () => recPick(l, key));
    it.className = "rec-item live" + (key === REC.sel ? " sel" : "");
    it.dataset.key = key;
    it.setAttribute("aria-pressed", String(key === REC.sel));
    it.append(phoneEl("span", "rec-item-title", l.name),
      phoneEl("span", "rec-item-meta", `Started ${hmWhen(l.recorded_at)} · ${hmSize(l.bytes)} so far`),
      phoneEl("span", "rec-item-status", ""));
    it.lastChild.append(phoneEl("span", "st busy", "Recording now"),
      phoneEl("span", "dim", mc?.markers ? `${mc.markers} marker${mc.markers === 1 ? "" : "s"}` : "No markers yet"));
    it.title = l.path;
    list.append(it);
  }
  for (const r of rows) list.append(REC.tab === "older" ? recOlderItem(r, keyOf(r)) : recItem(r));
  if (!list.children.length) {
    list.append(phoneEl("div", "empty", REC.tab === "onp"
      ? "Nothing recorded yet. Your next stream or recording shows up here once OBS finishes the file."
      : REC.tab === "archived" ? "Nothing archived yet." : "Nothing older on the drive."));
  }

  recShowDetail(rows.find((r) => keyOf(r) === REC.sel) || live.find((l) => liveKey(l) === REC.sel));
}

// Everything but the preview is redrawn. The player stays put (never even
// detached), so the refresh every few seconds doesn't restart it or knock it
// out of fullscreen; it's only rebuilt when what it plays changes.
function recShowDetail(sel) {
  const box = $("recDetail");
  const live = !!REC.sel?.startsWith("live:") && !!sel;
  const src = !sel || live ? null : REC.tab === "older" ? { key: "file:" + sel.path, path: sel.path, from: "Raw file" }
    : recPreviewSrc(sel);
  if (REC.preview?.key !== src?.key) {
    recPreviewDrop();
    if (src) REC.preview = { key: src.key, el: recPreviewCard(src) };
  }
  // A recording OBS is writing: its markers, kept (like the preview) across
  // the page's refreshes so a note being typed isn't wiped.
  if (REC.live && (!live || REC.live.path !== sel.path)) recLiveDrop();
  if (live && !REC.live) recLiveOpen(sel);
  const keep = [REC.preview?.el, ...(REC.live?.els || [])];
  for (const el of [...box.children]) if (!keep.includes(el)) el.remove();
  if (live) {
    for (const el of REC.live.els) if (el.parentNode !== box) box.append(el);
  } else if (sel) {
    box.prepend(...(REC.tab === "older" ? recOlderDetail(sel) : recDetail(sel)));
  }
  if (REC.preview && REC.preview.el.parentNode !== box) box.append(REC.preview.el);
}

/* ---------- a recording OBS is still writing ----------
   Stream Deck markers land on it while the stream goes on (marker_sync.py
   mark). Here they can be fixed as they come in: the note, the tags, or
   deleted. There's no video until OBS stops; then it's an ordinary
   recording and Cut clips opens it. Looks for new markers every 2 s. */

function recLiveOpen(l) {
  const hero = phoneEl("div", "panel rec-hero");
  const title = phoneEl("h2", "", l.name);
  title.title = l.path;
  const badges = phoneEl("div", "cc-badges");
  badges.append(phoneEl("span", "pc-badge live", "Recording now"));
  hero.append(title, phoneEl("div", "rec-meta", `Started ${hmWhen(l.recorded_at)}`), badges,
    phoneEl("div", "rec-live-hint", "Stream Deck markers show up here within a couple of seconds, newest first. " +
      "Fix a note (Enter saves) or its tags here or on your phone. Cut clips opens once OBS stops."));
  const card = recCard("Stream Deck markers");
  const list = phoneEl("div", "rec-live-list");
  card.append(list);
  REC.live = { path: l.path, els: [hero, card], list, sig: null, timer: 0, state: null };
  recLivePoll();
}

function recLiveDrop() {
  if (!REC.live) return;
  clearTimeout(REC.live.timer);
  for (const el of REC.live.els) el.remove();
  REC.live = null;
}

async function recLivePoll() {
  const lv = REC.live;
  if (!lv) return;
  clearTimeout(lv.timer);
  try {
    const st = await api(`/api/marks/state?path=${encodeURIComponent(lv.path)}&since=${encodeURIComponent(lv.sig || "")}`);
    if (REC.live !== lv) return;
    if (!st.same) {
      lv.sig = st.sig;
      lv.state = st;
      // Not while a note is being typed; the next round redraws it.
      if (!lv.list.contains(document.activeElement)) recLiveRender();
      else lv.sig = null;
    }
  } catch (e) {
    if (REC.live === lv) lv.list.replaceChildren(phoneEl("div", "rec-empty", "Couldn't read the markers: " + e.message));
  }
  if (REC.live === lv && !$("screen-recordings").hidden) lv.timer = setTimeout(recLivePoll, 2000);
}

function recLiveRender() {
  const lv = REC.live;
  const st = lv.state;
  lv.list.replaceChildren();
  const markers = [...(st.markers || [])].sort((a, b) => b.t - a.t);
  if (!markers.length) {
    lv.list.append(phoneEl("div", "rec-empty", "No markers yet. Press a Stream Deck key and it shows up here."));
    return;
  }
  for (const m of markers) lv.list.append(recLiveRow(m, st));
}

function recLiveRow(m, st) {
  const row = phoneEl("div", "rec-live-row");
  const note = document.createElement("input");
  note.type = "text";
  note.className = "rec-live-note";
  note.value = m.note || "";
  note.placeholder = "What happened?";
  note.setAttribute("aria-label", `Note for the marker at ${fmtTime(m.t)}`);
  const saveNote = () => {
    if (note.value.trim() === (m.note || "")) return;
    m.note = note.value.trim();
    recLiveSave({ id: m.id, note: m.note });
  };
  note.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); saveNote(); note.blur(); }
    if (ev.key === "Escape") { ev.preventDefault(); note.value = m.note || ""; note.blur(); }
  });
  note.addEventListener("blur", saveNote);

  const chips = phoneEl("div", "mk-chips");
  const on = new Set(m.tags.map((t) => t.id));
  for (const t of [...m.tags.filter((x) => x.deleted), ...st.tags]) {
    const c = btn("", "mk-chip", () => {
      if (on.has(t.id)) on.delete(t.id); else on.add(t.id);
      c.setAttribute("aria-pressed", String(on.has(t.id)));
      recLiveSave({ id: m.id, tag_ids: [...on] });
    });
    c.setAttribute("aria-pressed", String(on.has(t.id)));
    c.append(phoneEl("span", "", t.name));
    if (t.suffix) c.append(phoneEl("span", "sfx", t.suffix));
    tintTag(c, t);
    chips.append(c);
  }

  const del = btn("Delete", "rec-live-del", () => {
    del.disabled = true;
    post("/api/marks/marker/delete", { clip_id: REC.live.state.clip_id, id: m.id })
      .then(() => recLivePoll()).catch((e) => { del.disabled = false; hmError("Couldn't delete it: " + e.message); });
  });
  del.setAttribute("aria-label", `Delete the marker at ${fmtTime(m.t)}`);
  row.append(phoneEl("span", "rec-live-t", fmtTime(m.t)), note, del, chips);
  return row;
}

async function recLiveSave(fields) {
  const lv = REC.live;
  if (!lv?.state?.clip_id) return;
  try {
    await post("/api/marks/marker", { clip_id: lv.state.clip_id, ...fields });
    if (REC.live === lv) { lv.sig = null; recLivePoll(); }
  } catch (e) {
    hmError("Couldn't save the marker: " + e.message);
  }
}

// Picking one moves the highlight and redraws the right side, but leaves the
// list alone: a double-click's second click has to land on the same box.
function recPick(row, key) {
  REC.sel = key;
  if (HM.editing) return;          // a title's being typed; the refresh after it shows the pick
  REC.menu = false;
  for (const el of $("recList").querySelectorAll(".rec-item[data-key]")) {
    const on = el.dataset.key === key;
    el.classList.toggle("sel", on);
    el.setAttribute("aria-pressed", String(on));
  }
  recShowDetail(row);
}

function recSpace(sp, d) {
  const box = $("recSpace");
  box.replaceChildren();
  box.className = "rec-space";
  let nav = "", navCls = "";
  if (!sp) {
    box.classList.add("low");
    box.append(phoneEl("span", "rec-space-note", "Can't read the recordings drive. Is it connected?"));
    nav = "Drive missing";
    navCls = "bad";
  } else {
    const stuck = (sp.stuck || []).length;
    const due = d.review_count || 0;
    box.classList.toggle("low", !!(sp.low || stuck));
    const text = phoneEl("div", "rec-space-text");
    const line = phoneEl("div", "");
    line.append(phoneEl("b", "", `${sp.drive} ${hmSize(sp.free)} free`), phoneEl("span", "dim", ` of ${hmSize(sp.total)}`));
    const bar = phoneEl("div", "cc-bar");
    for (const [key, cls] of [["raw", "raw"], ["compressed", "comp"], ["backlog", "backlog"], ["other", "other"]]) {
      const seg = phoneEl("div", `cc-seg ${cls}`);
      seg.style.width = `${(sp[key] / sp.total) * 100}%`;
      bar.append(seg);
    }
    text.append(line, bar);
    const say = stuck ? "Uploads stuck" : sp.low ? "Low on space" : due ? `${due} ready to delete` : "Nothing due to delete";
    const note = phoneEl("span", "rec-space-note", say);
    if (due && !sp.low && !stuck) note.style.color = "var(--t2)";
    box.append(text, note, phoneBtn("Storage", "", () => { show("home"); loadHome(); }));
    nav = stuck || sp.low ? say : due ? `${due} to delete` : `${hmSize(sp.free)} free`;
    navCls = stuck || sp.low ? "bad" : "";
  }
  setNavMeta("navStorageMeta", nav, navCls);
}

// Double-click a recording's title, in the list or on its overview, to rename it.
function recRenameOn(r, el) {
  el.title = `${el.title ? el.title + "\n" : ""}Double-click to rename`;
  el.addEventListener("dblclick", (ev) => {
    ev.preventDefault();
    getSelection()?.removeAllRanges();          // the double-click selected a word
    hmRename(r, el);
  });
}

function recItem(r) {
  const it = phoneBtn("", "", () => recPick(r, r.id));
  it.className = "rec-item" + (r.id === REC.sel ? " sel" : "");
  it.dataset.key = r.id;
  it.setAttribute("aria-pressed", String(r.id === REC.sel));
  const [st, cls] = recStatus(r);
  const n = recClips(r).length, tw = recTwitch(r).length, ed = recEditor(r).length;
  const count = [n && `${n} clip${n === 1 ? "" : "s"}`, tw && `${tw} Twitch`, ed && `${ed} editor`]
    .filter(Boolean).join(" · ") || "No clips";
  const status = phoneEl("span", "rec-item-status");
  status.append(phoneEl("span", `st ${cls}`, st), phoneEl("span", "dim", count));
  // The length up top on the right, big enough to spot a 3-second accident at a glance.
  const top = phoneEl("span", "rec-item-top");
  const name = phoneEl("span", "rec-item-title", r.title);
  recRenameOn(r, name);
  top.append(name, phoneEl("span", "rec-item-len", r.duration ? fmtTime(r.duration) : "?"));
  it.append(top, phoneEl("span", "rec-item-meta", [kindLabel(r), hmDay(r.recorded_at)].filter(Boolean).join(" · ")),
    status);
  it.title = r.file;
  return it;
}

function recOlderItem(u, key) {
  const it = phoneBtn("", "", () => recPick(u, key));
  it.className = "rec-item" + (key === REC.sel ? " sel" : "");
  it.dataset.key = key;
  it.append(phoneEl("span", "rec-item-title", u.name),
    phoneEl("span", "rec-item-meta", `${hmDay(u.recorded_at)} · ${hmSize(u.bytes)}` +
      (u.why === "cut" ? " · a cut, not a recording" : "")));
  it.title = u.path;
  return it;
}

/* ---------- the picked recording ---------- */

function recDetail(r) {
  const mc = recMarks(r);
  const onPhone = !!mc && mc.state !== "pc-only";

  // Head: what it is, and the main thing to do with it.
  const hero = phoneEl("div", "panel rec-hero");
  const top = phoneEl("div", "rec-hero-top");
  const text = phoneEl("div", "rec-hero-text");
  const title = phoneEl("h2", "", r.title);
  title.title = r.file;
  recRenameOn(r, title);
  text.append(title, phoneEl("div", "rec-meta", [kindLabel(r), hmWhen(r.recorded_at),
    r.duration ? fmtTime(r.duration) : "length unknown",
    r.bytes ? `${hmSize(r.bytes)} on ${hmDrive()}` : `nothing left on ${hmDrive()}`].filter(Boolean).join("  ·  ")));
  const badges = phoneEl("div", "cc-badges");
  if (r.source === "manual") badges.append(phoneEl("span", "pc-badge plain", "Added by hand"));
  if (r.early) badges.append(phoneEl("span", "pc-badge warn", "Can go early"));
  if (r.keep) badges.append(phoneEl("span", "pc-badge ok", "Kept"));
  if (onPhone) badges.append(phoneEl("span", "pc-badge ok", "On phone"));
  if (badges.children.length) text.append(badges);

  const actions = phoneEl("div", "rec-actions");
  const main = r.open || r.open_compressed;
  if (main) {
    const cut = phoneBtn(r.open ? "Cut clips" : "Open compressed", "", () => openRecording(main));
    cut.className = "btn primary";
    if (!r.open) cut.title = "The raw file is gone; this opens the compressed copy";
    actions.append(cut);
  }
  if (r.open && !onPhone) actions.append(phoneBtn("Send to phone", "", () => openPhoneModal(r.open.path)));
  const more = phoneBtn("•••", "rec-more-btn", (ev) => { ev.stopPropagation(); REC.menu = !REC.menu; recRender(); });
  more.setAttribute("aria-label", `More for ${r.title}`);
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", String(REC.menu));
  actions.append(more);
  if (REC.menu) actions.append(recMenu(r, title));
  top.append(text, actions);
  hero.append(top);
  for (const w of hmWarnings(r)) hero.append(phoneEl("div", "pc-warn", w));
  if (r.kind_unsure) hero.append(phoneEl("div", "pc-warn", HM_UNSURE));

  const grid = phoneEl("div", "rec-grid");
  grid.append(recBackup(r), recClipsCard(r), recMarksCard(r, mc), recDriveCard(r));
  return [hero, grid];
}

function recMenu(r, titleEl) {
  const menu = phoneEl("div", "rec-menu");
  menu.setAttribute("role", "menu");
  menu.addEventListener("click", (ev) => ev.stopPropagation());
  const item = (label, fn) => {
    const b = phoneEl("button", "", label);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.addEventListener("click", () => { REC.menu = false; fn(); });
    menu.append(b);
  };
  item("Rename", () => { recRender(); hmRename(r, $("recDetail").querySelector(".rec-hero h2")); });
  if (r.open && r.open_compressed) item("Open compressed", () => openRecording(r.open_compressed));
  if (r.open) item("Show in folder", () => hmReveal(r.open.path));
  else if (r.open_compressed) item("Show compressed in folder", () => hmReveal(r.open_compressed.path));
  if (r.youtube_url) {
    const a = phoneEl("a", "", "Watch on YouTube");
    a.href = r.youtube_url;
    a.target = "_blank";
    a.rel = "noopener";
    a.setAttribute("role", "menuitem");
    menu.append(a);
  }
  if (r.twitch?.url) {
    const a = phoneEl("a", "", "Twitch VOD");
    a.href = r.twitch.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.setAttribute("role", "menuitem");
    menu.append(a);
  }
  menu.append(phoneEl("div", "rec-menu-sep"));
  item("Delete everything…", () => { recRender(); recDelete(r); });
  menu.lastChild.className = "rec-menu-danger";
  return menu;
}

// A click anywhere else, or Esc, closes the ••• menu.
document.addEventListener("click", () => {
  if (REC.menu && !$("screen-recordings").hidden) { REC.menu = false; recRender(); }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && REC.menu && !$("screen-recordings").hidden) { REC.menu = false; recRender(); }
});

function recCard(title, link) {
  const card = phoneEl("div", "panel rec-card");
  const head = phoneEl("div", "rec-card-head");
  head.append(phoneEl("h3", "", title));
  if (link) head.append(link);
  card.append(head);
  return card;
}

function recBackup(r) {
  let link = null;
  if (r.youtube_url) {
    link = phoneEl("a", "", "Watch");
    link.href = r.youtube_url;
    link.target = "_blank";
    link.rel = "noopener";
  }
  const card = recCard("Backup", link);
  const chips = phoneEl("div", "cc-chips");
  for (const k of ["compressed", "youtube", "audio"].concat(r.keep ? ["keep_copy"] : [])) {
    chips.append(phoneEl("span", `cc-chip ${r.status[k].state}`, r.status[k].text));
  }
  card.append(chips);
  if (r.pipeline?.status === "running") card.append(hmProgress(r, r.pipeline));
  else if (hmPipeNote(r)) card.append(phoneEl("div", "pc-warn", hmPipeNote(r)));
  if (r.twitch) {
    card.append(phoneEl("div", "pc-line", r.twitch.synced
      ? `Lined up with Twitch${r.twitch.drops ? ` (${r.twitch.drops} stream drop${r.twitch.drops === 1 ? "" : "s"})` : ""}`
      : "Not lined up with Twitch yet"));
  }
  // The Scripts page's mic and voice chat lines (transcribe.py).
  const tr = r.transcripts;
  card.append(phoneEl("div", "pc-line", tr
    ? `Transcripts: ${(tr.mic || 0).toLocaleString()} mic line${tr.mic === 1 ? "" : "s"}` +
      (tr.vc != null ? `, ${tr.vc.toLocaleString()} voice chat line${tr.vc === 1 ? "" : "s"}` : "")
    : "No transcripts yet"));
  if (r.can_retry) {
    const foot = phoneEl("div", "rec-card-foot");
    const again = phoneBtn("Try again", "", async () => {
      again.disabled = true;
      try {
        await hmPost("/api/catcher/retry", { id: r.id });
        setTimeout(loadRecordings, 1500);
      } catch (e) {
        hmError(e.message);
        again.disabled = false;
      }
    });
    foot.append(again);
    card.append(foot);
  }
  return card;
}

function recClipsCard(r) {
  const all = phoneEl("a", "", "All clips");
  all.href = "#";
  all.addEventListener("click", (ev) => { ev.preventDefault(); show("clips"); loadCutClips(); });
  const card = recCard("Clips", all);
  const clips = recClips(r);
  if (!REC.clips) card.append(phoneEl("div", "rec-empty", "Couldn't read the Stage 1 folder."));
  else if (!clips.length) card.append(phoneEl("div", "rec-empty", "Nothing cut from this one yet."));
  for (const c of clips) {
    const q = recEdited(c);
    const row = phoneEl("div", "rec-clip");
    const name = phoneEl("span", "rec-clip-name", c.name);
    name.title = c.file || c.path;
    row.append(name);
    for (const t of c.tags) {
      const chip = phoneEl("span", "mk-chip cut-chip", t);
      chip.setAttribute("aria-pressed", "true");
      row.append(chip);
    }
    const done = !!q?.done || q?.live === "exported";
    row.append(phoneEl("span", `state-pill ${done ? "done" : "todo"}`, done ? "Edited" : "To edit"));
    const open = phoneBtn(done ? "Open" : "Edit", "", () => openClip(q || { name: c.name, path: c.path, size: c.size }));
    open.className = done ? "btn ghost small" : "btn primary small";
    row.append(open);
    card.append(row);
  }
  const tw = recTwitch(r);
  if (tw.length) {
    card.append(phoneEl("div", "rec-sub", `Twitch clips · ${tw.length}`));
    for (const c of tw) card.append(recTwitchRow(r, c));
  }
  const ed = recEditor(r);
  if (ed.length) {
    card.append(phoneEl("div", "rec-sub", `Editor clips · ${ed.length}`));
    for (const c of ed) card.append(recEditorRow(r, c));
  }
  return card;
}

// A clip the shorts editor asked for: cut here into its own folder (not
// Stage 1) and sent to him through Dropbox. Open plays it in the workspace.
const REC_ED_STATE = {
  queued: ["Waiting", "queued"], cutting: ["Cutting", "todo"], uploading: ["Sending", "todo"],
  ready: ["Sent", "done"], removed: ["Sent", "done"], failed: ["Failed", "trash"], cancelled: ["Cancelled", "trash"],
};
function recEditorRow(r, c) {
  const row = phoneEl("div", "rec-clip rec-tw");
  const text = phoneEl("div", "rec-tw-text");
  const name = phoneEl("span", "rec-clip-name", c.name || "(no note)");
  name.title = c.file || c.name || "";
  const len = c.in != null && c.out != null ? c.out - c.in : null;
  const meta = phoneEl("span", "rec-tw-meta");
  const busy = (c.status === "cutting" || c.status === "uploading") && c.progress != null;
  meta.append((c.in != null ? `at ${fmtTime(c.in)}` : "no clip") + (len != null ? ` · ${Math.round(len)}s` : "")
    + (c.status === "removed" ? " · off Dropbox" : "") + (c.error ? ` · ${c.error}` : ""));
  text.append(name, meta);
  const [label, cls] = REC_ED_STATE[c.status] || [c.status || "?", "todo"];
  const pill = phoneEl("span", `state-pill ${cls}`, busy ? `${label} ${Math.round(c.progress * 100)}%` : label);
  const acts = phoneEl("span", "rec-tw-acts");
  acts.append(pill);
  if (c.here) {
    const reveal = phoneBtn("Show", "", async () => {
      try { await hmPost("/api/phone/reveal", { path: c.file }); } catch (e) { hmError(e.message); }
    });
    reveal.className = "btn ghost small";
    reveal.title = "Show it in File Explorer";
    acts.append(reveal);
  }
  const main = r.open || r.open_compressed;
  if (main && c.in != null) {
    const open = phoneBtn("Open", "", () => openRecording(main, { at: c.in, len }));
    open.className = "btn primary small";
    open.title = "Open the recording at this clip";
    acts.append(open);
  }
  row.append(text, acts);
  return row;
}

// A viewer's clip: Cut opens the recording on it (the workspace's Twitch
// clips tab, playhead at the clip), where + Segment turns it into a cut.
function recTwitchRow(r, c) {
  const row = phoneEl("div", "rec-clip rec-tw");
  const text = phoneEl("div", "rec-tw-text");
  const name = phoneEl("span", "rec-clip-name", c.title || "(untitled clip)");
  name.title = c.title || "";
  const usable = c.start != null && !c.outside;
  const meta = phoneEl("span", "rec-tw-meta");
  meta.append("by ", phoneEl("b", "", c.creator || "someone"),
    ` · ${c.views} view${c.views === 1 ? "" : "s"} · ${Math.round(c.duration || 0)}s · `
    + (c.start == null ? "position pending" : c.outside ? "outside this recording"
      : `${c.aligned ? "at" : "about"} ${fmtTime(c.start)}`));
  text.append(name, meta);
  const acts = phoneEl("span", "rec-tw-acts");
  if (c.url) {
    const a = phoneEl("a", "btn ghost small", "Watch");
    a.href = c.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.title = "Watch it on Twitch";
    acts.append(a);
  }
  const main = r.open || r.open_compressed;
  if (main && usable) {
    const cut = phoneBtn("Cut", "", () => openRecording(main, { at: c.start, len: c.duration }));
    cut.className = "btn primary small";
    cut.title = "Open the recording at this clip";
    acts.append(cut);
  }
  row.append(text, acts);
  return row;
}

function recMarksCard(r, mc) {
  const card = recCard("Markers");
  const foot = phoneEl("div", "rec-card-foot");
  if (!REC.marks) {
    card.append(phoneEl("div", "rec-empty", "Couldn't read the marker folder."));
    return card;
  }
  if (!mc) {
    card.append(phoneEl("div", "rec-empty",
      "No markers yet. Add them while cutting (M), or send it to your phone and mark it there."));
  } else {
    const n = mc.markers || 0;
    const line = phoneEl("div", "pc-line");
    line.append(phoneEl("b", "", n ? `${n} marker${n === 1 ? "" : "s"}` : "No markers yet"));
    const state = mc.state === "pc-only" ? ["PC only", "pc"]
      : mc.processing || mc.state === "processing"
        ? [mc.progress ? `Sending ${Math.round(mc.progress * 100)}%` : "Sending to phone", "busy"]
        : mc.state === "ready" ? ["On phone", "ok"]
        : mc.state === "needs-update" ? ["Send again", "bad"] : ["Phone failed", "bad"];
    line.append("  ", phoneEl("span", `pc-badge ${state[1]}`, state[0]));
    card.append(line);
    if (mc.vod_title) card.append(phoneEl("div", "pc-line", `Twitch: ${mc.vod_title}`));
    if (mc.state === "failed" && mc.error) card.append(phoneEl("div", "pc-warn", mc.error));
    if (mc.state === "needs-update") {
      card.append(phoneEl("div", "pc-warn", "Made with the old phone-copy version. Send it again to switch it to the Twitch VOD."));
    }
    if (mc.csv && mc.csv_exists) {
      foot.append(phoneBtn("Show CSV", "", () => post("/api/phone/reveal", { path: mc.csv }).catch((e) => hmError(e.message))));
    }
    if (mc.source_path) {
      if (mc.state === "pc-only") foot.append(phoneBtn("Send to phone", "", () => openPhoneModal(mc.source_path)));
      else {
        foot.append(phoneBtn(mc.state === "needs-update" ? "Send again" : "Line up again", "", () =>
          openPhoneModal(mc.source_path, mc.vod_id ? { vod_id: mc.vod_id, start: mc.start, again: true } : { again: true })));
      }
    }
    if (mc.state === "pc-only") foot.append(phoneBtn("Delete markers", "pc-remove", () => marksRemove(mc, loadRecordings)));
    else foot.append(phoneBtn("Take off phone", "pc-remove", () => phoneRemove(mc)));
  }
  if (foot.children.length) card.append(foot);
  return card;
}

function recDriveCard(r) {
  const card = recCard(`On ${hmDrive()}`);
  const clocks = phoneEl("div", "cc-clocks");
  clocks.append(hmClock("Raw", r.raw, false), hmClock("Compressed", r.compressed, true));
  card.append(clocks);
  const foot = phoneEl("div", "rec-card-foot");
  hmArchiveButton(r, foot, loadRecordings);
  const keep = phoneBtn(r.keep ? "Kept" : "Keep", r.keep ? "cc-keep on" : "cc-keep", () => hmKeep(r, keep));
  keep.className = "btn " + (r.keep ? "cc-keep on" : "cc-keep");
  keep.title = r.keep
    ? "Kept: its compressed copy is saved to Dropbox for good. Click to stop keeping it."
    : "Keep this one: its compressed copy gets saved to Dropbox for good";
  keep.disabled = !r.can_keep;
  foot.append(keep);
  card.append(foot);
  return card;
}

/* ---------- Preview: skim it without opening the workspace ----------
   The raw file while it's on P:, the YouTube upload once it's gone (archived),
   else the compressed copy. */
const REC_SPEEDS = [1, 2, 4];

function recPreviewSrc(r) {
  if (r.raw?.here) return { key: "file:" + r.raw.path, path: r.raw.path, from: `Raw file on ${hmDrive()}` };
  if (r.youtube_id) return { key: "yt:" + r.youtube_id, yt: r.youtube_id, url: r.youtube_url, from: "YouTube" };
  if (r.open) return { key: "file:" + r.open.path, path: r.open.path, from: "Compressed copy" };
  return { key: "none", none: true, from: "" };
}

function recPreviewCard(src) {
  const card = phoneEl("div", "panel rec-card rec-preview");
  const head = phoneEl("div", "rec-card-head");
  const h = phoneEl("h3", "", "Preview");
  if (src.from) h.append(phoneEl("span", "rec-preview-from", src.from));
  head.append(h);
  card.append(head);
  if (src.none) {
    card.append(phoneEl("div", "rec-empty", `Nothing to play: it's not on ${hmDrive()} and not on YouTube.`));
  } else if (src.yt) {
    const a = phoneEl("a", "", "Open on YouTube");
    a.href = src.url;
    a.target = "_blank";
    a.rel = "noopener";
    head.append(a);
    const f = document.createElement("iframe");
    f.className = "rec-preview-player";
    // enablejsapi lets leaving the page pause it (recPreviewPause).
    f.src = `https://www.youtube.com/embed/${encodeURIComponent(src.yt)}?rel=0&enablejsapi=1`;
    f.title = "YouTube upload";
    f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    f.allowFullscreen = true;
    f.referrerPolicy = "strict-origin-when-cross-origin";      // YouTube's embeds refuse to play without one
    card.append(f);
  } else {
    const v = document.createElement("video");
    v.className = "rec-preview-player";
    v.controls = true;
    v.preload = "metadata";
    v.defaultPlaybackRate = REC.speed;
    v.src = `/api/media?path=${encodeURIComponent(src.path)}`;
    const speeds = phoneEl("div", "sc-switch rec-speed");
    speeds.setAttribute("aria-label", "Playback speed");
    for (const s of REC_SPEEDS) {
      const b = phoneEl("button", "", `${s}×`);
      b.type = "button";
      b.dataset.speed = s;
      b.addEventListener("click", () => { REC.speed = v.defaultPlaybackRate = v.playbackRate = s; });
      speeds.append(b);
    }
    // Chrome's own speed menu changes it too; the buttons follow.
    const sync = () => { for (const b of speeds.children) b.classList.toggle("active", Number(b.dataset.speed) === v.playbackRate); };
    v.addEventListener("ratechange", sync);
    sync();
    v.addEventListener("error", () => {
      speeds.remove();
      v.replaceWith(phoneEl("div", "pc-warn",
        `Couldn't play it here: ${hmDrive()} may be disconnected, or Chrome can't decode this file.`));
    });
    head.append(speeds);
    card.append(v);
  }
  return card;
}

// A different recording: stop the old player's download too, not just its sound.
function recPreviewDrop() {
  const v = REC.preview?.el.querySelector("video");
  if (v) { v.pause(); v.removeAttribute("src"); v.load(); }
  REC.preview?.el.remove();
  REC.preview = null;
}

// Leaving the page (Cut clips, the menu) pauses it; the spot's kept for coming back.
function recPreviewPause() {
  const p = REC.preview?.el.querySelector(".rec-preview-player");
  if (p?.tagName === "VIDEO") p.pause();
  else p?.contentWindow?.postMessage(JSON.stringify({ event: "command", func: "pauseVideo", args: [] }),
    "https://www.youtube.com");
}

/* ---------- Delete everything: two popups ----------
   For recordings made by accident. 1: every copy that goes, as the server
   finds them (raw, compressed, YouTube, Dropbox audio and Keep copy). 2: type
   the recording's date and length, which the server checks again before it
   deletes anything. Clips cut from it and its markers stay. */
const RD = { row: null, plan: null, step: 0, busy: false };

function rdClose() {
  if (RD.busy) return;
  $("recDelModal").hidden = true;
  RD.row = RD.plan = null;
}

async function recDelete(r) {
  Object.assign(RD, { row: r, plan: null, step: 1, busy: false });
  $("recDelTitle").textContent = "Delete everything?";
  $("recDelBody").innerHTML = `<div class="empty">Checking what this recording has…</div>`;
  $("recDelError").hidden = true;
  $("recDelNext").textContent = "Continue";
  $("recDelNext").disabled = true;
  $("recDelModal").hidden = false;
  try {
    RD.plan = await hmPost("/api/catcher/delete-all/plan", { id: r.id });
  } catch (e) {
    $("recDelBody").innerHTML = "";
    $("recDelError").textContent = "Couldn't check: " + e.message;
    $("recDelError").hidden = false;
    return;
  }
  const p = RD.plan, body = $("recDelBody");
  body.replaceChildren();
  const lead = phoneEl("p", "");
  lead.append("Every copy of ", phoneEl("b", "", p.title), " goes, for good. None of it can be recovered:");
  body.append(lead);
  const list = phoneEl("div", "rd-list");
  for (const it of p.items) {
    const row = phoneEl("div", "rd-item");
    row.append(phoneEl("b", "", it.what + (it.bytes ? `  ·  ${hmSize(it.bytes)}` : "")), phoneEl("span", "dim", it.detail));
    list.append(row);
  }
  body.append(list);
  const clips = recClips(r).length, mc = recMarks(r), marks = mc?.markers || 0;
  if (clips || marks) {
    body.append(phoneEl("p", "dim", "Staying: " + [clips ? `${clips} clip${clips === 1 ? "" : "s"} cut from it` : "",
      marks ? `${marks} marker${marks === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ") + "."));
  }
  if (p.unfinished) body.append(phoneEl("p", "pc-warn", "A delete of this one stopped partway; this finishes it."));
  if (p.busy) {
    $("recDelError").textContent = `Clip Catcher is in the middle of a step on it (${HM_STEPS[p.busy] || p.busy}). ` +
      "Wait for it to finish, then delete.";
    $("recDelError").hidden = false;
    return;
  }
  $("recDelNext").disabled = false;
}

// Typed like the popup shows them: month/day/year (any separator), and m:ss or h:mm:ss.
function rdMatches(p, date, len) {
  const nums = (date.match(/\d+/g) || []).map(Number);
  const want = p.date.split("/").map(Number);
  if (nums.length !== 3) return false;
  if (nums[2] < 100) nums[2] += 2000;
  if (nums.some((n, i) => n !== want[i])) return false;
  if (p.length === "unknown") return len.trim().toLowerCase() === "unknown";
  return /^\d+(:\d+){1,2}$/.test(len.trim()) && parseTime(len) === parseTime(p.length);
}

function rdStep2() {
  const p = RD.plan, body = $("recDelBody");
  RD.step = 2;
  $("recDelTitle").textContent = "Last check";
  body.replaceChildren();
  const lead = phoneEl("p", "");
  lead.append("To delete ", phoneEl("b", "", p.title), ", type its date and length:");
  const shown = phoneEl("div", "rd-typed");
  shown.append(phoneEl("span", "", "Date "), phoneEl("b", "", p.date), phoneEl("span", "", "   Length "), phoneEl("b", "", p.length));
  const fields = phoneEl("div", "rd-fields");
  const field = (label, id, hint) => {
    const l = phoneEl("label", "rd-field");
    const input = document.createElement("input");
    input.type = "text";
    input.id = id;
    input.placeholder = hint;
    input.autocomplete = "off";
    input.spellcheck = false;
    l.append(phoneEl("span", "", label), input);
    fields.append(l);
    return input;
  };
  const date = field("Date", "recDelDate", "month/day/year");
  const len = field("Length", "recDelLen", p.length === "unknown" ? "unknown" : "m:ss");
  const sync = () => { $("recDelNext").disabled = !rdMatches(p, date.value, len.value); };
  for (const input of [date, len]) {
    input.addEventListener("input", sync);
    // Paste is off on purpose: typing it is the check.
    input.addEventListener("paste", (e) => e.preventDefault());
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && !$("recDelNext").disabled) rdConfirm();
      if (e.key === "Escape") rdClose();
    });
  }
  body.append(lead, shown, fields,
    phoneEl("p", "cc-final-warn", "This deletes the raw file, the compressed copy, the YouTube upload and the Dropbox copies."));
  $("recDelNext").textContent = "Delete everything";
  $("recDelNext").disabled = true;
  date.focus();
}

async function rdConfirm() {
  const p = RD.plan, btn = $("recDelNext");
  btn.disabled = true;
  btn.textContent = "Deleting…";
  RD.busy = true;
  $("recDelError").hidden = true;
  try {
    const res = await hmPost("/api/catcher/delete-all", { id: p.id, date: $("recDelDate").value, length: $("recDelLen").value });
    RD.busy = false;
    rdClose();
    REC.sel = null;
    hmOk(`Deleted ${res.title}` + (res.deleted.length ? `: ${res.deleted.join(", ")}.` : "."));
    loadRecordings();
  } catch (e) {
    RD.busy = false;
    btn.textContent = "Delete everything";
    btn.disabled = !rdMatches(p, $("recDelDate").value, $("recDelLen").value);
    $("recDelError").textContent = e.message;
    $("recDelError").hidden = false;
    loadRecordings();             // whatever did go is gone; the list shows what's left
  }
}

$("recDelNext").addEventListener("click", () => { if (RD.step === 1) rdStep2(); else rdConfirm(); });
$("recDelCancel").addEventListener("click", rdClose);
$("recDelClose").addEventListener("click", rdClose);
$("recDelModal").addEventListener("click", (e) => { if (e.target === $("recDelModal")) rdClose(); });
$("recDelModal").addEventListener("keydown", (e) => { if (e.key === "Escape") rdClose(); });

/* ---------- older: on the drive from before Clip Catcher tracked it ---------- */

function recOlderDetail(u) {
  const hero = phoneEl("div", "panel rec-hero");
  const top = phoneEl("div", "rec-hero-top");
  const text = phoneEl("div", "rec-hero-text");
  text.append(phoneEl("h2", "", u.name),
    phoneEl("div", "rec-meta", `${hmWhen(u.recorded_at)}  ·  ${hmSize(u.bytes)} on ${hmDrive()}`));
  const actions = phoneEl("div", "rec-actions");
  const cut = phoneBtn("Cut clips", "", () => openRecording({ name: u.name, path: u.path, size: u.bytes, mtime: u.mtime }));
  cut.className = "btn primary";
  actions.append(cut, phoneBtn("Show in folder", "", () => hmReveal(u.path)));
  top.append(text, actions);
  hero.append(top);
  const note = phoneEl("div", "pc-line",
    `Recorded before ${hmDay(REC.data.settings.tracked_since + "T00:00")}, when Clip Catcher started tracking. ` +
    "It's never compressed, uploaded or deleted on its own; clear it yourself.");
  if (u.why === "cut") note.textContent = "A cut, not a recording. " + note.textContent;
  hero.append(note);
  return [hero];
}
