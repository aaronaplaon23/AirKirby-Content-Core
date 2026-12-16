"use strict";

/* Edit: the clip editor's 2 · Edit tab on the phone.

   The clips are the ones waiting in the PC's Stage 1 folder. For each, the
   PC (the Clip Catcher worker, phone_edit.py) puts a lighter copy in Dropbox:
   the video at 1080p with no sound, every audio track on its own, and the
   waveforms. The phone streams those, draws the vertical version live on a
   canvas, and plays the tracks through Web Audio so mute and volume are
   heard. Export sends the edit (the same fields the Edit tab sends) to the
   PC, which renders it from the real clip into the Stage 2 folder (TikTok
   Finals). Nothing big is ever saved on the phone.

   Ported from the clip editor's static/editor.js; the layout, crop and
   overlay math is kept identical so a look reads the same on both. */

(() => {
  const A = window.MSAPP;
  if (!A) return;
  const { $, $$, el, button, clamp, fmtTime, store, dbx, outbox, toast, show, errText, AuthError, notFound } = A;

  const STATE_PATH = "/edit/state.json";
  const INBOX = "/edit/inbox";
  const DRAFTS = "/edit/drafts";
  const PC_STALE_S = 180;               // the PC checks in every minute
  const LIST_POLL_MS = 4000;
  const EDIT_POLL_MS = 6000;
  // OpenCut's timeline colours: audio elements purple with white waveforms,
  // the playhead and selection its sky blue (timeline/components/theme.ts).
  const OC = { panel: "#1a1a1a", lane: "#262626", border: "#2e2e2e", muted: "#808080", primary: "#17a9f3",
               audio: "#8f5dba", audioOff: "#3a3a3a", video: "#24566f", wave: "rgba(255, 255, 255, 0.72)" };

  // Line icons in the style of OpenCut's (Hugeicons): 24 box, 1.75 stroke.
  const ICONS = {
    back: '<path d="M15 5l-7 7 7 7"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
    export: '<path d="M12 15V4"/><path d="M7.5 8.5L12 4l4.5 4.5"/><path d="M5 14v4.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V14"/>',
    play: '<path d="M7 4.8v14.4a.8.8 0 0 0 1.2.7l11.3-7.2a.8.8 0 0 0 0-1.4L8.2 4.1a.8.8 0 0 0-1.2.7z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="6" y="4.5" width="4" height="15" rx="1.2" fill="currentColor" stroke="none"/><rect x="14" y="4.5" width="4" height="15" rx="1.2" fill="currentColor" stroke="none"/>',
    loading: '<path d="M12 3a9 9 0 1 0 9 9"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18.5h2"/>',
    crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M2 6h14a2 2 0 0 1 2 2v14"/>',
    loop: '<path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 0 1 4-4h12"/><path d="M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 0 1-4 4H4"/>',
    in: '<path d="M8 4v16"/><path d="M8 4h4M8 20h4"/><path d="M19 12h-7"/><path d="M15 9l-3 3 3 3"/>',
    out: '<path d="M16 4v16"/><path d="M16 4h-4M16 20h-4"/><path d="M5 12h7"/><path d="M9 9l3 3-3 3"/>',
    prev: '<path d="M14.5 6l-6 6 6 6"/>',
    next: '<path d="M9.5 6l6 6-6 6"/>',
    zoomin: '<circle cx="11" cy="11" r="6.5"/><path d="M20.5 20.5L16 16"/><path d="M11 8.5v5M8.5 11h5"/>',
    zoomout: '<circle cx="11" cy="11" r="6.5"/><path d="M20.5 20.5L16 16"/><path d="M8.5 11h5"/>',
    down: '<path d="M6 9l6 6 6-6"/>',
    layout: '<rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M3.5 9.5h17M10 9.5v11"/>',
    layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
    audio: '<path d="M3 14v-4M7.5 18V6M12 15V9M16.5 20V4M21 14v-4"/>',
    presets: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    wave: '<path d="M3 12h2l2-6 3 12 3-9 2 5 2-2h4"/>',
    volume: '<path d="M4 9.5v5h3.5L12 18V6L7.5 9.5z"/><path d="M15.5 9a4 4 0 0 1 0 6"/><path d="M18 6.5a7.5 7.5 0 0 1 0 11"/>',
    mute: '<path d="M4 9.5v5h3.5L12 18V6L7.5 9.5z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>',
    solo: '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="4.5" height="6" rx="1.5"/><rect x="16.5" y="14" width="4.5" height="6" rx="1.5"/>',
    trash: '<path d="M4 7h16"/><path d="M9.5 7V4.5h5V7"/><path d="M6.5 7l1 12.5a1.5 1.5 0 0 0 1.5 1.5h6a1.5 1.5 0 0 0 1.5-1.5L17.5 7"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  };
  function iconSvg(name) {
    return `<svg class="oc-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;
  }
  function setIcon(node, name) {
    const span = node.matches("[data-icon]") && !node.children.length ? node : node.querySelector("[data-icon]") || node;
    span.dataset.icon = name;
    const old = span.querySelector(":scope > svg.oc-ico");
    const tmp = document.createElement("span");
    tmp.innerHTML = iconSvg(name);
    if (old) old.replaceWith(tmp.firstChild); else span.prepend(tmp.firstChild);
  }
  for (const node of $$(".oc [data-icon]")) setIcon(node, node.dataset.icon);
  // OpenCut's sliders fill up to the thumb; a range input can't, so a CSS variable does.
  function paintRange(inp) {
    const min = Number(inp.min) || 0, max = Number(inp.max) || 100;
    inp.style.setProperty("--fill", `${((Number(inp.value) - min) / (max - min || 1)) * 100}%`);
  }
  function paintRanges() { for (const r of $$(".oc input[type=range]")) paintRange(r); }
  document.addEventListener("input", (e) => { if (e.target.matches && e.target.matches(".oc input[type=range]")) paintRange(e.target); });

  function iconButton(cls, name, label, onClick) {
    const b = button(`oc-icon-btn ${cls || ""}`.trim(), null, onClick);
    b.setAttribute("aria-label", label);
    setIcon(b, name);
    return b;
  }
  const OUT_W = { landscape: 1920, portrait: 1080, stacked: 1080 };
  const OUT_H = { landscape: 1080, portrait: 1920, stacked: 1920 };
  const LEGACY_LAYOUTS = {
    blur: { layout: "portrait", blurBg: true, facecam: false },
    facecam: { layout: "portrait", blurBg: false, facecam: true },
    full: { layout: "portrait", blurBg: false, facecam: false },
  };
  const ROLE_TAG = { landscape: "CROP", stackTop: "FACECAM", stackBottom: "GAMEPLAY", facecamMain: "MAIN", facecamFace: "FACECAM" };
  const ROLE_CLASS = { stackTop: "top", stackBottom: "bottom", facecamFace: "top" };
  const LAYOUT_NAMES = { landscape: "Landscape 1920x1080", stacked: "Portrait Stacked 1080x1920" };
  const GUIDES = { "4:5": { r: 4 / 5, label: "4:5 FEED" }, "1:1": { r: 1, label: "1:1" }, "16:9": { r: 16 / 9, label: "16:9" } };
  const OUT_BOX_MIN_VIS = 0.1;
  const ZOOMS = [0, 30, 10, 3];         // seconds on screen; 0 is the whole clip

  const vid = $("#ve-video");
  const canvas = $("#ve-canvas");
  const ctx = canvas.getContext("2d");
  const tl = $("#ve-timeline");
  const tctx = tl.getContext("2d");

  /* ---------- the PC's side: edit/state.json ---------- */

  const ST = { doc: null, at: 0, err: null, timer: 0, busy: false };
  let sent = store.get("ve.sent", {}) || {};     // requests sent from here: id -> {type, clip, name, at}

  async function fetchState() {
    if (ST.busy) return;
    ST.busy = true;
    try {
      const r = await dbx.download(STATE_PATH);
      const doc = JSON.parse(await r.text());
      if (doc && typeof doc === "object" && doc.clips) {
        ST.doc = doc;
        ST.err = null;
        ST.at = Date.now();
      }
    } catch (e) {
      if (e instanceof AuthError) {
        A.needSignIn();
        throw e;
      }
      ST.err = notFound(e) ? "none" : errText(e);
    } finally {
      ST.busy = false;
    }
    pruneSent();
  }

  function pruneSent() {
    const jobs = new Set(((ST.doc || {}).jobs || []).map((j) => j.id));
    let changed = false;
    for (const [id, s] of Object.entries(sent)) {
      if ((s.type === "export" && jobs.has(id)) || Date.now() - s.at > 3 * 86400e3
          || (s.type !== "export" && Date.now() - s.at > 600e3)) {
        delete sent[id];
        changed = true;
      }
    }
    if (changed) store.set("ve.sent", sent);
  }

  const pcAge = () => (ST.doc && ST.doc.pc && ST.doc.pc.seen_at ? (Date.now() - Date.parse(ST.doc.pc.seen_at)) / 1000 : Infinity);
  const pcOn = () => pcAge() < PC_STALE_S;

  function ago(sec) {
    if (sec < 90) return "a minute ago";
    if (sec < 3600) return `${Math.round(sec / 60)} minutes ago`;
    if (sec < 2 * 86400) return `${Math.round(sec / 3600)} hours ago`;
    return `${Math.round(sec / 86400)} days ago`;
  }

  function pcLine() {
    const d = ST.doc;
    if (!d) {
      if (ST.err === "none") return { cls: "off", text: "The PC hasn't set up phone editing yet. It does once Content Core's worker restarts on the PC." };
      return { cls: "off", text: ST.err || "Loading" };
    }
    if (!pcOn()) return { cls: "off", text: `The PC is off or asleep. It last checked in ${ago(pcAge())}.` };
    if (d.pc.waiting) return { cls: "wait", text: d.pc.waiting };
    if (d.pc.dropbox) return { cls: "wait", text: d.pc.dropbox };
    return { cls: "on", text: "The PC is on." };
  }

  function sendRequest(req) {
    const id = req.id || `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const body = { v: 1, at: new Date().toISOString(), ...req, id };
    outbox.put(`${INBOX}/${id}.json`, JSON.stringify(body));
    sent[id] = { type: req.type, clip: req.clip || null, name: req.name || null, at: Date.now() };
    store.set("ve.sent", sent);
    return id;
  }

  const outboxHas = (path) => outbox.ops.some((o) => o.path.toLowerCase() === path.toLowerCase());

  function schedule(ms) {
    clearTimeout(ST.timer);
    ST.timer = setTimeout(tickPoll, ms);
  }

  async function tickPoll() {
    const cur = A.current();
    if (cur !== "#screen-vlist" && cur !== "#screen-vedit") return;
    if (!document.hidden) {
      try {
        await fetchState();
      } catch {
        return;
      }
      if (A.current() === "#screen-vlist") renderList();
      else if (A.current() === "#screen-vedit") onStateWhileEditing();
    }
    schedule(A.current() === "#screen-vedit" ? EDIT_POLL_MS : LIST_POLL_MS);
  }

  /* ---------- the clip list ---------- */

  function showList() {
    leaveEditor();
    show("#screen-vlist");
    A.renderSync();
    renderList();
    tickPoll();
  }

  function jobLine(j) {
    if (j.status === "rendering") return { cls: "state-busy", text: `Rendering on the PC, ${Math.round((j.progress || 0) * 100)}%` };
    if (j.status === "queued") {
      if (!pcOn()) return { cls: "state-busy", text: "Waiting for the PC to turn on" };
      return { cls: "state-busy", text: (ST.doc.pc && ST.doc.pc.waiting) ? "Waiting: OBS is recording" : "Waiting its turn on the PC" };
    }
    if (j.status === "done") return { cls: "state-ready", text: `Saved to ${stage2Name()} as ${j.file || j.name}` };
    if (j.status === "cancelled") return { cls: "state-none", text: "Cancelled" };
    if (j.status === "sending") return { cls: "state-busy", text: j.offline ? "Waiting to reach Dropbox" : "Sending" };
    if (j.status === "sent") return { cls: "state-busy", text: pcOn() ? "Sent. The PC picks it up in a few seconds" : "Sent. The PC picks it up when it's on" };
    return { cls: "state-failed", text: `Didn't export: ${j.error || "unknown error"}` };
  }

  const stage2Name = () => ((ST.doc && ST.doc.stage2 && ST.doc.stage2.name) || "TikTok Finals");

  // The PC's exports, plus this phone's that it hasn't picked up yet.
  function allJobs(clipId) {
    const jobs = ((ST.doc || {}).jobs || []).slice();
    const known = new Set(jobs.map((j) => j.id));
    for (const [id, s] of Object.entries(sent)) {
      if (s.type !== "export" || known.has(id)) continue;
      const path = `${INBOX}/${id}.json`;
      jobs.push({ id, clip: s.clip, name: s.name, status: outboxHas(path) ? "sending" : "sent",
                  offline: outbox.failing || !navigator.onLine, queued_at: new Date(s.at).toISOString() });
    }
    return jobs.filter((j) => !clipId || j.clip === clipId)
      .sort((a, b) => String(b.queued_at || "").localeCompare(String(a.queued_at || "")));
  }

  function jobRow(j, withCancel) {
    const li = el("li", "ve-job");
    const main = el("div", "ve-job-main");
    main.append(el("span", "ve-job-name", j.name || "(no name)"));
    const st = jobLine(j);
    main.append(el("span", `state ${st.cls}`, st.text));
    if (j.note) main.append(el("span", "muted small", j.note));
    li.append(main);
    if (withCancel && j.status === "queued") {
      li.append(button("oc-btn oc-btn-small", "Cancel", () => {
        sendRequest({ type: "cancel", job: j.id, clip: j.clip });
        toast("Asked the PC to cancel it.");
      }));
    }
    return li;
  }

  function copyLine(c) {
    const cp = c.copy || { status: "none" };
    const asked = Object.values(sent).some((s) => s.type === "prepare" && s.clip === c.id);
    if (cp.status === "ready") return c.done ? { cls: "state-ready", text: `In ${stage2Name()}. Ready to edit again` } : { cls: "state-ready", text: "Ready to edit" };
    if (cp.status === "making") return { cls: "state-busy", text: `${cp.step || "Getting it ready on the PC"}, ${Math.round((cp.progress || 0) * 100)}%` };
    if (cp.status === "waiting") return { cls: "state-busy", text: pcOn() ? `Getting it ready on the PC: ${cp.why || "in line"}` : "Gets ready once the PC is on" };
    if (cp.status === "failed") return { cls: "state-failed", text: `Couldn't get it ready: ${cp.error || "unknown error"}` };
    if (asked) return { cls: "state-busy", text: "Asked the PC to get it ready" };
    return c.done ? { cls: "state-none", text: `In ${stage2Name()}. Tap to edit it again` } : { cls: "state-none", text: "Not ready yet" };
  }

  function renderList() {
    const d = ST.doc;
    const pc = pcLine();
    $("#vl-pc").className = `pc-status pc-${pc.cls}`;
    $("#vl-pc").textContent = pc.text;
    const banner = $("#vl-banner");
    banner.hidden = !(ST.err && ST.err !== "none");
    if (!banner.hidden) banner.replaceChildren(el("div", null, ST.err), button("btn btn-small", "Try again", tickPoll));

    const jobs = allJobs().filter((j) => j.status !== "done" || Date.now() - Date.parse(j.finished_at || j.queued_at) < 86400e3).slice(0, 8);
    const jbox = $("#vl-jobs");
    jbox.hidden = !jobs.length;
    if (jobs.length) {
      const ul = el("ul", "ve-jobs");
      for (const j of jobs) ul.append(jobRow(j, true));
      const head = el("div", "vl-head");
      head.append(el("span", null, "Exports"));
      jbox.replaceChildren(head, ul);
    }

    const list = $("#vl-list");
    list.replaceChildren();
    const groups = d ? d.groups || [] : [];
    let shown = 0;
    for (const g of groups) {
      const ids = g.clips.filter((id) => d.clips[id]);
      if (!ids.length) continue;
      const pending = ids.filter((id) => !d.clips[id].done).length;
      const head = el("div", "vl-head");
      head.append(el("span", null, g.vod), el("span", "vl-head-count", pending ? `${pending} to edit` : "all edited"));
      list.append(head);
      const ul = el("ul", "oc-rows");
      for (const id of ids) {
        const c = { id, ...d.clips[id] };
        const st = copyLine(c);
        const row = button(`oc-row${c.done ? " vl-done" : ""}`, null, () => tapClip(c));
        const text = el("span", "oc-row-text");
        text.append(el("span", "oc-row-name", c.name), el("span", `state ${st.cls}`, st.text));
        row.append(text);
        if (c.duration) row.append(el("span", "oc-row-len mono", fmtTime(c.duration)));
        const go = el("span", "oc-row-go");
        setIcon(go, "next");
        row.append(go);
        const li = el("li");
        li.append(row);
        ul.append(li);
        shown++;
      }
      list.append(ul);
    }
    $("#vl-empty").hidden = !d || shown > 0;
  }

  function tapClip(c) {
    const cp = c.copy || {};
    if (cp.status === "ready") return openEditor(c.id);
    if (cp.status === "making" || cp.status === "waiting") {
      toast(pcOn() ? "The PC is still getting this one ready." : "This one gets ready once the PC is on.");
      return;
    }
    const again = cp.status === "failed" ? "Try getting it ready again?" : "Get this clip ready to edit on the phone? The PC makes a copy for the phone, which takes a minute.";
    if (!window.confirm(again)) return;
    sendRequest({ type: "prepare", clip: c.id });
    toast("Asked the PC.");
    renderList();
  }

  $("#home-edit").addEventListener("click", showList);
  $("#vl-home").addEventListener("click", () => { clearTimeout(ST.timer); A.showHome(); });
  $("#vl-refresh").addEventListener("click", tickPoll);

  /* ---------- the edit itself (ported from the clip editor) ---------- */

  const E = {
    id: null, clip: null, copy: null,
    layout: "portrait", crops: {}, divider: 0.35, mainScale: 1, outH: 1920, blurBg: true, facecam: false,
    faceBox: { x: 0.05, y: 0.62, w: 0.28 },
    watermark: { enabled: false, x: 0, y: 0, w: 1 }, wmTouched: false, wmAspect: 0.5625, wmExists: false,
    tracks: [], inS: 0, outS: 0, dur: 0, fps: 60, srcW: 1920, srcH: 1080,
    name: "", view: "out", tab: store.get("ve.tab", "layout"), loop: true,
    zoom: 0, viewStart: 0, viewEnd: 1, peaks: null, peakMax: [],
    raf: 0, dirty: true, tlDirty: true, open: false, from: "",
  };
  let guideMode = store.get("ve.guide", "");
  if (guideMode !== "all" && !GUIDES[guideMode]) guideMode = "";

  // Portrait's frame heights: 9:16, 4:5 and 1:1, as on the PC. Anything else
  // (a preset from before 4:5, with no out_h) lands on 9:16.
  const OUT_HEIGHTS = [1920, 1350, 1080];
  function cleanOutH(v) { v = Number(v); return OUT_HEIGHTS.includes(v) ? v : 1920; }
  function outW() { return OUT_W[E.layout]; }
  function outHpx() { return E.layout === "portrait" ? E.outH : OUT_H[E.layout]; }
  function outRatio() { return outW() / outHpx(); }
  function srcAspect() { return E.srcW / E.srcH; }

  // The main crop's band on a portrait frame, as on the PC (editor.js): 1080
  // wide, 607.5 tall at 100%, stopping where it fills the frame. The MAIN box
  // takes the band's shape so it shows exactly what lands in the frame.
  const MAIN_BAND = 1080 * 9 / 16;
  function mainScaleMax() { return Math.min(3, E.outH / MAIN_BAND); }
  function mainRatio() { return 1080 / (MAIN_BAND * E.mainScale); }

  // Keep the MAIN box's height and center, re-derive its width.
  function refitMainBox() {
    const b = E.crops.facecamMain;
    if (!b) return;
    const r = mainRatio();
    const a = srcAspect();
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    b.w = b.h * r / a;
    if (b.w > 1) { b.w = 1; b.h = a / r; }
    b.x = clamp(cx - b.w / 2, 0, 1 - b.w);
    b.y = clamp(cy - b.h / 2, 0, 1 - b.h);
  }

  // An older 16:9 look zoomed past the frame: shrink the box to what was seen.
  function conformMainBox() {
    const b = E.crops.facecamMain;
    if (!b) return;
    const r = b.w * srcAspect() / b.h;
    const w = 1080 * Math.max(1, E.mainScale * r * 9 / 16);
    const h = w / r;
    const fx = 1080 / w;
    const fy = Math.min(1, E.outH / h);
    E.mainScale = clamp(Math.min(h, E.outH) / MAIN_BAND, 1, mainScaleMax());
    b.x += b.w * (1 - fx) / 2;
    b.y += b.h * (1 - fy) / 2;
    b.w *= fx;
    b.h *= fy;
  }

  function roleRatio(role) {
    switch (role) {
      case "landscape": return 16 / 9;
      case "facecamMain": return mainRatio();
      case "stackTop": return 1080 / (1920 * E.divider);
      case "stackBottom": return 1080 / (1920 * (1 - E.divider));
      case "facecamFace": return 1;
    }
    return 16 / 9;
  }

  function fitBox(r) {
    const a = srcAspect();
    let w, h;
    if (r >= a) { w = 1; h = a / r; } else { w = r / a; h = 1; }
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

  function activeRoles() {
    if (E.layout === "portrait") return E.facecam ? ["facecamMain", "facecamFace"] : ["facecamMain"];
    return { landscape: ["landscape"], stacked: ["stackTop", "stackBottom"] }[E.layout];
  }

  /* ---- crop boxes, on the source ---- */

  function renderCropBoxes() {
    const layer = $("#ve-crops");
    layer.replaceChildren();
    for (const role of activeRoles()) {
      if (!E.crops[role]) E.crops[role] = defaultBox(role);
      const box = el("div", `crop-box ${ROLE_CLASS[role] || ""}`);
      box.dataset.role = role;
      box.append(el("div", "tag", ROLE_TAG[role]));
      for (const c of ["nw", "ne", "sw", "se"]) {
        const g = el("div", `grip ${c}`);
        g.dataset.grip = c;
        box.append(g);
      }
      layer.append(box);
      positionBox(box, E.crops[role]);
      bindBoxDrag(box, role);
    }
  }

  function positionBox(node, b) {
    node.style.left = `${b.x * 100}%`;
    node.style.top = `${b.y * 100}%`;
    node.style.width = `${b.w * 100}%`;
    node.style.height = `${b.h * 100}%`;
  }

  function bindBoxDrag(node, role) {
    node.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      const grip = ev.target.dataset.grip;
      const stage = $("#ve-crops").getBoundingClientRect();
      const start = { ...E.crops[role] };
      const x0 = ev.clientX;
      const y0 = ev.clientY;
      const r = roleRatio(role);
      const a = srcAspect();
      const MIN_W = 0.06;
      node.setPointerCapture(ev.pointerId);
      $("#ve-stage").classList.add("dragging");
      const onMove = (mv) => {
        const dx = (mv.clientX - x0) / stage.width;
        const dy = (mv.clientY - y0) / stage.height;
        const b = E.crops[role];
        if (!grip) {
          b.x = clamp(start.x + dx, 0, 1 - start.w);
          b.y = clamp(start.y + dy, 0, 1 - start.h);
        } else {
          const anchorX = grip.includes("w") ? start.x + start.w : start.x;
          const anchorY = grip.includes("n") ? start.y + start.h : start.y;
          const px = clamp((mv.clientX - stage.left) / stage.width, 0, 1);
          let w = Math.abs(px - anchorX);
          const maxWx = grip.includes("w") ? anchorX : 1 - anchorX;
          const maxHy = grip.includes("n") ? anchorY : 1 - anchorY;
          const maxWfromH = maxHy * r / a;
          w = clamp(w, MIN_W, Math.min(maxWx, maxWfromH));
          const h = w * a / r;
          b.w = w;
          b.h = h;
          b.x = grip.includes("w") ? anchorX - w : anchorX;
          b.y = grip.includes("n") ? anchorY - h : anchorY;
        }
        positionBox(node, b);
        if (role === "facecamFace") renderOutOverlays();       // the placement box keeps its aspect
        changed();
      };
      const onUp = () => {
        $("#ve-stage").classList.remove("dragging");
        node.removeEventListener("pointermove", onMove);
        node.removeEventListener("pointerup", onUp);
        node.removeEventListener("pointercancel", onUp);
      };
      node.addEventListener("pointermove", onMove);
      node.addEventListener("pointerup", onUp);
      node.addEventListener("pointercancel", onUp);
    });
  }

  /* ---- layout ---- */

  function setLayout(layout, force) {
    if (LEGACY_LAYOUTS[layout]) layout = LEGACY_LAYOUTS[layout].layout;
    if (!OUT_W[layout]) layout = "portrait";
    if (E.layout === layout && !force) return;
    E.layout = layout;
    for (const b of $$("#ve-layouts button")) b.setAttribute("aria-pressed", String(b.dataset.layout === layout));
    $("#ve-stacked").hidden = layout !== "stacked";
    $("#ve-portrait").hidden = layout !== "portrait";
    renderCropBoxes();
    syncOutFrame();
    changed();
  }

  function syncOutFrame() {
    if (E.layout === "landscape") { canvas.width = 960; canvas.height = 540; }
    else { canvas.width = 540; canvas.height = Math.round(540 / outRatio()); }
    refitWatermarkIfUntouched();
    renderOutOverlays();
    renderGuides();
    layoutStage();
  }

  function syncLookControls() {
    for (const b of $$("#ve-layouts button")) b.setAttribute("aria-pressed", String(b.dataset.layout === E.layout));
    $("#ve-blur").checked = E.blurBg;
    $("#ve-facecam").checked = E.facecam;
    $("#ve-main").max = String(Math.ceil(mainScaleMax() * 100));
    $("#ve-main").value = String(Math.round(E.mainScale * 100));
    $("#ve-main-val").textContent = `${Math.round(E.mainScale * 100)}%`;
    for (const b of $$("#ve-ratio-seg button")) b.setAttribute("aria-pressed", String(Number(b.dataset.h) === E.outH));
    $("#ve-divider").value = String(Math.round(E.divider * 100));
    $("#ve-divider-val").textContent = `${Math.round(E.divider * 100)}%`;
    $("#ve-wm").checked = E.watermark.enabled;
    $("#ve-wm").disabled = !E.wmExists;
    $("#ve-wm-note").textContent = E.wmExists ? "" : "(the PC has no watermark.png)";
    $("#ve-wm-size").hidden = !E.watermark.enabled;
    $("#ve-wm-scale").value = String(Math.round(E.watermark.w * 100));
    $("#ve-wm-val").textContent = `${Math.round(E.watermark.w * 100)}%`;
    for (const b of $$("#ve-guide-seg button")) b.setAttribute("aria-pressed", String(b.dataset.guide === guideMode));
    $("#ve-stacked").hidden = E.layout !== "stacked";
    $("#ve-portrait").hidden = E.layout !== "portrait";
    $("#ve-look-note").textContent = E.from;
    paintRanges();
  }

  for (const b of $$("#ve-layouts button")) b.addEventListener("click", () => setLayout(b.dataset.layout));
  $("#ve-blur").addEventListener("change", (e) => { E.blurBg = e.target.checked; changed(); });
  $("#ve-facecam").addEventListener("change", (e) => {
    E.facecam = e.target.checked;
    renderCropBoxes();
    renderOutOverlays();
    changed();
  });
  $("#ve-main").addEventListener("input", (e) => {
    E.mainScale = Math.min(parseInt(e.target.value, 10) / 100, mainScaleMax());
    $("#ve-main-val").textContent = `${e.target.value}%`;
    refitMainBox();
    renderCropBoxes();
    changed();
  });
  for (const b of $$("#ve-ratio-seg button")) b.addEventListener("click", () => {
    E.outH = cleanOutH(b.dataset.h);
    for (const x of $$("#ve-ratio-seg button")) x.setAttribute("aria-pressed", String(x === b));
    // A shorter frame brings Main size down to fill it, never past it.
    E.mainScale = clamp(E.mainScale, 1, mainScaleMax());
    $("#ve-main").max = String(Math.ceil(mainScaleMax() * 100));
    $("#ve-main").value = String(Math.round(E.mainScale * 100)); paintRanges();
    $("#ve-main-val").textContent = `${Math.round(E.mainScale * 100)}%`;
    refitMainBox();
    renderCropBoxes();
    syncOutFrame();
    changed();
  });
  $("#ve-divider").addEventListener("input", (e) => {
    E.divider = parseInt(e.target.value, 10) / 100;
    $("#ve-divider-val").textContent = `${e.target.value}%`;
    for (const role of ["stackTop", "stackBottom"]) {
      const b = E.crops[role];
      if (!b) continue;
      const r = roleRatio(role);
      b.h = clamp(b.w * srcAspect() / r, 0.02, 1);
      b.w = b.h * r / srcAspect();
      b.x = clamp(b.x, 0, 1 - b.w);
      b.y = clamp(b.y, 0, 1 - b.h);
    }
    renderCropBoxes();
    syncOutFrame();
    changed();
  });
  $("#ve-wm").addEventListener("change", (e) => {
    E.watermark.enabled = e.target.checked && E.wmExists;
    $("#ve-wm-size").hidden = !E.watermark.enabled;
    renderOutOverlays();
    changed();
  });
  $("#ve-wm-scale").addEventListener("input", (e) => {
    E.watermark.w = parseInt(e.target.value, 10) / 100;
    $("#ve-wm-val").textContent = `${e.target.value}%`;
    E.wmTouched = true;
    renderOutOverlays();
    changed();
  });
  for (const b of $$("#ve-guide-seg button")) {
    b.addEventListener("click", () => {
      guideMode = b.dataset.guide;
      store.set("ve.guide", guideMode);
      for (const x of $$("#ve-guide-seg button")) x.setAttribute("aria-pressed", String(x === b));
      renderGuides();
    });
  }

  /* ---- the vertical version, drawn live (mirrors export.py's filter graph) ---- */

  const BLUR = document.createElement("canvas");
  const bctx = BLUR.getContext("2d");

  function drawPreview() {
    if (vid.readyState < 2 || !vid.videoWidth) return;
    const cv = canvas;
    const vw = vid.videoWidth;
    const vh = vid.videoHeight;
    const px = (b) => [b.x * vw, b.y * vh, b.w * vw, b.h * vh];
    ctx.clearRect(0, 0, cv.width, cv.height);
    if (E.layout === "landscape") {
      ctx.drawImage(vid, ...px(E.crops.landscape), 0, 0, cv.width, cv.height);
    } else if (E.layout === "stacked") {
      const hTop = Math.round(cv.height * E.divider);
      ctx.drawImage(vid, ...px(E.crops.stackTop), 0, 0, cv.width, hTop);
      ctx.drawImage(vid, ...px(E.crops.stackBottom), 0, hTop, cv.width, cv.height - hTop);
    } else {
      if (E.blurBg) {
        // The export's boxblur, approximated by drawing small and scaling up:
        // cheap enough for every frame on a phone, unlike a canvas blur filter.
        const k = 12;
        const sw = Math.max(8, Math.round(cv.width / k));
        const sh = Math.max(8, Math.round(cv.height / k));
        if (BLUR.width !== sw || BLUR.height !== sh) { BLUR.width = sw; BLUR.height = sh; }
        const scale = Math.max(sw / vw, sh / vh);
        const bw = vw * scale;
        const bh = vh * scale;
        bctx.drawImage(vid, 0, 0, vw, vh, (sw - bw) / 2, (sh - bh) / 2, bw, bh);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(BLUR, 0, 0, cv.width, cv.height);
      } else {
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, cv.width, cv.height);
      }
      const [mx, my, mw, mh] = px(E.crops.facecamMain);
      const dw = cv.width * Math.max(1, E.mainScale * (mw / mh) * 9 / 16);     // export.py's width rule
      const dh = dw * (mh / mw);
      ctx.drawImage(vid, mx, my, mw, mh, (cv.width - dw) / 2, (cv.height - dh) / 2, dw, dh);
      if (E.facecam && E.crops.facecamFace) {
        const [fx, fy, fw, fh] = px(E.crops.facecamFace);
        const fdw = cv.width * E.faceBox.w;
        const fdh = fdw * (fh / fw);
        ctx.drawImage(vid, fx, fy, fw, fh, E.faceBox.x * cv.width, E.faceBox.y * cv.height, fdw, fdh);
      }
    }
    if (E.watermark.enabled && WM.loaded) {
      const w = cv.width * E.watermark.w;
      const h = w / (E.wmAspect || 4);
      ctx.drawImage(WM.img, E.watermark.x * cv.width, E.watermark.y * cv.height, w, h);
    }
  }

  /* ---- watermark + facecam placement, on the output ---- */

  const WM = { img: new Image(), loaded: false, hash: null, url: null };
  WM.img.onload = () => { WM.loaded = true; E.dirty = true; };

  async function loadWatermark() {
    const w = (ST.doc && ST.doc.watermark) || {};
    E.wmExists = !!w.exists;
    E.wmAspect = w.aspect || 0.5625;
    if (!w.exists || WM.hash === w.hash) return;
    try {
      const r = await dbx.download(w.path);
      const blob = await r.blob();
      if (WM.url) URL.revokeObjectURL(WM.url);
      WM.url = URL.createObjectURL(blob);
      WM.loaded = false;
      WM.hash = w.hash;
      WM.img.src = WM.url;
    } catch {
      E.wmExists = false;
    }
  }

  function fitWatermarkBox() {
    const outAspect = outRatio();
    const w = Math.min(1, (E.wmAspect || 0.5625) / outAspect);
    const h = (w * outAspect) / (E.wmAspect || 0.5625);
    return { x: (1 - w) / 2, y: (1 - h) / 2, w };
  }

  function refitWatermarkIfUntouched() {
    if (E.wmTouched) return;
    const b = fitWatermarkBox();
    E.watermark.x = b.x;
    E.watermark.y = b.y;
    E.watermark.w = b.w;
    $("#ve-wm-scale").value = String(Math.round(b.w * 100)); paintRanges();
    $("#ve-wm-val").textContent = `${Math.round(b.w * 100)}%`;
  }

  // The facecam goes on top of the watermark here: the watermark is a
  // full-frame plate, and under it the facecam couldn't be grabbed at all.
  function outBoxes() {
    const list = [];
    if (E.watermark.enabled && E.wmExists) {
      list.push({ key: "wm", tag: "WATERMARK", box: E.watermark, aspect: E.wmAspect || 0.5625, cls: "wm", loose: true });
    }
    if (E.layout === "portrait" && E.facecam) {
      const c = E.crops.facecamFace;
      const aspect = c ? (c.w * srcAspect()) / c.h : 1;
      list.push({ key: "face", tag: "FACECAM", box: E.faceBox, aspect, cls: "face" });
    }
    return list;
  }

  const outBoxH = (o, outAspect) => (o.box.w * outAspect) / o.aspect;

  function renderOutOverlays() {
    const layer = $("#ve-outboxes");
    layer.replaceChildren();
    const outAspect = outRatio();
    for (const o of outBoxes()) {
      const node = el("div", `out-box ${o.cls}`);
      node.append(el("div", "tag", o.tag));
      const g = el("div", "grip se");
      g.dataset.grip = "se";
      node.append(g);
      layer.append(node);
      positionOutBox(node, o, outAspect);
      bindOutBoxDrag(node, o, outAspect);
    }
  }

  function positionOutBox(node, o, outAspect) {
    node.style.left = `${o.box.x * 100}%`;
    node.style.top = `${o.box.y * 100}%`;
    node.style.width = `${o.box.w * 100}%`;
    node.style.height = `${outBoxH(o, outAspect) * 100}%`;
  }

  function bindOutBoxDrag(node, o, outAspect) {
    node.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const grip = ev.target.dataset.grip;
      const stage = $("#ve-outboxes").getBoundingClientRect();
      const start = { ...o.box };
      const x0 = ev.clientX;
      const y0 = ev.clientY;
      node.setPointerCapture(ev.pointerId);
      const onMove = (mv) => {
        const dx = (mv.clientX - x0) / stage.width;
        const dy = (mv.clientY - y0) / stage.height;
        if (grip) {
          const w = clamp(start.w + dx, 0.05, 1 - o.box.x);
          const h = (w * outAspect) / o.aspect;
          o.box.w = h > 1 - o.box.y ? ((1 - o.box.y) * o.aspect) / outAspect : w;
        } else {
          const h = outBoxH(o, outAspect);
          if (o.loose) {
            const keepX = Math.max(0.02, o.box.w * OUT_BOX_MIN_VIS);
            const keepY = Math.max(0.02, h * OUT_BOX_MIN_VIS);
            o.box.x = clamp(start.x + dx, keepX - o.box.w, 1 - keepX);
            o.box.y = clamp(start.y + dy, keepY - h, 1 - keepY);
          } else {
            o.box.x = clamp(start.x + dx, 0, 1 - o.box.w);
            o.box.y = clamp(start.y + dy, 0, 1 - h);
          }
        }
        positionOutBox(node, o, outAspect);
        if (o.key === "wm") {
          E.wmTouched = true;
          $("#ve-wm-scale").value = String(Math.round(o.box.w * 100)); paintRanges();
          $("#ve-wm-val").textContent = `${Math.round(o.box.w * 100)}%`;
        }
        changed();
      };
      const onUp = () => {
        node.removeEventListener("pointermove", onMove);
        node.removeEventListener("pointerup", onUp);
        node.removeEventListener("pointercancel", onUp);
      };
      node.addEventListener("pointermove", onMove);
      node.addEventListener("pointerup", onUp);
      node.addEventListener("pointercancel", onUp);
    });
  }

  function renderGuides() {
    const layer = $("#ve-guides");
    const keys = guideMode === "all" ? Object.keys(GUIDES) : GUIDES[guideMode] ? [guideMode] : [];
    const outAspect = outRatio();
    layer.replaceChildren(...keys.map((k) => {
      const g = GUIDES[k];
      const w = Math.min(1, g.r / outAspect);
      const h = (w * outAspect) / g.r;
      const box = el("div", "guide-box");
      box.style.left = `${((1 - w) / 2) * 100}%`;
      box.style.top = `${((1 - h) / 2) * 100}%`;
      box.style.width = `${w * 100}%`;
      box.style.height = `${h * 100}%`;
      box.append(el("span", null, g.label));
      return box;
    }));
  }

  /* ---- what the video area shows: the vertical version, or the crops ---- */

  function fit(w, h, aspect) {
    return w / h > aspect ? { w: h * aspect, h } : { w, h: w / aspect };
  }

  function layoutStage() {
    const stage = $("#ve-stage");
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    if (!sw || !sh) return;
    const src = $("#ve-src");
    const out = $("#ve-out");
    const crop = E.view === "src";
    // The source keeps playing full size in both views (a phone stops drawing
    // a video it thinks is out of sight); in Preview it's covered.
    const s = fit(sw, sh, srcAspect());
    src.style.width = `${s.w}px`;
    src.style.height = `${s.h}px`;
    src.style.left = `${(sw - s.w) / 2}px`;
    src.style.top = crop ? "0px" : `${(sh - s.h) / 2}px`;
    $("#ve-cover").hidden = crop;
    out.classList.toggle("ve-inset", crop);
    if (!crop) {
      const o = fit(sw, sh, outRatio());
      Object.assign(out.style, { width: `${o.w}px`, height: `${o.h}px`, left: `${(sw - o.w) / 2}px`, top: `${(sh - o.h) / 2}px` });
    } else {
      // A small live preview: under the source when there's room, else in the corner.
      const free = sh - s.h;
      const roomy = free >= 110;
      const ih = roomy ? free - 8 : Math.round(sh * 0.42);
      const o = fit(sw * 0.5, ih, outRatio());
      Object.assign(out.style, { width: `${o.w}px`, height: `${o.h}px`,
        left: `${sw - o.w - 6}px`, top: `${roomy ? s.h + 4 : sh - o.h - 6}px` });
    }
    for (const b of $$(".ve-view button")) b.setAttribute("aria-pressed", String(b.dataset.view === E.view));
    E.dirty = true;
  }

  for (const b of $$(".ve-view button")) {
    b.addEventListener("click", () => {
      E.view = b.dataset.view;
      store.set("ve.view", E.view);
      layoutStage();
    });
  }

  /* ---- audio: every track through Web Audio, so mute and volume are heard ---- */

  const AE = { ctx: null, gains: [], buffers: [], sources: null, startedCtx: 0, startedVid: 0, driftTimer: 0, ready: false, token: 0 };

  function audioCtx() {
    if (!AE.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      AE.ctx = new AC();
      // iPhone: play through the ring/silent switch, like a video does.
      try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch { /* older iOS */ }
    }
    return AE.ctx;
  }

  async function loadAudio(token) {
    const ac = audioCtx();
    AE.gains.forEach((g) => g.disconnect());
    AE.gains = E.tracks.map(() => {
      const g = ac.createGain();
      g.connect(ac.destination);
      return g;
    });
    applyGains();
    AE.buffers = [];
    const files = E.copy.tracks || [];
    await Promise.all(files.map(async (f, i) => {
      if (f.silent) return;                 // nothing to hear, and it'd cost memory
      const url = await link(`${E.copy.folder}/${f.file}`);
      const r = await fetch(url);
      if (!r.ok) throw new Error(`track ${i + 1}: ${r.status}`);
      const buf = await ac.decodeAudioData(await r.arrayBuffer());
      if (token === AE.token) AE.buffers[i] = buf;
    }));
    if (token !== AE.token) return;
    AE.ready = true;
    clearInterval(AE.driftTimer);
    AE.driftTimer = setInterval(driftCheck, 800);
  }

  // Solo is for listening only, as on the PC: the export keeps every unmuted track.
  function applyGains() {
    const anySolo = E.tracks.some((t) => t.solo);
    E.tracks.forEach((t, i) => {
      const audible = t.enabled && (!anySolo || t.solo);
      if (AE.gains[i]) AE.gains[i].gain.value = audible ? t.volume : 0;
    });
  }

  function startSources() {
    if (!AE.ready) return;
    stopSources();
    const t0 = AE.ctx.currentTime + 0.03;
    const off = vid.currentTime;
    AE.sources = AE.buffers.map((buf, i) => {
      if (!buf) return null;
      const s = AE.ctx.createBufferSource();
      s.buffer = buf;
      s.connect(AE.gains[i]);
      if (off >= 0 && off < buf.duration) s.start(t0, off);
      return s;
    }).filter(Boolean);
    AE.startedCtx = t0;
    AE.startedVid = off;
  }

  function stopSources() {
    if (AE.sources) for (const s of AE.sources) { try { s.stop(); } catch { /* not started */ } }
    AE.sources = null;
  }

  function driftCheck() {
    if (!E.open || vid.paused || !AE.sources) return;
    const expected = AE.startedVid + (AE.ctx.currentTime - AE.startedCtx);
    if (Math.abs(vid.currentTime - expected) > 0.08) startSources();
  }

  // The play button: an icon, like OpenCut's preview toolbar.
  function playState(state) {
    const b = $("#ve-play");
    setIcon(b, state);
    b.classList.toggle("loading", state === "loading");
    b.setAttribute("aria-label", state === "pause" ? "Pause" : state === "loading" ? "Loading the audio" : "Play");
  }
  vid.addEventListener("play", () => { if (AE.ctx) AE.ctx.resume(); startSources(); playState("pause"); });
  vid.addEventListener("pause", () => { stopSources(); playState("play"); E.tlDirty = true; });
  vid.addEventListener("seeked", () => { if (!vid.paused) startSources(); E.dirty = true; E.tlDirty = true; });

  function trackLabel(i) {
    const cfgTrack = ((ST.doc || {}).tracks || [])[i];
    const title = (E.clip.audio || [])[i];
    return cfgTrack && cfgTrack.label ? cfgTrack.label : (title || `Track ${i + 1}`);
  }

  function renderTracks() {
    const ul = $("#ve-tracks");
    ul.replaceChildren();
    E.tracks.forEach((t, i) => {
      const quiet = t.enabled && E.tracks.some((x) => x.solo) && !t.solo;     // another track is soloed
      const li = el("li", `ve-track${t.enabled ? "" : " muted-track"}${quiet ? " solo-quiet" : ""}`);
      const top = el("div", "ve-track-top");
      const name = el("span", "ve-track-name", trackLabel(i));
      const cfgTrack = ((ST.doc || {}).tracks || [])[i];
      const sub = [cfgTrack && cfgTrack.obs_track ? `Track ${cfgTrack.obs_track}` : null, t.silent ? "silent" : null].filter(Boolean).join(" · ");
      const label = el("span", "ve-track-label");
      label.append(name);
      if (sub) label.append(el("small", null, sub));
      top.append(label);
      const wave = iconButton(`oc-tog${t.wave ? " on" : ""}`, "wave", t.wave ? `Hide ${trackLabel(i)} on the timeline` : `Show ${trackLabel(i)} on the timeline`, () => {
        t.wave = !t.wave;
        store.set("ve.waves", E.tracks.map((x) => x.wave));
        renderTracks();
        sizeTimeline();
      });
      wave.setAttribute("aria-pressed", String(t.wave));
      const solo = iconButton(`oc-tog solo${t.solo ? " on" : ""}`, "solo", t.solo ? `Stop soloing ${trackLabel(i)}` : `Solo ${trackLabel(i)}`, () => {
        t.solo = !t.solo;
        applyGains();
        renderTracks();
        renderSummary();
        E.tlDirty = true;
      });
      solo.setAttribute("aria-pressed", String(!!t.solo));
      const mute = iconButton(`oc-tog mute${t.enabled ? "" : " on"}`, t.enabled ? "volume" : "mute", t.enabled ? `Mute ${trackLabel(i)}` : `Unmute ${trackLabel(i)}`, () => {
        t.enabled = !t.enabled;
        applyGains();
        renderTracks();
        changed();
        E.tlDirty = true;
      });
      mute.setAttribute("aria-pressed", String(!t.enabled));
      top.append(wave, solo, mute);
      const row = el("label", "oc-slider ve-track-vol");
      const slider = el("input");
      Object.assign(slider, { type: "range", min: "0", max: "200", step: "1", value: String(Math.round(t.volume * 100)) });
      slider.setAttribute("aria-label", `${trackLabel(i)} volume`);
      slider.disabled = !t.enabled;
      const val = el("span", "oc-val mono", `${Math.round(t.volume * 100)}%`);
      slider.addEventListener("input", () => {
        t.volume = Number(slider.value) / 100;
        val.textContent = `${slider.value}%`;
        applyGains();
        changed();
      });
      row.append(slider, val);
      li.append(top, row);
      ul.append(li);
    });
    paintRanges();
    const on = E.tracks.filter((t) => t.enabled).length;
    $("#ve-audio-note").textContent = on ? "" : "Every track is muted, so the export will be silent.";
  }

  /* ---- the timeline: waveforms, trim handles, playhead ---- */

  // Ruler, the clip's video lane, then a lane per track whose waveform is on.
  const TL = { ruler: 18, video: 30, lane: 26, gap: 3, pad: 4 };
  function tlLanes() { return E.tracks.map((t, i) => (t.wave ? i : -1)).filter((i) => i >= 0); }
  function sizeTimeline() {
    const n = tlLanes().length;
    const laneH = n > 3 ? 22 : TL.lane;
    tl.style.height = `${TL.ruler + TL.pad + TL.video + n * (laneH + TL.gap) + TL.pad}px`;
    E.tlDirty = true;
  }

  function setView(start, end) {
    const span = end - start;
    start = clamp(start, 0, Math.max(0, E.dur - span));
    E.viewStart = start;
    E.viewEnd = Math.min(E.dur, start + span);
    E.tlDirty = true;
  }

  function applyZoom(center) {
    const span = zoomLevels()[E.zoom] || E.dur;
    const c = center == null ? vid.currentTime : center;
    setView(c - span / 2, c - span / 2 + span);
    $("#ve-zoom-label").textContent = span >= E.dur ? "All" : `${span}s`;
  }

  // The zoom steps this clip has: the whole clip, then each one shorter than it.
  const zoomLevels = () => [0, ...ZOOMS.slice(1).filter((s) => s < E.dur)];
  for (const b of $$("[data-vzoom]")) {
    b.addEventListener("click", () => {
      E.zoom = clamp(E.zoom + Number(b.dataset.vzoom), 0, zoomLevels().length - 1);
      applyZoom();
    });
  }

  const span = () => Math.max(0.01, E.viewEnd - E.viewStart);
  // The clip sits inset from the timeline's edges, so a trim grip at its very
  // start or end is still whole and under a thumb.
  const TLX = 14;
  const xOfT = (t, w) => TLX + ((t - E.viewStart) / span()) * Math.max(1, w - 2 * TLX);
  const tAtX = (x, w) => E.viewStart + ((x - TLX) / Math.max(1, w - 2 * TLX)) * span();
  const tOfX = (x, w) => clamp(tAtX(x, w), 0, E.dur);

  function rrect(c, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  // Ruler steps that leave room for their labels.
  function rulerStep(pxPerS) {
    for (const st of [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]) if (st * pxPerS >= 56) return st;
    return 600;
  }

  function drawTimeline() {
    const dpr = window.devicePixelRatio || 1;
    const w = tl.clientWidth;
    const h = tl.clientHeight;
    if (!w || !h) return;
    if (tl.width !== Math.round(w * dpr) || tl.height !== Math.round(h * dpr)) {
      tl.width = Math.round(w * dpr);
      tl.height = Math.round(h * dpr);
    }
    const c = tctx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    c.fillStyle = OC.panel;
    c.fillRect(0, 0, w, h);

    // Ruler: ticks and times, like OpenCut's.
    const pxPerS = Math.max(1, w - 2 * TLX) / span();
    const step = rulerStep(pxPerS);
    const minor = step / 5;
    c.font = `500 9.5px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
    c.textBaseline = "top";
    for (let t = Math.floor(E.viewStart / minor) * minor; t <= E.viewEnd + minor; t += minor) {
      const x = Math.round(xOfT(t, w)) + 0.5;
      if (x < -1 || x > w + 1) continue;
      const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
      c.fillStyle = major ? "#5c5c5c" : "#3a3a3a";
      c.fillRect(x, major ? TL.ruler - 7 : TL.ruler - 4, 1, major ? 7 : 4);
      if (major) {
        c.fillStyle = OC.muted;
        const label = step < 1 ? fmtTime(t, true) : fmtTime(t);
        c.fillText(label, x + 3, 2);
      }
    }
    c.fillStyle = OC.border;
    c.fillRect(0, TL.ruler, w, 1);

    const x0 = xOfT(0, w);
    const x1 = xOfT(E.dur, w);
    const xi = xOfT(E.inS, w);
    const xo = xOfT(E.outS, w);
    const top = TL.ruler + TL.pad;
    const lanes = tlLanes();
    const laneH = lanes.length > 3 ? 22 : TL.lane;

    // The video lane: the clip as one element, its name on it.
    const vy = top;
    c.fillStyle = OC.video;
    rrect(c, x0, vy, x1 - x0, TL.video, 5);
    c.fill();
    c.save();
    rrect(c, x0, vy, x1 - x0, TL.video, 5);
    c.clip();
    const grad = c.createLinearGradient(0, vy, 0, vy + TL.video);
    grad.addColorStop(0, "rgba(255,255,255,0.10)");
    grad.addColorStop(1, "rgba(0,0,0,0.12)");
    c.fillStyle = grad;
    c.fillRect(x0, vy, x1 - x0, TL.video);
    c.fillStyle = "rgba(255,255,255,0.82)";
    c.font = "600 11px -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
    c.textBaseline = "middle";
    c.fillText(E.clip ? E.clip.name : "", Math.max(x0, xi, 0) + 16, vy + TL.video / 2);
    c.restore();

    // Audio lanes: purple elements, white waveforms; muted ones grey.
    const peaks = E.peaks;
    const bps = peaks ? peaks.buckets / (peaks.duration || E.dur || 1) : 0;
    const soloOn = E.tracks.some((t) => t.solo);
    lanes.forEach((ti, li) => {
      const y = top + TL.video + TL.gap + li * (laneH + TL.gap);
      const t = E.tracks[ti];
      const heard = t.enabled && (!soloOn || t.solo);
      c.fillStyle = heard ? OC.audio : OC.audioOff;
      rrect(c, x0, y, x1 - x0, laneH, 4);
      c.fill();
      if (peaks) {
        const p = peaks.tracks[ti] || [];
        const ref = E.peakMax[ti] || 32768;
        const mid = y + laneH / 2;
        c.fillStyle = heard ? OC.wave : "rgba(255,255,255,0.28)";
        const st = 1 / dpr;
        for (let x = Math.max(0, x0); x < Math.min(w, x1); x += st) {
          const a0 = tAtX(x, w);
          const a1 = tAtX(x + st, w);
          const b0 = Math.floor(a0 * bps);
          const b1 = Math.max(b0 + 1, Math.ceil(a1 * bps));
          let m = 0;
          for (let b = b0; b < b1 && b < p.length; b++) if (p[b] > m) m = p[b];
          const a = Math.sqrt(Math.min(1, m / ref));
          const bh = Math.max(st / 2, a * (laneH / 2 - 3));
          c.fillRect(x, mid - bh, st, bh * 2);
        }
      }
      // Its name, small, on a fade at the top left (OpenCut's element label).
      c.save();
      rrect(c, x0, y, x1 - x0, laneH, 4);
      c.clip();
      const label = trackLabel(ti) + (t.enabled ? "" : "  (muted)") + (t.solo ? "  (solo)" : "");
      c.font = "600 9.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
      c.textBaseline = "top";
      const lw = c.measureText(label).width;
      const lx = Math.max(x0, xi, 0) + 16;
      c.fillStyle = "rgba(0,0,0,0.35)";
      rrect(c, lx - 3, y + 2, lw + 6, 12, 3);
      c.fill();
      c.fillStyle = "rgba(255,255,255,0.85)";
      c.fillText(label, lx, y + 3.5);
      c.restore();
    });

    // Outside the trim, dimmed; the kept part outlined, with white grips to drag.
    const bottom = h - TL.pad + 1;
    c.fillStyle = "rgba(10, 10, 10, 0.66)";
    if (xi > 0) c.fillRect(0, top - 1, Math.min(w, xi), bottom - top + 1);
    if (xo < w) c.fillRect(Math.max(0, xo), top - 1, w - Math.max(0, xo), bottom - top + 1);
    c.strokeStyle = "#ffffff";
    c.lineWidth = 2;
    rrect(c, xi, top - 1, xo - xi, bottom - top + 1, 5);
    c.stroke();
    const gh = Math.min(34, bottom - top - 6);
    const gy = top - 1 + (bottom - top + 1 - gh) / 2;
    for (const [x, side] of [[xi, -1], [xo, 1]]) {
      if (x < -14 || x > w + 14) continue;
      const gx = side < 0 ? x - 1 : x - 9;
      c.fillStyle = "#ffffff";
      rrect(c, gx, gy, 10, gh, 3);
      c.fill();
      c.fillStyle = "#1a1a1a";
      c.fillRect(gx + 3.5, gy + gh / 2 - 6, 1.2, 12);
      c.fillRect(gx + 5.5, gy + gh / 2 - 6, 1.2, 12);
    }
    E.tlDirty = false;
  }

  function placePlayhead() {
    const w = tl.clientWidth;
    const x = xOfT(vid.currentTime, w);
    const ph = $("#ve-playhead");
    ph.hidden = x < 0 || x > w;
    ph.style.transform = `translateX(${x}px)`;
  }

  // Dragging: the handles trim, anywhere else scrubs.
  const DRAG = { mode: null, resume: false, lastSeek: 0, pending: null };

  function scrubTo(t, final) {
    DRAG.pending = t;
    const now = performance.now();
    if (!final && now - DRAG.lastSeek < 70) return;
    DRAG.lastSeek = now;
    if (!final && typeof vid.fastSeek === "function") vid.fastSeek(t);
    else vid.currentTime = t;
    E.dirty = true;
  }

  tl.addEventListener("pointerdown", (ev) => {
    if (!E.open) return;
    ev.preventDefault();
    const r = tl.getBoundingClientRect();
    const x = ev.clientX - r.left;
    const xi = xOfT(E.inS, r.width);
    const xo = xOfT(E.outS, r.width);
    const di = Math.abs(x - xi);
    const dO = Math.abs(x - xo);
    DRAG.mode = di < 22 && di <= dO ? "in" : dO < 22 ? "out" : "scrub";
    DRAG.resume = !vid.paused;
    if (DRAG.resume) vid.pause();
    tl.setPointerCapture(ev.pointerId);
    move(ev);
  });

  function move(ev) {
    if (!DRAG.mode) return;
    const r = tl.getBoundingClientRect();
    const t = tOfX(ev.clientX - r.left, r.width);
    if (DRAG.mode === "in") {
      E.inS = clamp(t, 0, E.outS - 0.2);
      scrubTo(E.inS);
      trimChanged();
    } else if (DRAG.mode === "out") {
      E.outS = clamp(t, E.inS + 0.2, E.dur);
      scrubTo(E.outS);
      trimChanged();
    } else {
      scrubTo(t);
    }
    E.tlDirty = true;
  }

  function endDrag() {
    if (!DRAG.mode) return;
    if (DRAG.pending != null) scrubTo(DRAG.pending, true);
    if (DRAG.mode !== "scrub") changed();
    if (DRAG.resume) playVideo();
    DRAG.mode = null;
    DRAG.pending = null;
  }

  tl.addEventListener("pointermove", move);
  tl.addEventListener("pointerup", endDrag);
  tl.addEventListener("pointercancel", endDrag);
  tl.addEventListener("contextmenu", (e) => e.preventDefault());

  function trimChanged() {
    $("#ve-trim").textContent = `${(E.outS - E.inS).toFixed(1)}s`;
    E.tlDirty = true;
    renderSummary();
  }

  /* ---- transport ---- */

  function playVideo() {
    if (!AE.ready) {
      toast("The audio is still loading.");
      return;
    }
    audioCtx().resume();
    const p = vid.play();
    if (p && p.catch) p.catch(() => {});
  }

  $("#ve-play").addEventListener("click", () => (vid.paused ? playVideo() : vid.pause()));
  const frameStep = (dir) => {
    vid.pause();
    vid.currentTime = clamp(vid.currentTime + dir / (E.fps || 60), 0, E.dur);
  };
  $("#ve-back1").addEventListener("click", () => frameStep(-1));
  $("#ve-fwd1").addEventListener("click", () => frameStep(1));
  $("#ve-in").addEventListener("click", () => { E.inS = clamp(vid.currentTime, 0, E.outS - 0.2); trimChanged(); changed(); });
  $("#ve-outpt").addEventListener("click", () => { E.outS = clamp(vid.currentTime, E.inS + 0.2, E.dur); trimChanged(); changed(); });
  $("#ve-loop").addEventListener("click", () => {
    E.loop = !E.loop;
    store.set("ve.loop", E.loop);
    $("#ve-loop").setAttribute("aria-pressed", String(E.loop));
  });

  function frame() {
    if (!E.open) return;
    const t = vid.currentTime;
    // Loop plays the trim over and over; without it playback runs past it.
    if (!vid.paused && E.loop && E.outS > E.inS && t >= E.outS) vid.currentTime = E.inS;
    if (!vid.paused && E.zoom > 0 && (t < E.viewStart || t > E.viewEnd - 0.05)) {
      const s = span();
      setView(t - s * 0.1, t - s * 0.1 + s);
    }
    $("#ve-now").textContent = fmtTime(t, true);
    if (E.tlDirty) drawTimeline();
    placePlayhead();
    if (!vid.paused || E.dirty) {
      drawPreview();
      E.dirty = false;
    }
    E.raf = requestAnimationFrame(frame);
  }

  /* ---- the look as the exporter takes it ---- */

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
      watermark: { enabled: E.watermark.enabled, x: E.watermark.x, y: E.watermark.y, scale: E.watermark.w },
    };
  }

  // A preset, a draft or the last clip's look, onto this clip (presetApply on the PC).
  function applyLook(p) {
    E.crops = JSON.parse(JSON.stringify(p.crops || {}));
    E.divider = typeof p.divider === "number" ? p.divider : 0.35;
    E.mainScale = Math.max(1, typeof p.main_scale === "number" ? p.main_scale : 1);
    E.outH = cleanOutH(p.out_h);
    if (p.face_box) E.faceBox = { ...E.faceBox, ...p.face_box };
    const legacy = LEGACY_LAYOUTS[p.layout];
    if (legacy && E.crops.blur && !E.crops.facecamMain) E.crops.facecamMain = { ...E.crops.blur };
    conformMainBox();
    E.mainScale = clamp(E.mainScale, 1, mainScaleMax());
    refitMainBox();
    E.blurBg = legacy ? legacy.blurBg : p.blur_bg !== false;
    E.facecam = legacy ? legacy.facecam : !!p.facecam;
    const w = p.watermark || {};
    E.watermark = {
      enabled: !!w.enabled && E.wmExists,
      x: typeof w.x === "number" ? w.x : E.watermark.x,
      y: typeof w.y === "number" ? w.y : E.watermark.y,
      w: typeof w.scale === "number" ? w.scale : E.watermark.w,
    };
    E.wmTouched = true;
    if (Array.isArray(p.audio)) {
      E.tracks.forEach((t, i) => {
        const a = p.audio[i];
        if (!a) return;
        t.enabled = a.enabled !== false;
        t.volume = typeof a.volume === "number" ? a.volume : 1;
        t.solo = !!a.solo;                   // a preset brings its solos back, as on the PC
      });
    }
    applyGains();
    setLayout(p.layout || E.layout, true);
    syncLookControls();
    renderTracks();
    E.tlDirty = true;
  }

  function layoutSummary() {
    if (E.layout !== "portrait") return LAYOUT_NAMES[E.layout] || E.layout;
    const bits = [E.blurBg ? "blur bg" : "black bg"];
    if (E.facecam) bits.push("facecam");
    if (E.mainScale !== 1) bits.push(`main ${Math.round(E.mainScale * 100)}%`);
    return `Portrait 1080x${E.outH} · ${bits.join(", ")}`;
  }

  function renderSummary() {
    if (!E.open) return;
    const on = E.tracks.map((t, i) => (t.enabled ? trackLabel(i) + (t.volume !== 1 ? ` ${Math.round(t.volume * 100)}%` : "") : null)).filter(Boolean);
    $("#ve-summary").replaceChildren(
      el("div", null, layoutSummary()),
      el("div", null, `Trim: ${fmtTime(E.inS, true)} to ${fmtTime(E.outS, true)} (${(E.outS - E.inS).toFixed(1)}s)`),
      el("div", null, `Audio: ${on.length ? on.join(", ") : "none (silent)"}`),
      ...(E.tracks.some((t) => t.solo) ? [el("div", "ve-solo-note", "Solo is on while you watch. The export still has every unmuted track.")] : []));
  }

  /* ---- saving the edit: a draft per clip, in Dropbox ---- */

  let draftTimer = 0;
  function changed() {
    E.dirty = true;
    if (!E.open || E.loading) return;
    E.touched = true;
    renderSummary();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, 1200);
  }

  function draftDoc() {
    return { v: 1, clip: E.id, saved_at: new Date().toISOString(), name: $("#ve-name").value, in: E.inS, out: E.outS,
             duration: E.dur, look: mixPayload(), caption: capNow() };
  }

  function saveDraft() {
    clearTimeout(draftTimer);
    if (!E.open || !E.id || !E.touched) return;
    const doc = draftDoc();
    outbox.put(`${DRAFTS}/${E.id}.json`, JSON.stringify(doc));
    store.set("ve.lastLook", doc.look);
  }

  async function loadDraft(id) {
    const path = `${DRAFTS}/${id}.json`;
    const queued = outbox.ops.filter((o) => o.kind === "put" && o.path.toLowerCase() === path.toLowerCase()).pop();
    if (queued) return JSON.parse(queued.text);
    try {
      const r = await dbx.download(path);
      return JSON.parse(await r.text());
    } catch (e) {
      if (notFound(e)) return null;
      throw e;
    }
  }

  /* ---- presets (the PC's presets.json, through the worker) ---- */

  let presetOps = [];          // sent but not yet in state.json: {op, name, look, at}

  function presetList() {
    let list = ((ST.doc || {}).presets || []).slice();
    for (const op of presetOps) {
      list = list.filter((p) => p.name.toLowerCase() !== op.name.toLowerCase());
      if (op.op === "save") list.push({ name: op.name, ...op.look, pending: true });
    }
    return list.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  function settlePresets() {
    const have = new Map(((ST.doc || {}).presets || []).map((p) => [p.name.toLowerCase(), p]));
    presetOps = presetOps.filter((op) => {
      if (Date.now() - op.at > 120e3) return false;
      const p = have.get(op.name.toLowerCase());
      return op.op === "save" ? !p || JSON.stringify(p.crops) !== JSON.stringify(op.look.crops) : !!p;
    });
  }

  function renderPresets() {
    const ul = $("#ve-presets");
    ul.replaceChildren();
    const list = presetList();
    if (!list.length) ul.append(el("li", "muted small", "No presets yet."));
    for (const p of list) {
      const li = el("li", "ve-preset");
      li.append(el("span", "ve-preset-name", p.name + (p.pending ? "  (saving)" : "")));
      li.append(button("oc-btn oc-btn-small", "Apply", () => {
        applyLook(p);
        E.from = `Look: the "${p.name}" preset.`;
        $("#ve-look-note").textContent = E.from;
        $("#ve-preset-note").textContent = `Applied "${p.name}".`;
        changed();
      }));
      li.append(iconButton("oc-danger", "trash", `Delete the preset ${p.name}`, () => {
        if (!window.confirm(`Delete the preset "${p.name}"? It's gone from the PC too.`)) return;
        sendRequest({ type: "preset_delete", name: p.name });
        presetOps.push({ op: "delete", name: p.name, at: Date.now() });
        $("#ve-preset-note").textContent = `Deleting "${p.name}".`;
        renderPresets();
      }));
      ul.append(li);
    }
  }

  $("#ve-preset-save").addEventListener("click", () => {
    const name = (window.prompt("Save preset as", "") || "").trim().slice(0, 60);
    if (!name) return;
    const old = presetList().find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (old && !window.confirm(`Replace the preset "${old.name}"?`)) return;
    // Keep the PC's lane choices for a preset it already had; the phone's
    // own waveform picks stay on the phone.
    const look = { ...mixPayload(), audio: E.tracks.map((t, i) => ({
      enabled: t.enabled, solo: !!t.solo, volume: t.volume,
      hidden: old && Array.isArray(old.audio) && old.audio[i] ? !!old.audio[i].hidden : true })) };
    sendRequest({ type: "preset_save", name, look });
    presetOps.push({ op: "save", name, look, at: Date.now() });
    $("#ve-preset-note").textContent = `Saving "${name}". The PC has it in a few seconds.`;
    renderPresets();
  });

  /* ---- exporting ---- */

  // Mirrors export.py's sanitize_name, so the name shown is the file's.
  function safeStem(name) {
    return (name || "").replace(/[<>:"/\\|?*]/g, "_").replace(/[\x00-\x1f]/g, "_")
      .trim().split(/\s+/).join(" ").replace(/^[. ]+|[. ]+$/g, "").slice(0, 80);
  }

  function renderPath() {
    const stem = safeStem($("#ve-name").value);
    const finals = new Set((ST.doc || {}).finals || []);
    let text = stem ? `Saves to ${stage2Name()}/${stem}.mp4` : "It needs a name.";
    if (stem && finals.has(stem.toLowerCase())) {
      let n = 2;
      while (finals.has(`${stem} (${n})`.toLowerCase())) n++;
      text = `${stage2Name()} already has "${stem}". This one saves as "${stem} (${n})".`;
    }
    $("#ve-path").textContent = text;
    $("#ve-export").disabled = !stem;
  }

  function renderJobs() {
    const ul = $("#ve-jobs");
    ul.replaceChildren(...allJobs(E.id).slice(0, 6).map((j) => jobRow(j, true)));
  }

  $("#ve-name").addEventListener("input", () => { renderPath(); changed(); });

  /* ---- caption for Metricool ----
     The text plus the hashtag preset's tags is what posts: every network's
     caption and the YouTube Short's title (100 characters, so the count warns
     past that). Blank means not posted. Kept with the draft; a clip with no
     caption yet starts on the last preset used (the PC's hashtags list). */
  const CAPS = { cur: { text: "", preset: null }, pickDefault: false };
  const capPresets = () => ((ST.doc || {}).hashtags || {}).presets || [];
  const capMax = () => ((ST.doc || {}).hashtags || {}).yt_title_max || 100;

  function capNow() { return { text: CAPS.cur.text.trim(), preset: CAPS.cur.preset || null }; }

  function capFull() {
    const text = CAPS.cur.text.trim();
    if (!text) return "";
    const tags = (capPresets().find((p) => p.name === CAPS.cur.preset) || {}).tags || "";
    return tags && !text.endsWith(tags) ? `${text} ${tags}` : text;
  }

  function capRender() {
    const full = capFull();
    const n = full.replace(/\s+/g, " ").length;
    const over = n > capMax();
    const pv = $("#ve-cap-preview");
    pv.textContent = full || "No caption: this one won't be posted.";
    pv.classList.toggle("off", !full);
    const cnt = $("#ve-cap-count");
    cnt.textContent = full ? `${n}/${capMax()}` : "";
    cnt.classList.toggle("over", over);
    cnt.title = over ? "Past YouTube's title limit: the Short's title is cut to fit" : "";
  }

  function capFillPresets() {
    const sel = $("#ve-tags");
    const list = capPresets();
    if (CAPS.pickDefault && list.length) {
      const last = ((ST.doc || {}).hashtags || {}).last;
      CAPS.cur.preset = list.some((p) => p.name === last) ? last : list[0].name;
      CAPS.pickDefault = false;
    }
    sel.replaceChildren(new Option("No hashtags", ""), ...list.map((p) => new Option(p.name, p.name)));
    sel.value = list.some((p) => p.name === CAPS.cur.preset) ? CAPS.cur.preset : "";
    capRender();
  }

  function capOpen(c) {
    c = c && typeof c === "object" ? c : null;
    CAPS.cur = { text: String((c && c.text) || ""), preset: (c && c.preset) || null };
    CAPS.pickDefault = !c || (!c.text && !c.preset);
    $("#ve-caption").value = CAPS.cur.text;
    capFillPresets();
  }

  $("#ve-caption").addEventListener("input", () => {
    CAPS.cur.text = $("#ve-caption").value;
    CAPS.pickDefault = false;
    capRender();
    changed();
  });
  $("#ve-tags").addEventListener("change", () => {
    CAPS.cur.preset = $("#ve-tags").value || null;
    CAPS.pickDefault = false;
    capRender();
    changed();
  });
  $("#ve-name").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } });

  $("#ve-export").addEventListener("click", () => {
    const name = safeStem($("#ve-name").value);
    if (!name) return;
    if (E.outS - E.inS < 0.199) {           // 0.2 s is the shortest the handles allow
      toast("The trim is too short.");
      return;
    }
    if (!E.tracks.some((t) => t.enabled) && !window.confirm("Every track is muted. Export it silent?")) return;
    const id = `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const caption = capNow();
    sendRequest({ type: "export", id, clip: E.id, name, in: Math.round(E.inS * 1000) / 1000,
                  out: Math.round(E.outS * 1000) / 1000, look: mixPayload(), caption });
    E.touched = true;                       // keep this edit with the clip, for a redo
    saveDraft();
    renderJobs();
    $("#ve-next").hidden = !nextClip();
    toast(`Sent "${name}" to the PC.` + (caption.text ? " It posts to Metricool once it renders." : " No caption, so it won't be posted."),
          nextClip() ? { label: "Next clip", run: openNext } : null);
  });

  function nextClip() {
    const d = ST.doc;
    if (!d) return null;
    const flat = [];
    for (const g of d.groups || []) for (const id of g.clips) if (d.clips[id]) flat.push(id);
    const i = flat.indexOf(E.id);
    const order = i >= 0 ? [...flat.slice(i + 1), ...flat.slice(0, i)] : flat;
    const busy = new Set(allJobs().filter((j) => !["done", "failed", "cancelled"].includes(j.status)).map((j) => j.clip));
    return order.find((id) => !d.clips[id].done && d.clips[id].copy && d.clips[id].copy.status === "ready" && !busy.has(id)) || null;
  }

  function openNext() {
    const id = nextClip();
    if (id) openEditor(id);
  }
  $("#ve-next").addEventListener("click", openNext);

  /* ---- tabs ---- */

  const TAB_TITLES = { layout: "Layout", overlays: "Overlays", audio: "Audio", presets: "Presets", export: "Export" };
  const cleanTab = (t) => (t === "look" ? "layout" : TAB_TITLES[t] ? t : "layout");

  function openTab(tab) {
    tab = cleanTab(tab);
    E.tab = tab;
    if (tab !== "export") store.set("ve.tab", tab);
    $("#ve-panel").hidden = false;
    $("#ve-panel-title").textContent = TAB_TITLES[tab];
    for (const p of $$(".ve-pane")) p.hidden = p.dataset.pane !== tab;
    for (const b of $$(".ve-tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
    $("#ve-export-open").setAttribute("aria-pressed", String(tab === "export"));
    if (tab === "presets") renderPresets();
    if (tab === "export") { renderSummary(); renderPath(); renderJobs(); capFillPresets(); }
    paintRanges();
    requestAnimationFrame(layoutStage);
  }

  function closePanel() {
    $("#ve-panel").hidden = true;
    for (const b of $$(".ve-tabs button")) b.setAttribute("aria-selected", "false");
    $("#ve-export-open").setAttribute("aria-pressed", "false");
    requestAnimationFrame(layoutStage);
  }

  // Tapping the open tab folds the panel away, for a bigger preview.
  function setTab(tab) {
    if (E.tab === tab && !$("#ve-panel").hidden) return closePanel();
    openTab(tab);
  }
  for (const b of $$(".ve-tabs button")) b.addEventListener("click", () => setTab(b.dataset.tab));
  $("#ve-panel-close").addEventListener("click", closePanel);
  $("#ve-export-open").addEventListener("click", () => setTab("export"));

  /* ---- opening and leaving a clip ---- */

  const LINKS = new Map();
  async function link(path, fresh) {
    const hit = LINKS.get(path);
    if (!fresh && hit && Date.now() - hit.at < 3.5 * 3600e3) return hit.url;
    const r = await dbx.rpc("files/get_temporary_link", { path });
    LINKS.set(path, { url: r.link, at: Date.now() });
    return r.link;
  }

  function msg(text) {
    $("#ve-msg").hidden = !text;
    $("#ve-msg").textContent = text || "";
  }

  async function openEditor(id) {
    const d = ST.doc;
    const c = d && d.clips[id];
    if (!c || !c.copy || c.copy.status !== "ready") return;
    leaveEditor();
    clearTimeout(ST.timer);
    E.id = id;
    E.clip = c;
    E.copy = c.copy;
    E.open = true;
    E.loading = true;                       // what opening sets up isn't an edit
    E.touched = false;
    E.copyGone = false;
    show("#screen-vedit");
    A.renderSync();
    $("#ve-title").textContent = c.name;
    msg("Loading the clip");
    playState("loading");
    E.dur = E.copy.duration || c.duration;
    $("#ve-dur").textContent = fmtTime(E.dur, true);
    E.fps = c.fps || E.copy.fps || 60;
    E.srcW = c.width || 1920;
    E.srcH = c.height || 1080;
    E.view = store.get("ve.view", "out") === "src" ? "src" : "out";
    E.loop = store.get("ve.loop", true) !== false;
    $("#ve-loop").setAttribute("aria-pressed", String(E.loop));
    // Defaults, as the PC opens a clip: then the draft, or the last clip's look.
    Object.assign(E, { layout: "portrait", crops: {}, divider: 0.35, mainScale: 1, outH: 1920, blurBg: true, facecam: false,
      faceBox: { x: 0.05, y: 0.62, w: 0.28 }, watermark: { enabled: false, x: 0, y: 0, w: 1 }, wmTouched: false,
      inS: 0, outS: E.dur, zoom: 0, peaks: null, peakMax: [] });
    const waves = store.get("ve.waves", null);
    const micIdx = (d.tracks || []).findIndex((t) => t.obs_track === d.mic_obs_track);
    E.tracks = (c.audio || []).map((_, i) => ({
      enabled: true, volume: 1, solo: false, silent: !!((E.copy.tracks || [])[i] || {}).silent,
      wave: Array.isArray(waves) && waves.length === (c.audio || []).length ? !!waves[i] : i === micIdx,
    }));
    await loadWatermark();
    let draft = null;
    try { draft = await loadDraft(id); } catch { /* offline: start fresh */ }
    if (E.id !== id) return;
    const last = store.get("ve.lastLook", null);
    const presets = d.presets || [];
    if (draft && draft.look) {
      applyLook(draft.look);
      E.inS = clamp(Number(draft.in) || 0, 0, Math.max(0, E.dur - 0.2));
      E.outS = clamp(Number(draft.out) || E.dur, E.inS + 0.2, E.dur);
      E.from = "Look: where you left this clip.";
    } else if (last) {
      applyLook(last);
      E.from = "Look: from the last clip you edited here.";
    } else if (presets.length) {
      applyLook(presets[0]);
      E.from = `Look: the "${presets[0].name}" preset.`;
    } else {
      setLayout("portrait", true);
      syncLookControls();
      renderTracks();
      E.from = "";
    }
    $("#ve-name").value = draft && typeof draft.name === "string" && draft.name ? draft.name : c.name;
    capOpen(draft && draft.caption);
    syncLookControls();
    renderTracks();
    sizeTimeline();
    applyZoom(0);
    trimChanged();
    openTab(E.tab === "export" ? "layout" : cleanTab(E.tab));
    $("#ve-next").hidden = true;
    E.loading = false;
    layoutStage();

    const token = ++AE.token;
    try {
      vid.crossOrigin = "anonymous";
      vid.src = await link(`${E.copy.folder}/${E.copy.video}`);
      vid.load();
    } catch (e) {
      msg(`Couldn't load the video: ${errText(e)}`);
    }
    dbx.download(`${E.copy.folder}/${E.copy.peaks}`).then((r) => r.json()).then((p) => {
      if (token !== AE.token) return;
      E.peaks = p;
      E.peakMax = (p.tracks || []).map((t) => t.reduce((m, v) => (v > m ? v : m), 0) || 32768);
      E.tlDirty = true;
    }).catch(() => {});
    loadAudio(token).then(() => {
      if (token === AE.token) playState(vid.paused ? "play" : "pause");
    }).catch((e) => {
      if (token !== AE.token) return;
      playState("play");
      AE.ready = true;                     // play on without sound rather than not at all
      toast(`The audio didn't load (${errText(e)}). Playing without it.`);
    });
    cancelAnimationFrame(E.raf);
    E.raf = requestAnimationFrame(frame);
    schedule(EDIT_POLL_MS);
  }

  let linkRetry = 0;
  vid.addEventListener("loadeddata", () => { msg(""); E.dirty = true; });
  vid.addEventListener("error", async () => {
    if (!E.open || !vid.getAttribute("src")) return;
    // Dropbox's links last 4 hours; past that, get a fresh one and carry on.
    if (Date.now() - linkRetry > 30e3) {
      linkRetry = Date.now();
      const at = vid.currentTime;
      try {
        vid.src = await link(`${E.copy.folder}/${E.copy.video}`, true);
        vid.currentTime = at;
        return;
      } catch { /* fall through */ }
    }
    msg(E.copyGone ? "This clip was exported and its phone copy removed. Tap it in the list to edit it again."
                   : "The video didn't load. Go back and open the clip again.");
  });

  function leaveEditor() {
    if (!E.open) return;
    saveDraft();
    E.open = false;
    AE.token++;
    cancelAnimationFrame(E.raf);
    stopSources();
    clearInterval(AE.driftTimer);
    AE.buffers = [];
    AE.ready = false;
    vid.pause();
    vid.removeAttribute("src");
    vid.load();
  }

  function onStateWhileEditing() {
    settlePresets();
    if (!$("#ve-panel").hidden) {
      if (E.tab === "presets") renderPresets();
      if (E.tab === "export") { renderPath(); renderJobs(); }
    }
    const c = ST.doc && ST.doc.clips[E.id];
    // Exported: the PC deletes the phone copy right away. What's already loaded
    // keeps playing, and the edit can still be exported again (that renders
    // from the real clip, not the copy).
    if (c && c.done && (!c.copy || c.copy.status !== "ready") && !E.copyGone) {
      E.copyGone = true;
      toast("Exported. The PC removed this clip's phone copy. Tap the clip in the list to edit it again.");
    }
    if (c && c.copy && c.copy.status === "ready" && c.copy.stamp !== E.copy.stamp) {
      toast("The PC remade this clip's copy (the clip changed). Open it again to see the new one.");
      E.copy = { ...E.copy, stamp: c.copy.stamp };
    }
  }

  $("#ve-back").addEventListener("click", showList);

  window.addEventListener("resize", () => { if (E.open) { layoutStage(); E.tlDirty = true; } });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (E.open) {
        vid.pause();
        saveDraft();
      }
      return;
    }
    const cur = A.current();
    if (cur === "#screen-vlist" || cur === "#screen-vedit") tickPoll();
  });
  window.addEventListener("pagehide", () => { if (E.open) saveDraft(); });

  window.MSEDIT = {
    reset() {
      leaveEditor();
      ST.doc = null;
      sent = {};
      store.del("ve.sent");
    },
  };
  if (A.debug) window.__ve = { E, ST, AE, WM, mixPayload, applyLook, fetchState, renderList, openEditor, nextClip, sent: () => sent };
})();
