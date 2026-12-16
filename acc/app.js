/* Clip Editor -- app shell: state, the menu, Clips, settings.
   Editor internals live in editor.js (initEditor / teardownEditor); the
   Recordings screen in recordings.js, Storage in home.js.

   Two stages share one editor screen:
     cut  -- a recording's workspace: segments and markers -> lossless export
     edit -- stage 2, one stage 1 clip, layout/crop/mix -> finished export
     live -- one stage 1 clip edited horizontally for AirKirbyLIVE: cuts,
             the intro and music on a sequence timeline (sequence.js) */

const S = {
  config: null,
  mode: "cut",         // "cut" | "edit" | "live"
  recording: null,     // stage 1 source {name, path, size, mtime}
  clip: null,          // stage 2 source {name, path, ...}
  queue: null,         // {groups:[{vod, clips:[...]}]}
  sessionId: null,
  meta: null,
  peaks: null,
};

// The Script tab's pop-out window borrows a few of the page's nodes (the
// player's timeline, the marker box); their ids are found there meanwhile.
let popDoc = null;
const $ = (id) => document.getElementById(id) || popDoc?.getElementById(id) || null;
// The editor is on a clip (vertical or horizontal), not a recording.
const onClip = () => S.mode === "edit" || S.mode === "live";
const api = async (path, opts) => {
  const r = await fetch(path, opts);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).detail || msg; } catch {}
    throw new Error(msg);
  }
  return r.json();
};
const post = (path, body) =>
  api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/* Clicking a box's dark backdrop closes it. A drag that started inside the
   box (selecting text in a field) and let go out on the backdrop also ends in
   a click there, and closed the box mid-edit; only a press that starts on the
   backdrop counts now. Every box goes through here. */
let PRESSED_ON = null;
document.addEventListener("pointerdown", (e) => { PRESSED_ON = e.target; }, true);
document.addEventListener("click", (e) => {
  if (e.target.classList?.contains("modal") && PRESSED_ON !== e.target) e.stopPropagation();
}, true);

