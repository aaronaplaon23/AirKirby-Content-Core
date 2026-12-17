"use strict";

/* The desk Editor's own screen, loaded after ACC's scripts (acc-host.js
   explains the whole setup). ACC's menu keeps only what works here: Streams
   (back to the marking page), Editor (this list) and Uploads (ACC's own
   Uploads page: his finished shorts, posted by Aaron's PC; acc-host.js
   answers its calls). The list has the clips
   Aaron sent (Clips > Send to editor on his PC), the editor's own files
   (dropped here: they upload to Dropbox and Aaron's PC gets them ready), and
   the exports with a download button. Opening a clip is ACC's own openClip,
   so it lands in ACC's timeline editor. */

(() => {
  const H = window.DESK_HOST;
  if (!H) return;
  const { dbx, request, REMOTE, newId } = H;
  const MAX_FILE = 8 * 1024 ** 3;
  const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|webm|avi)$/i;
  const UP = [];                // uploads from this page: {id, name, size, progress, status, error, ctrl}
  let timer = 0;

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (label, cls, fn) => { const b = el("button", `btn ${cls || "ghost small"}`, label); b.type = "button"; b.addEventListener("click", fn); return b; };
  const fmtMB = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round((b || 0) / 1e6))} MB`);
  const pct = (p) => `${Math.round((p || 0) * 100)}%`;
  const ago = (iso) => {
    const s = (Date.now() - Date.parse(iso)) / 1000;
    if (!isFinite(s)) return "never";
    if (s < 90) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
  };

  /* ---------- ACC's shell, cut down to what works here ---------- */

  document.documentElement.classList.add("desk");
  const origShow = window.show;
  window.show = (name) => origShow(name === "editor" || name === "uploads" ? name : "clips");
  window.loadRecordings = () => {};
  window.loadCutClips = () => { renderList(); poll(); };
  window.renderCutClips = renderList;

  // Track names: Aaron's OBS names on a clip he sent, the file's own on an upload.
  const origOpen = window.openClip;
  window.openClip = (clip, fmt) => {
    const id = String(clip?.path || "").replace(/^desk:/, "");
    const c = clip?.desk || (H.DESK.state?.clips || []).find((x) => x.id === id);
    const aaron = H.DESK.state?.config?.tracks || [];
    if (c && S.config) {
      const streams = c.source_info?.audio_streams || [];
      S.config.tracks = c.kind === "pushed" && streams.length === aaron.length ? aaron
        : streams.map((a, i) => ({ label: a.title || (streams.length > 1 ? `Audio ${i + 1}` : "Audio"), obs_track: null }));
    }
    return origOpen(clip, fmt);
  };

  // The menu: Streams (the marking page) and Editor (this list).
  const items = document.querySelector("#drawer .drawer-items");
  for (const b of document.querySelectorAll("#drawer .drawer-item")) {
    if (b.dataset.go !== "clips" && b.dataset.go !== "uploads") b.hidden = true;
  }
  document.querySelectorAll("#drawer .drawer-sep").forEach((s) => { s.hidden = true; });
  document.getElementById("drawerFoot")?.remove();  // Aaron's link to this page, not needed here
  const clipsItem = document.querySelector('#drawer .drawer-item[data-go="clips"]');
  if (clipsItem) clipsItem.querySelector(".drawer-label").textContent = "Editor";
  const streams = document.createElement("a");
  streams.className = "drawer-item";
  streams.href = "../desk.html";
  streams.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 22V4a1 1 0 0 1 1-1h12l-3 5 3 5H5"></path></svg>` +
    `<span class="drawer-label">Streams</span><span class="drawer-meta">marking</span>`;
  items?.prepend(streams);

  // The Clips screen becomes the Editor list.
  const scr = document.getElementById("screen-clips");
  scr.querySelector("h1").textContent = "Editor";
  scr.querySelector(".phone-head-actions").replaceChildren(btn("Refresh", "ghost small", () => { renderList(); poll(true); }));
  scr.querySelector(".clips-bar").hidden = true;
  const list = document.getElementById("cutList");

  /* ---------- the list ---------- */

  function renderList() {
    if (!H.auth.signedIn()) {
      list.replaceChildren(el("div", "dk-signin"));
      list.firstChild.innerHTML = `Sign in to Dropbox on the <a href="../desk.html">Streams page</a> first (same browser), then come back here.`;
      return;
    }
    const s = H.DESK.state;
    const frag = document.createDocumentFragment();

    // Aaron's PC: on, or when it was last on.
    const on = s && H.pcOn(s);
    const pc = el("div", `dk-pc ${on ? "on" : "off"}`);
    pc.append(el("span", "dk-dot"), el("span", null, !s ? "Checking on Aaron's PC…"
      : on ? (s.pc.waiting ? `Aaron's PC is on. ${s.pc.waiting}` : "Aaron's PC is on: clips get ready and exports render right away.")
        : `Aaron's PC is off (last on ${ago(s.pc?.seen_at)}). You can still edit what's ready; exports wait for it.`));
    frag.append(pc);

    // Drop zone.
    const drop = el("label", "dk-drop");
    const input = el("input");
    input.type = "file";
    input.multiple = true;
    input.accept = "video/*,.mkv,.mov,.m4v";
    input.hidden = true;
    input.addEventListener("change", () => { addFiles(input.files); input.value = ""; });
    drop.append(input, el("div", "dk-drop-big", "Drop your own video files here"),
      el("div", "dk-drop-small dim", "or click to pick them. They upload to Dropbox, Aaron's PC gets them ready, then they show under Your files."));
    frag.append(drop);

    const clips = (s?.clips || []);
    const jobs = (s?.jobs || []);
    const doneFor = new Map(jobs.filter((j) => j.status === "done").map((j) => [j.clip, j]));
    frag.append(
      section("From Aaron", clips.filter((c) => c.kind === "pushed"), doneFor,
        "Nothing from Aaron right now. Clips he sends you show up here."),
      section("Your files", clips.filter((c) => c.kind === "upload"), doneFor,
        UP.length ? "" : "None yet. Drop a video above."),
      exportsBox(jobs, clips),
    );
    list.replaceChildren(frag);
  }

  function section(title, clips, doneFor, empty) {
    const box = el("div", "queue-group dk-group");
    const head = el("div", "qg-head");
    head.append(el("div", "qg-name", title), el("div", "qg-count dim", clips.length ? `${clips.length} clip${clips.length === 1 ? "" : "s"}` : ""));
    box.append(head);
    if (title === "Your files") {
      for (const u of UP) if (u.status !== "listed") box.append(uploadRow(u));
    }
    for (const c of clips) box.append(clipRow(c, doneFor.get(c.id)));
    if (!box.querySelector(".clip-line") && empty) box.append(el("div", "dk-empty dim", empty));
    return box;
  }

  function clipRow(c, done) {
    const row = el("div", "clip-line");
    const name = el("div", "clip-name", c.name);
    row.append(name, el("div", "clip-meta dim", [c.dur ? fmtTime(c.dur) : "", c.size ? fmtMB(c.size) : ""].filter(Boolean).join(" · ")));
    const st = el("div", "dk-state");
    if (c.status === "ready") st.append(el("span", `state-pill ${done ? "done" : "todo"}`, done ? "Exported" : "To edit"));
    else if (c.status === "failed") st.append(el("span", "dk-bad", `Couldn't get it ready: ${c.error || "unknown"}`));
    else if (c.status === "expired") st.append(el("span", "dim", "Taken off Dropbox after 30 days. Upload it again to edit."));
    else st.append(el("span", "dim", c.status === "preparing" ? `Getting it ready on Aaron's PC · ${pct(c.progress)}` : "Waiting for Aaron's PC"));
    row.append(st);
    const acts = el("div", "clip-acts");
    if (c.status === "ready") acts.append(btn(done ? "Open" : "Edit", done ? "ghost small" : "primary small",
      () => openClip({ name: c.name, path: "desk:" + c.id, size: c.size }, "vertical")));
    acts.append(btn(c.kind === "upload" ? "Remove" : "Hide", "ghost small", async () => {
      if (!confirm(c.kind === "upload" ? `Remove "${c.name}"? Its upload is deleted from Dropbox and Aaron's PC.`
        : `Hide "${c.name}" from your list? (Aaron's file stays where it is.)`)) return;
      await request({ type: "remove", id: c.id });
      H.DESK.state.clips = H.DESK.state.clips.filter((x) => x.id !== c.id);
      renderList();
    }));
    row.append(acts);
    return row;
  }

  function uploadRow(u) {
    const row = el("div", "clip-line dk-up");
    row.append(el("div", "clip-name", u.name), el("div", "clip-meta dim", fmtMB(u.size)));
    const st = el("div", "dk-state");
    if (u.status === "uploading") {
      const bar = el("div", "dk-bar");
      bar.append(el("div", "dk-fill"));
      bar.firstChild.style.width = pct(u.progress);
      st.append(bar, el("span", "dim", `Uploading · ${pct(u.progress)}`));
    } else if (u.status === "failed") {
      st.append(el("span", "dk-bad", `Upload failed: ${u.error}`));
    } else {
      st.append(el("span", "dim", "Uploaded. Waiting for Aaron's PC to get it ready"));
    }
    row.append(st);
    const acts = el("div", "clip-acts");
    if (u.status === "uploading") acts.append(btn("Cancel", "ghost small", () => u.ctrl.abort()));
    if (u.status === "failed") {
      if (u.file) acts.append(btn("Try again", "primary small", () => { UP.splice(UP.indexOf(u), 1); upload(u.file); }));
      acts.append(btn("Dismiss", "ghost small", () => { UP.splice(UP.indexOf(u), 1); renderList(); }));
    }
    row.append(acts);
    return row;
  }

  function exportsBox(jobs, clips) {
    const box = el("div", "queue-group dk-group");
    const head = el("div", "qg-head");
    head.append(el("div", "qg-name", "Exports"),
      el("div", "qg-count dim", `Rendered on Aaron's PC into his TikTok Finals. Downloads stay ${H.DESK.state?.keep_days || 14} days.`));
    box.append(head);
    const shown = jobs.slice().sort((a, b) => String(b.asked_at).localeCompare(String(a.asked_at)));
    for (const j of shown) {
      const row = el("div", "clip-line");
      row.append(el("div", "clip-name", j.result?.name || j.name || "export"),
        el("div", "clip-meta dim", j.bytes ? fmtMB(j.bytes) : ""));
      const st = el("div", "dk-state");
      if (j.status === "done") {
        st.append(el("span", "state-pill done", "Ready"));
        if (j.result?.caption) {
          const cap = el("span", "dim dk-cap", `Posts at the next free ${j.result.slot || "5:00pm"}`);
          cap.title = j.result.caption;
          st.append(cap);
        }
      } else if (j.status === "failed") st.append(el("span", "dk-bad", `Failed: ${j.error || "unknown"}`));
      else st.append(el("span", "dim", j.status === "queued" ? "Waiting for Aaron's PC" : `${j.status === "uploading" ? "Uploading" : "Rendering"} · ${pct(j.progress)}`));
      row.append(st);
      const acts = el("div", "clip-acts");
      if (j.status === "done" && j.remote) acts.append(btn("Download", "primary small", (ev) => download(j, ev.currentTarget)));
      if (j.status === "done" || j.status === "failed") {
        acts.append(btn("Remove", "ghost small", async () => {
          await request({ type: "forget-export", id: j.id });
          H.DESK.state.jobs = H.DESK.state.jobs.filter((x) => x.id !== j.id);
          renderList();
        }));
      }
      row.append(acts);
      box.append(row);
    }
    if (!shown.length) box.append(el("div", "dk-empty dim", "Nothing exported yet. Export from the editor and it shows up here."));
    return box;
  }

  async function download(j, b) {
    b.disabled = true;
    b.textContent = "Downloading…";
    try {
      const blob = await (await dbx.download(j.remote)).blob();
      const a = el("a");
      a.href = URL.createObjectURL(blob);
      a.download = j.result?.name || j.remote.split("/").pop();
      document.body.append(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
      b.textContent = "Download";
    } catch (e) {
      b.textContent = "Try again";
      alert("Couldn't download it: " + (e.message || e));
    }
    b.disabled = false;
  }

  /* ---------- his own files: upload, then the PC gets them ready ---------- */

  function addFiles(files) {
    for (const f of files || []) {
      if (!VIDEO_EXT.test(f.name) && !String(f.type).startsWith("video/")) { alert(`${f.name} doesn't look like a video.`); continue; }
      if (f.size > MAX_FILE) { alert(`${f.name} is over 8 GB.`); continue; }
      upload(f);
    }
  }

  async function upload(file) {
    const id = newId("u");
    const name = file.name.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120);
    const u = { id, name, size: file.size, progress: 0, status: "uploading", ctrl: new AbortController(), file };
    UP.push(u);
    renderList();
    try {
      const remote = `${REMOTE}/uploads/${id}/${name}`;
      let last = 0;
      await dbx.uploadBig(remote, file, (p) => {
        u.progress = p;
        if (Date.now() - last > 500) { last = Date.now(); renderList(); }
      }, u.ctrl.signal);
      await request({ type: "upload", id, name, remote, size: file.size });
      u.status = "sent";
      u.file = null;
      poll(true);
    } catch (e) {
      u.status = "failed";
      u.error = e.name === "AbortError" ? "cancelled" : (e.message || String(e));
    }
    renderList();
  }

  // Drop anywhere on the Editor list.
  scr.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); scr.classList.add("dk-over"); } });
  scr.addEventListener("dragleave", (e) => { if (e.target === scr || !scr.contains(e.relatedTarget)) scr.classList.remove("dk-over"); });
  scr.addEventListener("drop", (e) => {
    if (![...e.dataTransfer.types].includes("Files")) return;
    e.preventDefault();
    scr.classList.remove("dk-over");
    addFiles(e.dataTransfer.files);
  });
  window.addEventListener("beforeunload", (e) => {
    if (UP.some((u) => u.status === "uploading")) { e.preventDefault(); e.returnValue = ""; }
  });

  /* ---------- keep it current ---------- */

  async function poll(now) {
    clearTimeout(timer);
    if (scr.hidden) return;
    try {
      const s = await H.state(now ? 0 : 3000);
      for (const u of UP) if (u.status === "sent" && (s.clips || []).some((c) => c.id === u.id)) u.status = "listed";
      renderList();
    } catch (e) {
      if (e instanceof H.AuthError) renderList();
    }
    const busy = UP.some((u) => u.status === "uploading" || u.status === "sent")
      || (H.DESK.state?.clips || []).some((c) => c.status === "queued" || c.status === "preparing")
      || (H.DESK.state?.jobs || []).some((j) => !["done", "failed"].includes(j.status));
    timer = setTimeout(poll, busy ? 4000 : 15000);
  }

  H.onAuth = () => { if (!scr.hidden) renderList(); };

  // ACC's boot already ran (its fetches answer without a network trip), so it
  // opened Recordings before this file loaded: open the Editor list now.
  // desk.html's menu links Uploads as acc/#uploads.
  if (location.hash === "#uploads") {
    window.show("uploads");
    window.loadUploads?.();
  } else {
    window.show("clips");
    window.loadCutClips();
  }
})();