/* ---------- time helpers ---------- */
function fmtTime(s, ms = false) {
  s = Math.max(0, s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const secStr = ms ? sec.toFixed(2).padStart(5, "0") : String(Math.floor(sec)).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${secStr}` : `${m}:${secStr}`;
}
// Typing somewhere: a field, or 2 · Script's doc (a contenteditable). Hotkeys wait.
const typingIn = (el) => !!el && (["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName) || el.isContentEditable);
function parseTime(str) {
  const parts = String(str).trim().split(":").map((p) => p.trim());
  if (parts.some((p) => p === "" || isNaN(p))) return null;
  let s = 0;
  for (const p of parts) s = s * 60 + parseFloat(p);
  return s;
}
function fmtSize(bytes) {
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? gb.toFixed(2) + " GB" : (bytes / 1024 ** 2).toFixed(0) + " MB";
}

/* ---------- screens ---------- */
// "home" is Storage (Clip Catcher's due dates and deletions); the app opens on
// Recordings.
const SCREENS = ["recordings", "clips", "finals", "uploads", "home", "region", "editor", "script", "download"];
function show(name) {
  for (const s of SCREENS) $(`screen-${s}`).hidden = s !== name;
  closeMenu();
  if (name !== "editor" && window.teardownEditor) teardownEditor();
  if (name !== "clips") clearTimeout(CA.timer);
  if (name !== "home" && typeof HM !== "undefined") clearTimeout(HM.timer);
  if (name !== "recordings" && typeof REC !== "undefined") { clearTimeout(REC.timer); recPreviewPause(); }
  if (name !== "script" && window.teardownScript) teardownScript();
  if (name !== "download" && typeof DL !== "undefined") clearTimeout(DL.timer);
  if (name !== "uploads" && typeof UP !== "undefined") clearTimeout(UP.timer);
  if (name !== "finals" && typeof FN !== "undefined") {
    clearTimeout(FN.timer);
    fnStopVideos($("screen-finals"));
    FN.playing = null;
    FN.html = {};
  }
  // The editor belongs to what opened it: a recording, or a clip being edited.
  const item = name === "editor" ? (onClip() ? "clips" : "recordings")
    : name === "region" ? "recordings" : name;
  document.querySelectorAll(".drawer-item").forEach((b) =>
    b.classList.toggle("active", b.dataset.go === item));
  $("crumb").textContent =
    name === "editor" ? (onClip() ? S.clip?.name || "" : S.recording?.name || "")
    : name === "region" ? S.recording?.name || "" : "";
}

document.querySelectorAll("[data-back]").forEach((b) =>
  b.addEventListener("click", () => { show(b.dataset.back); SCREEN_LOAD[b.dataset.back](); }));

/* ---------- the menu ---------- */
const SCREEN_LOAD = {
  recordings: () => loadRecordings(),
  clips: () => loadCutClips(),
  script: () => loadScripts(),
  home: () => loadHome(),
  download: () => loadDownloads(),
  finals: () => loadFinals(),
  uploads: () => loadUploads(),
};

function openMenu() {
  $("drawer").hidden = $("drawerScrim").hidden = false;
  $("menuBtn").setAttribute("aria-expanded", "true");
  $("drawerClose").focus();
}
function closeMenu() {
  if ($("drawer").hidden) return;
  $("drawer").hidden = $("drawerScrim").hidden = true;
  $("menuBtn").setAttribute("aria-expanded", "false");
}
$("menuBtn").addEventListener("click", openMenu);
$("drawerClose").addEventListener("click", () => { closeMenu(); $("menuBtn").focus(); });
$("drawerScrim").addEventListener("click", closeMenu);
// Capture phase, so Esc closes the menu before the editor's keys can see it.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || $("drawer").hidden) return;
  e.preventDefault();
  e.stopPropagation();
  closeMenu();
  $("menuBtn").focus();
}, true);
document.querySelectorAll(".drawer-item").forEach((b) =>
  b.addEventListener("click", () => { show(b.dataset.go); SCREEN_LOAD[b.dataset.go](); }));

// The shorts editor's page, at the bottom of the menu: open it or copy the link to send him.
const DESK_EDITOR_URL = "https://aaronaplaon23.github.io/AirKirby-Content-Core/acc/";
$("deskLink").href = DESK_EDITOR_URL;
$("deskLink").textContent = DESK_EDITOR_URL.replace(/^https:\/\//, "");
$("deskLinkCopy").addEventListener("click", async () => {
  const b = $("deskLinkCopy");
  try { await navigator.clipboard.writeText(DESK_EDITOR_URL); b.title = "Copied"; }
  catch { b.title = "Couldn't copy, open the link and copy it from there"; }
  b.classList.add("done");
  setTimeout(() => { b.classList.remove("done"); b.title = "Copy the link"; }, 1500);
});

// The little note beside a menu item ("1 working", "5 to edit").
function setNavMeta(id, text, cls) {
  const el = $(id);
  el.textContent = text || "";
  el.className = "drawer-meta" + (text && cls ? ` ${cls}` : "");
}

$("editorBack").addEventListener("click", () => {
  // A clip goes back to Clips; a recording to Recordings, still picked there.
  if (onClip()) { show("clips"); loadCutClips(); }
  else { show("recordings"); loadRecordings(); }
});

/* ---------- job polling ---------- */
async function pollJob(jobId, onProgress) {
  for (;;) {
    const job = await api(`/api/jobs/${jobId}`);
    onProgress(job.progress, job.message);
    if (job.status === "done") return job;
    if (job.status === "error") throw new Error(job.error || "job failed");
    await new Promise((r) => setTimeout(r, 400));
  }
}

/* ---------- open any file ----------
   Native OS dialog: a browser never exposes a picked or dropped file's real
   path, and ffmpeg needs one. For files Clip Catcher doesn't list (a
   LosslessCut export, something from another drive). */
async function pickFile() {
  const btn = $("recOpenFile");
  if (btn.disabled) return;
  btn.disabled = true;
  hmError("");
  try {
    const rec = await post("/api/browse", {});
    if (!rec.cancelled) openRecording(rec);
  } catch (e) {
    hmError("Couldn't open the file picker: " + e.message);
  } finally {
    btn.disabled = false;
  }
}
$("recOpenFile").addEventListener("click", pickFile);

/* ---------- clips: tagged into the archive, edited into verticals ----------
   Every clip in the Stage 1 folder, grouped by the recording it came from. A
   tag is a folder in the clip archive (Dropbox): + picks tags, and lighting
   one copies the clip into that folder; clicking a tag the clip shows deletes
   that copy, never the clip. Which tags a clip has is read off the folders by
   the server, so a copy made or deleted in Explorer shows here too. Copies are
   big (lossless cuts), so they run one at a time and the list polls while any
   are on their way. Edited works the same way: a clip is edited once a file
   with its name is in the Stage 2 folder (the server's /api/queue), or once
   its horizontal (AirKirbyLIVE) render exists (the queue's `live`). */
const CA = { timer: 0, data: null, queue: null, queued: new Set(), tab: null, open: null, renaming: false };
const CLIP_TABS = [["todo", "To edit"], ["done", "Edited"], ["all", "All"]];
const normPath = (p) => String(p || "").replace(/\//g, "\\").toLowerCase();

async function loadCutClips() {
  clearTimeout(CA.timer);
  try {
    const [arch, queue, eq, desk] = await Promise.all([
      api("/api/archive"), api("/api/queue"), api("/api/export-queue").catch(() => ({ items: [] })),
      api("/api/desk").catch(() => ({ clips: [] }))]);
    CA.desk = new Map((desk.clips || []).map((d) => [normPath(d.path), d]));
    CA.data = arch;
    CA.queue = queue;
    CA.queued = new Set((eq.items || []).map((i) => normPath(i.path)));
    $("cutError").hidden = true;
  } catch (e) {
    $("cutError").textContent = "Couldn't read the Stage 1 folder: " + e.message;
    $("cutError").hidden = false;
    return;
  }
  renderCutClips();
}

// While a copy is on its way, only the archive side changes.
async function pollArchive() {
  try { CA.data = await api("/api/archive"); } catch { return cutPoll(); }
  renderCutClips();
}

function cutPoll() {
  clearTimeout(CA.timer);
  if ($("screen-clips").hidden) return;
  // Copies tick every second; a delete waiting in the trash queue only gets
  // retried every TRASH_EVERY s server-side, so checking every 5 s is plenty.
  if (CA.data?.busy) CA.timer = setTimeout(pollArchive, 1000);
  else if (CA.data?.trash) CA.timer = setTimeout(pollArchive, 5000);
}

function clipState(c) {
  return c.done ? "done" : CA.queued.has(normPath(c.path)) ? "queued" : "todo";
}

function renderCutClips() {
  const d = CA.data;
  cutPoll();
  if (CA.renaming) return;          // a re-render mid-typing would throw the name away
  if (CA.tab === null) {
    try { CA.tab = localStorage.getItem("clips.tab") || "todo"; } catch { CA.tab = "todo"; }
  }
  // Stage 1 lists them; Stage 2 says which are edited, and opening one for
  // editing takes the queue's own record of it.
  const edited = new Map();
  for (const g of CA.queue?.groups || []) for (const c of g.clips) edited.set(normPath(c.path), c);
  const groups = d.groups.map((g) => ({
    vod: g.vod,
    clips: g.clips.map((c) => {
      const q = edited.get(normPath(c.path));
      // Edited = a vertical export in Stage 2 OR a horizontal (AirKirbyLIVE)
      // export that's still on disk.
      return { ...c, done: !!q?.done || q?.live === "exported", record: q || { name: c.name, path: c.path, size: c.size } };
    }),
  }));
  // Clips waiting to be deleted show on every tab but count on none.
  const all = groups.flatMap((g) => g.clips).filter((c) => !c.trash);
  const count = { todo: all.filter((c) => !c.done).length, done: all.filter((c) => c.done).length, all: all.length };
  setNavMeta("navClipsMeta", count.todo ? `${count.todo} to edit` : "");

  const tabs = $("clipTabs");
  tabs.replaceChildren();
  for (const [id, label] of CLIP_TABS) {
    const b = phoneBtn(`${label} · ${count[id]}`, CA.tab === id ? "active" : "", () => {
      CA.tab = id;
      try { localStorage.setItem("clips.tab", id); } catch {}
      renderCutClips();
    });
    b.className = CA.tab === id ? "active" : "";
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(CA.tab === id));
    tabs.append(b);
  }

  $("cutHint").textContent = !d.archive_dir
    ? "Pick the clip archive folder in Settings to start tagging."
    : !d.found
      ? `The clip archive folder isn't there: ${d.archive_dir}. + New tag makes it, or pick another in Settings.`
      : !d.tags.length
        ? `No tags yet. + New tag makes one: a folder in ${d.archive_dir}.`
        : "+ tags a clip, copying it into that tag's folder in the clip archive. Click a tag to take it back out.";

  const failed = [];
  const list = $("cutList");
  list.innerHTML = "";
  const keep = (c) => c.trash || CA.tab === "all" || (CA.tab === "done" ? c.done : !c.done);
  for (const g of groups) {
    const shown = g.clips.filter(keep);
    for (const c of g.clips) for (const [t, why] of Object.entries(c.failed || {})) failed.push(`${c.name} → ${t}: ${why}`);
    if (!shown.length) continue;
    const box = phoneEl("div", "queue-group");
    const head = phoneEl("div", "qg-head");
    const left = typeof recTitleFor === "function" ? recTitleFor(g.vod) : null;
    const name = phoneEl("div", "qg-name", left || g.vod);
    if (left) name.title = g.vod;
    const todo = g.clips.filter((c) => !c.done).length;
    head.append(name, phoneEl("div", "qg-count dim",
      `${g.clips.length} clip${g.clips.length === 1 ? "" : "s"}` + (todo && todo < g.clips.length ? ` · ${todo} to edit` : "")));
    box.append(head);
    for (const c of shown) box.append(clipLine(c, d));
    list.append(box);
  }
  if (!list.children.length) {
    list.innerHTML = `<div class="empty"></div>`;
    list.firstChild.textContent = !all.length
      ? `No clips yet. Cut some from a recording and they land in ${CA.queue?.stage1_dir || "the Stage 1 folder"}.`
      : CA.tab === "todo" ? "Everything's edited." : "Nothing edited yet.";
  }
  if (failed.length) {
    $("cutError").textContent = "Couldn't copy into the archive:\n" + failed.join("\n");
    $("cutError").hidden = false;
  }
}

/* Double-click a clip's name, on the Clips page or the editor's title, to
   rename it: Enter or clicking away saves, Esc doesn't. It's the name the clip
   shows and exports as by default; the Stage 1 file keeps its own (the server
   says why, /api/clip/rename). An empty name goes back to the file's. */
function clipRenameOn(node, getClip, onDone, onStart) {
  node.title = `${node.title ? node.title + "\n" : ""}Double-click to rename`;
  node.addEventListener("dblclick", (ev) => {
    const c = getClip();
    if (!c || node.hidden) return;
    onStart?.();
    ev.preventDefault();
    getSelection()?.removeAllRanges();          // the double-click selected a word
    const input = document.createElement("input");
    input.type = "text";
    input.className = "cc-title-input clip-rename";
    input.maxLength = 80;
    input.value = c.name;
    input.setAttribute("aria-label", "Clip name");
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
      const old = c.name;
      if (save && name !== old) {
        try {
          const res = await post("/api/clip/rename", { path: c.path, name });
          c.name = node.textContent = res.name;
        } catch (e) {
          alert("Couldn't rename it: " + e.message);
        }
      }
      onDone(old, c.name);
    };
    // The editor's hotkeys (space, I, O...) must not see what's typed here.
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));
  });
}

/* A clip whose Delete hit "open in another app": it's in the server's trash
   queue and goes to the Recycle Bin by itself once that app lets go. */
function trashLine(c, d) {
  const row = phoneEl("div", "clip-line trashing");
  const name = phoneEl("div", "clip-name", c.name);
  name.title = c.file || c.path;
  const tags = phoneEl("div", "clip-tags");
  for (const t of c.tags) tags.append(phoneEl("span", "mk-chip cut-chip", t));
  const t = c.trash;
  const pill = phoneEl("span", "state-pill trash", "Deleting");
  pill.title = `Another app has this file open (Windows code ${t.code}), so it's waiting to be deleted. ` +
    `It's retried every ${d.trash_every || 20} s and goes to the Recycle Bin as soon as it's free ` +
    `(${t.tries} tries so far). Close it in Premiere, a player, or wherever it's open to speed it up.`;
  const keep = phoneBtn("Keep", "", async () => {
    keep.disabled = true;
    try { CA.data = await post("/api/archive/keep", { path: c.path }); renderCutClips(); }
    catch (e) { keep.disabled = false; $("cutError").textContent = "Couldn't keep it: " + e.message; $("cutError").hidden = false; }
  });
  keep.className = "btn ghost small";
  keep.title = "Don't delete it after all";
  const acts = phoneEl("div", "clip-acts");
  acts.append(keep);
  row.append(name, phoneEl("div", "clip-meta dim", fmtSize(c.size)), tags, pill, acts);
  return row;
}

function clipLine(c, d) {
  if (c.trash) return trashLine(c, d);
  const row = phoneEl("div", "clip-line");
  const name = phoneEl("div", "clip-name", c.name);
  name.title = c.file || c.path;
  clipRenameOn(name, () => c, () => {
    CA.renaming = false;
    loadCutClips();             // the queue's record (what Edit opens) has the new name too
  }, () => { CA.renaming = true; });
  row.append(name, phoneEl("div", "clip-meta dim", fmtSize(c.size)));

  // Only the tags this clip has (or is getting) show; + picks the rest.
  const tags = phoneEl("div", "clip-tags");
  for (const t of d.tags) {
    const copying = t in c.copying, on = c.tags.includes(t), bad = c.failed[t];
    if (!on && !copying && !bad) continue;
    const chip = phoneBtn("", "mk-chip cut-chip" + (copying ? " busy" : "") + (bad ? " bad" : ""),
      () => cutTag(c, t, !(on || copying), copying));
    chip.className = "mk-chip cut-chip" + (copying ? " busy" : "") + (bad ? " bad" : "");
    chip.setAttribute("aria-pressed", String(on || copying));
    if (copying) {
      const p = c.copying[t];
      chip.textContent = p === null ? `${t} · waiting` : `${t} · ${Math.round(p * 100)}%`;
      chip.style.setProperty("--p", `${Math.round((p || 0) * 100)}%`);
      chip.title = "Copying into the archive. Click to stop.";
    } else {
      chip.textContent = t;
      chip.title = bad ? `Couldn't copy: ${bad} Click to try again.` : `In the archive's ${t} folder. Click to take it out.`;
    }
    tags.append(chip);
  }
  const isOpen = CA.open === c.path;
  const add = phoneBtn("+", "tag-add", (ev) => {
    ev.stopPropagation();
    CA.open = isOpen ? null : c.path;
    renderCutClips();
  });
  add.className = "tag-add";
  add.setAttribute("aria-label", `Tag ${c.name}`);
  add.setAttribute("aria-haspopup", "menu");
  add.setAttribute("aria-expanded", String(isOpen));
  tags.append(add);
  if (isOpen) tags.append(tagPopover(c, d));
  row.append(tags);

  const st = clipState(c);
  row.append(phoneEl("span", `state-pill ${st}`, st === "done" ? "Edited" : st === "queued" ? "Queued" : "To edit"));
  const open = phoneBtn(st === "todo" ? "Edit" : "Open", "", () => openClip(c.record));
  open.className = st === "todo" ? "btn primary small" : "btn ghost small";
  open.title = "Vertical edit (Stage 2)";
  // Horizontal: the AirKirbyLIVE edit. Its state comes from its own saved edit
  // and whether the render is still in the AirKirbyLIVE folder.
  const live = c.record?.live;
  const horiz = phoneBtn("Horizontal", "", () => openClip(c.record, "horizontal"));
  horiz.className = "btn ghost small horiz-btn" + (live ? ` ${live}` : "");
  horiz.title = live === "exported" ? "AirKirbyLIVE edit, exported. Open it to change or export again."
    : live === "editing" ? "AirKirbyLIVE edit in progress"
    : "Edit for AirKirbyLIVE: 1920x1080 with the intro, cuts and music";
  const del = document.createElement("button");
  del.className = "clip-del";
  del.title = "Delete clip (goes to the Recycle Bin)";
  del.setAttribute("aria-label", `Delete ${c.name}`);
  del.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" ` +
    `stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h11M6.5 4V2.5h3V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5"/></svg>`;
  del.addEventListener("click", () => deleteCutClip(c, del));
  // Show in folder: Explorer opens on the clip's folder with the file picked.
  const reveal = document.createElement("button");
  reveal.className = "clip-del clip-reveal";
  reveal.title = "Show in folder (opens File Explorer)";
  reveal.setAttribute("aria-label", `Show ${c.name} in File Explorer`);
  reveal.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" ` +
    `stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 4.5V12a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1H8L6.5 3h-4a1 1 0 0 0-1 1.5z"/></svg>`;
  reveal.addEventListener("click", async () => {
    try { await post("/api/phone/reveal", { path: c.path }); $("cutError").hidden = true; }
    catch (e) { $("cutError").textContent = "Couldn't open the folder: " + e.message; $("cutError").hidden = false; }
  });
  // Send to editor: the clip shows up in the shorts editor's Editor (desk page,
  // desk_edit.py), where he edits it in this same editor and the PC renders it.
  const sent = CA.desk?.get(normPath(c.path));
  const send = document.createElement("button");
  send.className = "clip-del clip-send" + (sent ? " on" : "");
  send.title = !sent ? "Send to your shorts editor (his Editor on the desk page)"
    : sent.status === "failed" ? `Sent to your editor, but it couldn't be got ready: ${sent.error || "unknown"}. Click to take it back.`
    : sent.status === "ready" ? "In your editor's list. Click to take it back."
    : `Sent to your editor, getting it ready${sent.progress ? ` (${Math.round(sent.progress * 100)}%)` : ""}. Click to take it back.`;
  send.setAttribute("aria-label", sent ? `Take ${c.name} back from your editor` : `Send ${c.name} to your editor`);
  send.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" ` +
    `stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 1.5 7 9M14.5 1.5 10 14.5 7 9 1.5 6z"/></svg>`;
  send.addEventListener("click", async () => {
    if (sent && !confirm(`Take "${c.name}" back from your editor's list?`)) return;
    send.disabled = true;
    try {
      await post(sent ? "/api/desk/unpush" : "/api/desk/push", { path: c.path });
      if (sent) CA.desk.delete(normPath(c.path));
      else CA.desk?.set(normPath(c.path), { path: c.path, status: "queued", progress: 0 });
      $("cutError").hidden = true;
      renderCutClips();
      setTimeout(loadCutClips, 5000);              // the worker picks it up within a few seconds
    } catch (e) {
      send.disabled = false;
      $("cutError").textContent = "Couldn't send it to your editor: " + e.message;
      $("cutError").hidden = false;
    }
  });
  const acts = phoneEl("div", "clip-acts");
  acts.append(horiz, open, send, reveal, del);
  row.append(acts);
  return row;
}

async function deleteCutClip(c, btn) {
  const kept = c.tags.length
    ? `\n\nIts copies in the archive (${c.tags.join(", ")}) stay. Take the tags off to remove those too.` : "";
  if (!confirm(`Delete "${c.name}"?\n\nThe file goes to the Recycle Bin, so you can get it back from there.${kept}`)) return;
  btn.disabled = true;
  try {
    CA.data = await post("/api/archive/delete", { path: c.path });
    // "queued": another app has it open; the row turns to Deleting and it goes
    // by itself once that app lets go. Nothing to show as an error.
    $("cutError").hidden = true;
    loadCutClips();             // the Edited state and export queue changed too
  } catch (e) {
    btn.disabled = false;
    $("cutError").textContent = e.message;
    $("cutError").hidden = false;
  }
}

function tagPopover(c, d) {
  const pop = phoneEl("div", "tag-pop");
  pop.setAttribute("role", "menu");
  pop.setAttribute("aria-label", `Tags for ${c.name}`);
  pop.addEventListener("click", (ev) => ev.stopPropagation());
  pop.append(phoneEl("div", "tag-pop-title", "TAG THIS CLIP"));
  if (!d.tags.length) pop.append(phoneEl("div", "tag-pop-title dim", "No tags yet."));
  for (const t of d.tags) {
    const copying = t in c.copying, on = c.tags.includes(t);
    const o = phoneBtn("", "tag-opt", () => cutTag(c, t, !(on || copying), copying));
    o.className = "tag-opt";
    o.setAttribute("role", "menuitemcheckbox");
    o.setAttribute("aria-checked", String(on || copying));
    o.append(phoneEl("span", "tag-box"), phoneEl("span", "", t));
    if (copying) o.append(phoneEl("span", "dim", c.copying[t] === null ? "waiting" : `${Math.round(c.copying[t] * 100)}%`));
    pop.append(o);
  }
  pop.append(phoneEl("div", "tag-pop-sep"));
  const nw = phoneBtn("+ New tag…", "tag-opt tag-new", () => newTag(c));
  nw.className = "tag-opt tag-new";
  nw.setAttribute("role", "menuitem");
  pop.append(nw);
  return pop;
}

// A click anywhere else, or Esc, closes the tag picker.
document.addEventListener("click", () => {
  if (CA.open && !$("screen-clips").hidden) { CA.open = null; renderCutClips(); }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && CA.open && !$("screen-clips").hidden) { CA.open = null; renderCutClips(); }
});

async function cutTag(c, tag, on, copying) {
  // Only a finished copy gets asked about: stopping one on its way loses nothing.
  if (!on && !copying &&
      !confirm(`Take "${c.name}" out of ${tag}?\n\nThat deletes its copy in the archive's ${tag} folder. ` +
               `The clip in Stage 1 stays.`)) return;
  try {
    CA.data = await post("/api/archive/tag", { path: c.path, tag, on });
    $("cutError").hidden = true;
    renderCutClips();
  } catch (e) {
    $("cutError").textContent = e.message;
    $("cutError").hidden = false;
  }
}

// Made from a clip's + menu, the new tag goes straight onto that clip.
async function newTag(clip) {
  CA.open = null;
  const name = (window.prompt("New tag (it's a folder in the clip archive)", "") || "").trim();
  if (!name) { renderCutClips(); return; }
  try {
    CA.data = await post("/api/archive/new-tag", { name });
    $("cutError").hidden = true;
    if (clip) {
      const tag = CA.data.tags.find((t) => t.toLowerCase() === name.toLowerCase()) || name;
      CA.data = await post("/api/archive/tag", { path: clip.path, tag, on: true });
    }
    renderCutClips();
  } catch (e) {
    $("cutError").textContent = e.message;
    $("cutError").hidden = false;
    renderCutClips();
  }
}

$("cutRefresh").addEventListener("click", loadCutClips);
$("cutNewTag").addEventListener("click", () => newTag(null));
$("cutOpen").addEventListener("click", async () => {
  try { await post("/api/archive/open", {}); } catch (e) {
    $("cutError").textContent = e.message;
    $("cutError").hidden = false;
  }
});

/* ---------- a recording's workspace ----------

   Picking a recording goes straight into the full VOD, cutting and marking on
   one screen. It opens through the Markers session (/api/marks/open), which is
   kept per recording while the file is unchanged, so waveforms drawn once and
   segments made last time are still there. Opening a file adds nothing to
   Marker Sync; its first marker does. `at` (a Twitch clip's start, from the
   Recordings page) opens it on the Twitch clips tab with the playhead there. */
async function openRecording(rec, { at = null, len = 30 } = {}) {
  S.recording = rec;
  show("region");
  $("regionFile").textContent = rec.name;
  $("regionMeta").textContent = "Opening…";
  $("regionError").hidden = true;
  try {
    const res = await post("/api/marks/open", { path: rec.path });
    startMarks(res);          // marks.js
    E.marks = true;
    if (at != null) TC.pane = "clips";      // clips.js shows it on init
    await enterEditor("cut", res.session_id);
    if (at != null) {
      vid.currentTime = at;
      ensureVisible(at, at + (len || 30));
    }
  } catch (e) {
    E.marks = false;
    $("regionMeta").textContent = "";
    $("regionError").textContent = "Could not open this file: " + e.message;
    $("regionError").hidden = false;
  }
}

/* ---------- stage 2: open a clip for editing ----------
   Both of a clip's buttons open the timeline editor (sequence.js): Edit for
   the vertical (TikTok) cut, Horizontal for AirKirbyLIVE. A clip keeps one
   edit of each, with its own cuts, music and looks. */
async function openClip(clip, format = "vertical") {
  S.clip = clip;
  S.format = format === "horizontal" ? "horizontal" : "vertical";
  const list = $("cutList");
  const prev = [...list.childNodes];
  clearTimeout(CA.timer);
  list.innerHTML = `<div class="empty"></div>`;
  list.firstChild.textContent = `Preparing ${clip.name}…`;
  try {
    const res = await post("/api/clip/open", { path: clip.path });
    await pollJob(res.job_id, () => {});
    await enterEditor("live", res.session_id);
  } catch (e) {
    list.replaceChildren(...prev);
    alert("Couldn't open that clip: " + e.message);
  }
}

/* ---------- shared: enter the editor ---------- */
async function loadSession(mode, sessionId) {
  S.mode = mode;
  S.sessionId = sessionId;
  S.meta = await api(`/api/session/${sessionId}/meta`);
  S.peaks = await api(`/api/session/${sessionId}/peaks`);
}

async function enterEditor(mode, sessionId) {
  await loadSession(mode, sessionId);
  show("editor");
  await initEditor();     // editor.js
}

/* ---------- send to phone ---------- */
/* A recording sent here shows up in the Marker Sync phone app. Nothing is
   copied: the phone plays the Twitch VOD, and the PC sends a mic waveform plus
   a sync map found by matching the clip's audio against the VOD's. Sent from a
   recording (Recordings, or its workspace); its markers card shows how it
   stands. */
const PM = { vods: [], info: null, path: null, running: false };

function phoneEl(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function phoneBtn(label, cls, onClick) {
  const b = phoneEl("button", `btn ghost small ${cls || ""}`.trim(), label);
  b.addEventListener("click", onClick);
  return b;
}
function fmtWhen(ts) {
  const d = new Date(ts * 1000);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " +
    d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
async function phoneRemove(c) {
  const msg = c.markers
    ? `Take "${c.name}" off your phone?\n\nIts ${c.markers} marker(s) stay on the PC and in the CSV next to the clip.`
    : `Take "${c.name}" off your phone?`;
  if (!confirm(msg)) return;
  try {
    await post("/api/phone/remove", { clip_id: c.clip_id });
    phoneDone();
  } catch (e) {
    hmError(e.message);
  }
}

// After a send or a removal: whatever shows the phone state reads it again.
function phoneDone() {
  if (!$("screen-recordings").hidden) loadRecordings();
}

function fillVods(vods, selected) {
  PM.vods = vods || [];
  const sel = $("pmVod");
  sel.innerHTML = "";
  if (!selected) sel.appendChild(new Option("Pick the stream this came from…", ""));
  for (const v of PM.vods) {
    sel.appendChild(new Option(`${fmtWhen(v.timestamp)} · ${fmtTime(v.duration)} · ${v.title}`, v.id));
  }
  if (selected && !PM.vods.some((v) => v.id === selected)) sel.appendChild(new Option(`VOD ${selected}`, selected));
  sel.value = selected || "";
  sel.disabled = false;
}

function pmBusy(on) {
  PM.running = on;
  for (const id of ["pmVod", "pmStart", "pmSend", "pmVodRefresh"]) $(id).disabled = on;
  $("pmCancel").textContent = on ? "Close" : "Cancel";
}

async function openPhoneModal(path, preset) {
  PM.path = path;
  PM.info = null;
  $("pmTitle").textContent = preset && preset.again ? "Line up again" : "Add to phone";
  $("pmName").textContent = path.split(/[\\/]/).pop();
  $("pmPath").textContent = path;
  $("pmVod").innerHTML = "";
  $("pmVod").appendChild(new Option("Looking up your Twitch VODs…", ""));
  $("pmVod").disabled = true;
  $("pmStart").value = "";
  $("pmReason").textContent = "";
  $("pmError").hidden = true;
  $("pmProg").hidden = true;
  $("pmFill").style.width = "0%";
  pmBusy(false);
  $("pmSend").disabled = true;
  $("phoneModal").hidden = false;
  try {
    const info = await api(`/api/phone/inspect?path=${encodeURIComponent(path)}`);
    if (PM.path !== path) return;
    PM.info = info;
    $("pmName").textContent = `${info.name} · ${fmtTime(info.duration)}`;
    fillVods(info.vods, (preset && preset.vod_id) || info.vod_id);
    const start = preset && preset.start != null ? preset.start : info.start;
    $("pmStart").value = start != null ? fmtTime(start, true) : "";
    $("pmReason").textContent = preset && preset.vod_id
      ? "Sends it again with this VOD and start time. The audio check redoes the sync, and markers stay put."
      : info.reason || "";
    $("pmSend").disabled = false;
  } catch (e) {
    $("pmError").textContent = e.message;
    $("pmError").hidden = false;
  }
}

$("pmVod").addEventListener("change", () => {
  // Re-derive the start for whichever VOD is picked now.
  const i = PM.info;
  const v = PM.vods.find((x) => x.id === $("pmVod").value);
  if (i && v && i.recording_start != null && i.trim_start != null) {
    $("pmStart").value = fmtTime(Math.max(0, i.recording_start - v.timestamp + i.trim_start), true);
    $("pmReason").textContent = "Start worked out from the file name for this VOD. The audio check fixes the exact spot.";
  }
});

$("pmVodRefresh").addEventListener("click", async () => {
  const keep = $("pmVod").value;
  $("pmVodRefresh").disabled = true;
  try {
    fillVods((await post("/api/phone/vods", { refresh: true })).vods, keep);
  } catch (e) {
    $("pmError").textContent = e.message;
    $("pmError").hidden = false;
  } finally {
    $("pmVodRefresh").disabled = PM.running;
  }
});

$("pmSend").addEventListener("click", async () => {
  const err = $("pmError");
  err.hidden = true;
  const vod = $("pmVod").value;
  if (!vod) {
    err.textContent = "Pick the Twitch VOD this clip came from.";
    err.hidden = false;
    return;
  }
  const raw = $("pmStart").value.trim();
  let start = null;
  if (raw) {
    start = parseTime(raw);
    if (start == null || start < 0) {
      err.textContent = "Start should look like 1:11:52 (hours:minutes:seconds) or plain seconds.";
      err.hidden = false;
      return;
    }
  } else if (!PM.info || PM.info.start == null) {
    err.textContent = "Enter where this clip starts in the VOD (roughly is fine, the audio check finds the exact spot).";
    err.hidden = false;
    return;
  }
  pmBusy(true);
  $("pmProg").hidden = false;
  $("pmStatus").textContent = "Starting…";
  try {
    const res = await post("/api/phone/publish", { path: PM.path, vod, start });
    await pollJob(res.job_id, (p, msg) => {
      $("pmFill").style.width = `${Math.round(p * 100)}%`;
      if (msg) $("pmStatus").textContent = msg;
    });
    $("phoneModal").hidden = true;
    phoneDone();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  } finally {
    pmBusy(false);
  }
});

$("pmStart").addEventListener("input", () => { $("pmError").hidden = true; });

$("pmCancel").addEventListener("click", () => {
  // A running send keeps going on the PC; the recording's card shows the progress.
  $("phoneModal").hidden = true;
  if (PM.running) phoneDone();
});

/* ---------- settings ---------- */
const FOLDER_KEYS = ["recordings_dir", "stage1_dir", "stage2_dir", "archive_dir", "music_dir", "sfx_dir", "live_dir", "downloads_dir"];
// Clip Catcher's numbers, saved into config.json's "catcher" block.
const CC_SETTINGS = [["setCompDays", "compressed_days"],
  ["setWarnDays", "warn_days"], ["setFreeGb", "p_free_warn_gb"]];
let draftSettings = {};

function openSettings() {
  draftSettings = Object.fromEntries(FOLDER_KEYS.map((k) => [k, S.config[k]]));
  draftSettings.timeline_scroll = S.config.timeline_scroll ?? 8;
  const cc = S.config.catcher || {};
  for (const [id, key] of CC_SETTINGS) $(id).value = cc[key] ?? "";
  $("setYtDesc").value = cc.youtube_description || "";
  $("twForm").hidden = true;
  loadTwitchStatus();
  for (const p of ACCTS) $(`acct-${p}-form`).hidden = true;
  loadAccounts();
  loadMetricool();
  renderSettings();
  $("settingsError").hidden = true;
  $("settingsOk").hidden = true;
  $("settingsModal").hidden = false;
}
function renderSettings() {
  for (const k of FOLDER_KEYS) $(`val-${k}`).textContent = draftSettings[k] || "Not set";
  $("setScroll").value = String(draftSettings.timeline_scroll);
  $("setScrollVal").textContent = `${draftSettings.timeline_scroll}% a notch`;
}
$("setScroll").addEventListener("input", (e) => {
  draftSettings.timeline_scroll = Number(e.target.value);
  renderSettings();
});
$("settingsBtn").addEventListener("click", openSettings);
$("settingsKeys").addEventListener("click", () => {
  $("settingsModal").hidden = true;
  openKeysModal();
});
$("settingsClose").addEventListener("click", () => { $("settingsModal").hidden = true; });
$("settingsModal").addEventListener("click", (e) => {
  if (e.target === $("settingsModal")) $("settingsModal").hidden = true;
});

document.querySelectorAll("[data-pick]").forEach((b) =>
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      const res = await post("/api/settings/pick-folder", { key: b.dataset.pick });
      if (!res.cancelled) { draftSettings[b.dataset.pick] = res.path; renderSettings(); }
    } catch (e) {
      $("settingsError").textContent = e.message;
      $("settingsError").hidden = false;
    } finally {
      b.disabled = false;
    }
  }));

$("settingsSave").addEventListener("click", async () => {
  const btn = $("settingsSave");
  btn.disabled = true;
  $("settingsError").hidden = true;
  try {
    draftSettings.catcher = Object.fromEntries(CC_SETTINGS.map(([id, key]) => [key, $(id).value]));
    draftSettings.catcher.youtube_description = $("setYtDesc").value;
    const saved = await post("/api/settings", draftSettings);
    Object.assign(S.config, saved);
    $("settingsModal").hidden = true;
    updateConfigNote();
    if (!$("screen-recordings").hidden) loadRecordings();
    if (!$("screen-home").hidden) loadHome();
    if (!$("screen-clips").hidden) loadCutClips();
    if (!$("screen-download").hidden) loadDownloads();
  } catch (e) {
    $("settingsError").textContent = e.message;
    $("settingsError").hidden = false;
  } finally {
    btn.disabled = false;
  }
});

/* Twitch connection (for the Cut editor's clips tab). The secret goes
   straight to the server, which keeps it in catcher/twitch_app.json. */
async function loadTwitchStatus() {
  try {
    const st = await api("/api/catcher/twitch");
    $("twStatus").textContent = st.connected ? `Connected to ${st.login}` : "Not connected";
    $("twConnectBtn").textContent = st.connected ? "Change" : "Connect";
  } catch (e) {
    $("twStatus").textContent = "Couldn't check: " + e.message;
  }
}
$("twConnectBtn").addEventListener("click", () => {
  $("twForm").hidden = !$("twForm").hidden;
  if (!$("twForm").hidden) $("twClientId").focus();
});
$("twSave").addEventListener("click", async () => {
  const btn = $("twSave");
  btn.disabled = true;
  btn.textContent = "Checking with Twitch…";
  $("settingsError").hidden = true;
  try {
    await post("/api/catcher/twitch", { client_id: $("twClientId").value, client_secret: $("twSecret").value });
    $("twSecret").value = "";
    $("twForm").hidden = true;
    await loadTwitchStatus();
  } catch (e) {
    $("settingsError").textContent = e.message;
    $("settingsError").hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Connect Twitch";
  }
});

/* YouTube + Dropbox sign-ins (accounts.py). Sign in opens the provider in a
   new tab; the provider sends that tab back to this app, which lands on
   ?signed_in=<provider> (or ?signin_error=) and opens Settings to show it. */
const ACCTS = ["youtube", "dropbox"];
const ACCT_NAMES = { youtube: "YouTube", dropbox: "Dropbox", metricool: "Metricool" };

async function loadAccounts() {
  let all = {};
  try { all = await api("/api/catcher/accounts"); } catch (e) {
    for (const p of ACCTS) $(`acct-${p}-status`).textContent = "Couldn't check: " + e.message;
    return;
  }
  const key = all.defaults?.dropbox_app_key;
  if (key && !$("acct-dropbox-id").value) $("acct-dropbox-id").value = key;
  for (const p of ACCTS) {
    const s = all[p] || {};
    $(`acct-${p}-status`).textContent = s.connected
      ? `Connected: ${s.name || ""}${s.detail ? ` (${s.detail})` : ""}` : "Not connected";
    document.querySelector(`[data-acct-toggle="${p}"]`).textContent = s.connected ? "Change" : "Connect";
    document.querySelector(`[data-acct-disconnect="${p}"]`).hidden = !s.connected;
    $(`acct-${p}-warn`).textContent = s.warning || "";
    $(`acct-${p}-warn`).hidden = !s.warning;
  }
}

document.querySelectorAll("[data-acct-toggle]").forEach((b) => b.addEventListener("click", () => {
  const form = $(`acct-${b.dataset.acctToggle}-form`);
  form.hidden = !form.hidden;
  if (!form.hidden) $(`acct-${b.dataset.acctToggle}-id`).focus();
}));

document.querySelectorAll("[data-acct-signin]").forEach((b) => b.addEventListener("click", async () => {
  const p = b.dataset.acctSignin;
  $("settingsError").hidden = true;
  // Opened now, inside the click, so the browser doesn't block it as a popup.
  const tab = window.open("about:blank", "_blank");
  try {
    const secret = $(`acct-${p}-secret`);
    const res = await post(`/api/catcher/accounts/${p}/begin`,
      { client_id: $(`acct-${p}-id`).value, client_secret: secret ? secret.value : "" });
    if (tab) tab.location = res.url; else window.location = res.url;
    if (secret) secret.value = "";
    if (res.paste) {
      // Dropbox shows a code instead of coming back: paste it here.
      const code = $(`acct-${p}-code`);
      code.dataset.state = res.state;
      code.value = "";
      $(`acct-${p}-paste`).hidden = false;
      document.querySelector(`[data-acct-code="${p}"]`).hidden = false;
      $("settingsOk").textContent = `In the new tab, click Allow, then copy the code ${ACCT_NAMES[p]} shows and paste it below.`;
      code.focus();
    } else {
      $("settingsOk").textContent = `Finish signing in to ${ACCT_NAMES[p]} in the new tab. It comes back here when it's done.`;
    }
    $("settingsOk").hidden = false;
  } catch (e) {
    if (tab) tab.close();
    $("settingsError").textContent = e.message;
    $("settingsError").hidden = false;
  }
}));

document.querySelectorAll("[data-acct-code]").forEach((b) => b.addEventListener("click", async () => {
  const p = b.dataset.acctCode;
  const code = $(`acct-${p}-code`);
  $("settingsError").hidden = true;
  b.disabled = true;
  try {
    await post(`/api/catcher/accounts/${p}/code`, { state: code.dataset.state || "", code: code.value });
    $(`acct-${p}-paste`).hidden = true;
    b.hidden = true;
    $(`acct-${p}-form`).hidden = true;
    $("settingsOk").textContent = `${ACCT_NAMES[p]} is connected.`;
    $("settingsOk").hidden = false;
    loadAccounts();
  } catch (e) {
    $("settingsError").textContent = e.message;
    $("settingsError").hidden = false;
  } finally {
    b.disabled = false;
  }
}));

document.querySelectorAll("[data-acct-disconnect]").forEach((b) => b.addEventListener("click", async () => {
  const p = b.dataset.acctDisconnect;
  if (!confirm(`Disconnect ${ACCT_NAMES[p]}? Clip Catcher stops ${p === "youtube" ? "uploading" : "backing up audio"} until you sign in again.`)) return;
  try { await post(`/api/catcher/accounts/${p}/disconnect`, {}); } catch (e) {}
  loadAccounts();
}));

/* Metricool (metricool.py): its own sign-in, no keys to paste. The new tab
   goes to Metricool's approval page and comes back to /?signed_in=metricool. */
async function loadMetricool() {
  let s = {};
  try { s = await api("/api/metricool"); } catch (e) {
    $("acct-metricool-status").textContent = "Couldn't check: " + e.message;
    return;
  }
  $("acct-metricool-status").textContent = s.connected
    ? `Connected: ${s.name || "Metricool"}${s.detail ? ` (${s.detail})` : ""}` : "Not connected";
  $("mcSignin").textContent = s.connected ? "Sign in again" : "Sign in";
  $("mcSignin").className = s.connected ? "btn ghost small" : "btn primary small";
  $("mcDisconnect").hidden = !s.connected && !s.warning;
  $("acct-metricool-warn").textContent = s.warning || "";
  $("acct-metricool-warn").hidden = !s.warning;
}

$("mcSignin").addEventListener("click", async () => {
  $("settingsError").hidden = true;
  const tab = window.open("about:blank", "_blank");      // inside the click, so it isn't blocked
  try {
    const res = await post("/api/metricool/begin", {});
    if (tab) tab.location = res.url; else window.location = res.url;
    $("settingsOk").textContent = "Approve AirKirby Content Core in the new tab. It comes back here when it's done.";
    $("settingsOk").hidden = false;
  } catch (e) {
    if (tab) tab.close();
    $("settingsError").textContent = e.message;
    $("settingsError").hidden = false;
  }
});

$("mcDisconnect").addEventListener("click", async () => {
  if (!confirm("Disconnect Metricool? Captioned finals stop posting until you sign in again.")) return;
  try { await post("/api/metricool/disconnect", {}); } catch (e) {}
  loadMetricool();
});

// Back from a sign-in: say how it went, then tidy the address bar.
function signinReturn() {
  const q = new URLSearchParams(location.search);
  const done = q.get("signed_in"), err = q.get("signin_error");
  if (!done && !err) return;
  history.replaceState(null, "", "/");
  openSettings();
  if (done) {
    $("settingsOk").textContent = `${ACCT_NAMES[done] || done} is connected.`;
    $("settingsOk").hidden = false;
  } else {
    $("settingsError").textContent = "Sign-in didn't work: " + err;
    $("settingsError").hidden = false;
  }
}

function updateConfigNote() {
  $("configNote").textContent =
    `Recordings: ${S.config.recordings_dir} · Stage 1: ${S.config.stage1_dir} · ` +
    `Stage 2: ${S.config.stage2_dir} · Encoder: ${S.config.nvenc ? "NVENC (GPU)" : "x264 (CPU)"}`;
}

/* ---------- boot ---------- */
(async function boot() {
  S.config = await api("/api/config");
  updateConfigNote();
  show("recordings");
  loadRecordings();
  signinReturn();
})();
