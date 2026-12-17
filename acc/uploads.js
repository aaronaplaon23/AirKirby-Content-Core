/* Uploads: finished vertical shorts made outside ACC (2026-12-16).

   Drop a finished short, pick its campaign, write the caption, and it
   schedules itself like a captioned export (posting.py): one Metricool post to
   Instagram trial reels + TikTok + YouTube Shorts. A campaign has its own
   daily slot: "RLCRAFT No Guide Challenge" takes the next open 10:00am, the
   rest take the next open 5:00pm. A campaign post also carries the campaign's
   Metricool tag, which is how it gets onto the campaign's dashboard there.

   The same file runs on Aaron's ACC and in the shorts editor's desk Editor
   (built from these static files). On the PC the file streams to
   /api/posting/upload (straight into TikTok Finals) and is then captioned
   with origin "upload". On the desk, acc-host.js sets window.ACC_UPLOAD_SHORT,
   which uploads to Dropbox and asks Aaron's PC to fetch and post it; the
   page's /api calls are answered from desk/state.json there. */

const UP = {
  data: null, timer: null, file: null, busy: false, progress: 0, html: {},
  form: { campaign: undefined, preset: undefined, text: "" },
};

const upEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const upDay = (d) => { const [y, m, dd] = d.split("-").map(Number); return new Date(y, m - 1, dd).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }); };
const upIsDesk = () => !!(S.config && S.config.desk);
const upStore = (k, v) => { try { if (v === undefined) return JSON.parse(localStorage.getItem("acc.up." + k)); localStorage.setItem("acc.up." + k, JSON.stringify(v)); } catch { return null; } };

function upMsg(text, ok) {
  const el = $("upError");
  el.textContent = text || "";
  el.hidden = !text;
  el.classList.toggle("ok", !!ok);
}

function upSet(id, html) {
  if (UP.html[id] === html) return;
  UP.html[id] = html;
  $(id).innerHTML = html;
}

async function loadUploads() {
  clearTimeout(UP.timer);
  let d;
  try {
    d = await api("/api/posting/uploads");
  } catch (e) {
    upMsg(e.message);
    return;
  }
  UP.data = d;
  upInitForm();
  upRender();
}

/* ---- the form ---- */

const upCampaign = (id) => (UP.data?.campaigns || []).find((c) => c.id === id) || null;
const upSlot = (cid) => (UP.data?.slots || []).find((s) => (s.campaign || null) === (cid || null)) || null;
const upTags = (name) => (UP.data?.presets || []).find((p) => p.name === name)?.tags || "";

function upInitForm() {
  const f = UP.form, d = UP.data;
  if (f.campaign === undefined) {
    // The last campaign picked here; the first time, the editor starts on the
    // campaign he's working on and Aaron on his daily 5:00pm line.
    const last = upStore("campaign");
    f.campaign = last !== null && (last === "" || upCampaign(last)) ? last || null
      : upIsDesk() ? (d.campaigns || [])[0]?.id || null : null;
    f.preset = upCampaign(f.campaign)?.preset ?? d.last ?? null;
  }
  const sel = $("upCampaign");
  const opts = [`<option value="">No campaign · daily 5:00pm</option>`,
    ...(d.campaigns || []).map((c) => `<option value="${upEsc(c.id)}">${upEsc(c.name)} · daily ${upEsc(upSlot(c.id)?.label || c.time)}</option>`)].join("");
  if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; }
  sel.value = f.campaign || "";
  const tags = $("upTags");
  const topts = [`<option value="">No hashtags</option>`,
    ...(d.presets || []).map((p) => `<option value="${upEsc(p.name)}">${upEsc(p.name)}</option>`)].join("");
  if (tags.dataset.opts !== topts) { tags.innerHTML = topts; tags.dataset.opts = topts; }
  tags.value = [...tags.options].some((o) => o.value === (f.preset || "")) ? f.preset || "" : "";
}

function upFull() {
  const text = UP.form.text.trim();
  if (!text) return "";
  const tags = upTags(UP.form.preset);
  return tags && !text.endsWith(tags) ? `${text} ${tags}` : text;
}

function upFormRender() {
  const d = UP.data || {};
  const full = upFull(), max = d.yt_title_max || 100;
  const n = full.replace(/\s+/g, " ").length;
  const cnt = $("upCount");
  cnt.textContent = full ? `${n} / ${max}` + (n > max ? " · YouTube cuts the title" : "") : "";
  cnt.classList.toggle("over", n > max);
  const pv = $("upPreview");
  pv.textContent = full || "Type a caption. It's every network's caption and the YouTube Short's title.";
  pv.classList.toggle("off", !full);

  const f = UP.file;
  $("upDropText").hidden = !!f;
  $("upFile").hidden = !f;
  if (f) {
    $("upFileName").textContent = f.name;
    $("upFileSize").textContent = fmtSize(f.size);
  }
  const slot = upSlot(UP.form.campaign);
  const camp = upCampaign(UP.form.campaign);
  $("upWhen").innerHTML = !d.connected && !upIsDesk() ? "Metricool isn't connected: it waits in TikTok Finals until you sign in."
    : slot?.next_open ? `Goes out <b>${upDay(slot.next_open)}, ${upEsc(slot.label)}</b>${camp ? ` · tagged <b>${upEsc(camp.tag || camp.name)}</b>` : ""}`
      : slot ? `Takes the next open ${upEsc(slot.label)}` : "";
  const go = $("upGo");
  go.disabled = UP.busy || !f || !full;
  go.textContent = UP.busy ? (UP.progress < 1 ? `Uploading · ${Math.round(UP.progress * 100)}%` : "Scheduling…") : "Upload and schedule";
  $("upBar").hidden = !UP.busy;
  $("upFill").style.width = `${Math.round(UP.progress * 100)}%`;
  for (const id of ["upCampaign", "upTags", "upText", "upPick"]) $(id).disabled = UP.busy;
}

function upPickFile(file) {
  if (!file) return;
  if (!/\.(mp4|mov|m4v)$/i.test(file.name)) { upMsg(`${file.name} isn't an MP4 or MOV.`); return; }
  if (file.size > 4 * 1024 ** 3) { upMsg(`${file.name} is over 4 GB. A short shouldn't be.`); return; }
  upMsg("");
  UP.file = file;
  upFormRender();
}

// Aaron's PC: stream the file into TikTok Finals (with progress), then caption it.
function upLocal(file, caption, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", `/api/posting/upload?name=${encodeURIComponent(file.name)}`);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onerror = () => reject(new Error("The upload didn't go through."));
    x.onload = async () => {
      let j = {};
      try { j = JSON.parse(x.responseText); } catch {}
      if (x.status >= 300) return reject(new Error(j.detail || x.statusText));
      onProgress(1);
      try {
        await post("/api/posting/caption", { name: j.name, ...caption, origin: "upload" });
        resolve(j);
      } catch (e) {
        reject(new Error(`It's in TikTok Finals as ${j.name}, but the caption didn't save (${e.message}). Add it on Finals.`));
      }
    };
    x.send(file);
  });
}

async function upGo() {
  const file = UP.file, text = UP.form.text.trim();
  if (!file || !text || UP.busy) return;
  const caption = { text, preset: UP.form.preset || null, campaign: UP.form.campaign || null };
  UP.busy = true;
  UP.progress = 0;
  upMsg("");
  upFormRender();
  try {
    const send = window.ACC_UPLOAD_SHORT || upLocal;
    await send(file, caption, (p) => { UP.progress = p; upFormRender(); });
    UP.file = null;
    UP.form.text = "";
    $("upText").value = "";
    upMsg(upIsDesk() ? "Uploaded. Aaron's PC picks it up and schedules it." : "Uploaded. It schedules in a few seconds.", true);
  } catch (e) {
    upMsg(e.message || String(e));
  } finally {
    UP.busy = false;
    upFormRender();
    loadUploads();
  }
}

/* ---- the page ---- */

// Where an editor upload is: 0 = in Dropbox, 1 = on this PC (into TikTok Finals),
// 2 = Metricool. -> [step, bad] (step 3 = all done), null for Aaron's own uploads.
function upStepOf(r) {
  if (!(r.incoming || r.origin === "desk")) return null;
  if (r.incoming) {
    if (r.status === "cloud" || r.status === "sent") return [0, false];
    return [1, r.status === "failed"];
  }
  if (r.status === "scheduled") return [3, false];
  if (r.status === "replaced") return null;
  return [2, r.status === "failed" || !!r.error];
}

function upSteps(r) {
  const st = upStepOf(r);
  if (!st) return "";
  const [at, bad] = st;
  const names = ["In Dropbox", upIsDesk() ? "On Aaron's PC" : "On this PC", "Scheduled on Metricool"];
  return `<div class="up-steps">${names.map((n, i) =>
    `${i ? '<span class="up-arrow">›</span>' : ""}<span class="up-step ${i < at ? "done" : i === at ? (bad ? "bad" : "now") : ""}">${n}</span>`).join("")}</div>`;
}

function upCloudText() {
  const s = UP.data?.sync || {};
  if (!s.worker) return "In Dropbox. The Clip Catcher worker isn't running, so it waits there until it starts";
  if (s.stalled) return "In Dropbox. This PC's Dropbox app isn't syncing; the worker reads it straight from Dropbox within a minute";
  return "In Dropbox. The PC picks it up in a few seconds";
}

function upStateOf(r) {
  // -> [class, text, actions]
  if (r.incoming) {
    if (r.status === "cloud") return ["wait", upCloudText(), ""];
    if (r.status === "failed") return ["bad", `Didn't reach TikTok Finals: ${upEsc(r.error || "unknown error")}`,
      `<button class="btn ghost small" data-up-hide="${upEsc(r.id)}">Dismiss</button>
       <button class="btn primary small" data-up-iretry="${upEsc(r.id)}">Retry</button>`];
    if (r.status === "sent") return ["wait", "Uploaded. Waiting for Aaron's PC", ""];
    if (r.status === "downloading") return ["wait", `Aaron's PC is getting it · ${Math.round((r.progress || 0) * 100)}%`, ""];
    return ["wait", "Waiting for Aaron's PC", ""];
  }
  if (r.status === "ready" || r.status === "scheduling")
    return [r.error ? "bad" : "wait", r.error ? `Waiting to post: ${upEsc(r.error)}` : "Posting to Metricool…", ""];
  if (r.status === "failed") return ["bad", `Didn't post: ${upEsc(r.error || "unknown error")}`,
    `<button class="btn primary small" data-up-retry="${upEsc(r.id)}">Retry</button>`];
  if (r.status === "scheduled") {
    const gone = r.pending === false;
    return [gone ? "none" : "", gone ? `Was set for ${upDay(r.day)}, ${upEsc(r.label)} (posted, or deleted in Metricool)`
      : `Scheduled for ${upDay(r.day)}, ${upEsc(r.label)}`,
      !upIsDesk() && r.planner_url && !gone ? `<a class="btn ghost small" href="${upEsc(r.planner_url)}" target="_blank" rel="noopener">Open in Metricool</a>` : ""];
  }
  if (r.status === "replaced") return ["none", "Replaced by a newer upload of the same file", ""];
  return ["none", upEsc(r.status), ""];
}

function upRender() {
  const d = UP.data;
  if (!d || $("screen-uploads").hidden) return;
  const desk = upIsDesk();

  $("upConnect").hidden = d.connected || desk;
  // Dropbox sync on this PC (desk_edit.py checks it): the 2026-12-16 stall hid an editor upload for 3 hours
  const sy = d.sync || {};
  const syncBad = !desk && (sy.stalled || (sy.checked_at && !sy.worker));
  $("upSync").hidden = !syncBad;
  if (syncBad) {
    const since = sy.since ? new Date(sy.since).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    $("upSyncText").textContent = sy.stalled
      ? `Dropbox on this PC stopped syncing${since ? ` around ${since}` : ""}. The editor's uploads still come through (read straight from Dropbox), but phone marks and other synced files wait until it's restarted.`
      : "The Clip Catcher worker hasn't checked in for a few minutes, so the editor's uploads wait in Dropbox until it runs again.";
    $("upSyncBtn").hidden = !sy.stalled;
  }
  if (!desk) $("upConnectText").textContent = d.warning || "Metricool isn't connected, so uploads wait in TikTok Finals until you sign in.";
  upMsg($("upError").classList.contains("ok") ? $("upError").textContent : d.calendar_error ? "Couldn't read Metricool's calendar: " + d.calendar_error : "",
    $("upError").classList.contains("ok"));

  // the days ahead on the picked campaign's slot only (RLCRAFT: 10:00am, none: 5:00pm)
  const slots = (d.slots || []).filter((s) => (s.campaign || null) === (UP.form.campaign || null));
  upSet("upSlots", slots.map((s) => `
    <div class="dl-list-head">
      <h2>Next ${upEsc(s.label)} posts</h2>
      <span class="up-chip${s.campaign ? " camp" : ""}">${upEsc(s.name)}</span>
      ${s.tag && !desk ? `<span class="dim dl-folder" title="Metricool's connector can't add a post to a Campaign Dashboard, so ACC tags it. In Metricool: Planning > List, filter by this tag, select the posts, Bulk actions > Add to campaign dashboard.">tagged "${upEsc(s.tag)}" in Metricool</span>` : ""}
    </div>
    <div class="fn-days">${s.upcoming.map((u) => {
      const full = u.posts.length > 0, isNext = !full && u.day === s.next_open;
      const late = !full && s.first && u.day < s.first;           // that slot has passed
      return `<div class="fn-day${full ? " full" : " open"}${isNext ? " next" : ""}${late ? " late" : ""}">
        <div class="fn-day-date">${upDay(u.day)}</div>
        <div class="fn-day-text">${full ? upEsc(u.posts[0].text) : isNext ? "Next open" : late ? "Too late" : "Open"}</div>
      </div>`;
    }).join("")}</div>`).join(""));

  // the uploads: still on their way in first, then what posting.py has
  const rows = [...(d.incoming || []).map((r) => ({ ...r, incoming: true })), ...(d.posts || [])];
  let failed = 0, working = false;
  upSet("upList", rows.length ? rows.map((r) => {
    const [cls, state, acts] = upStateOf(r);
    if (cls === "bad") failed++;
    if (cls === "wait") working = true;
    const camp = upCampaign(r.campaign);
    const who = r.incoming || r.origin === "desk" ? (desk ? "" : "Editor") : (desk ? "Aaron" : "");
    return `
      <div class="fn-row">
        <div class="fn-main">
          <div class="fn-name">${upEsc(r.name)}
            ${camp ? `<span class="up-chip camp">${upEsc(camp.name)}</span>` : ""}
            ${who ? `<span class="up-chip">${who}</span>` : ""}</div>
          ${r.caption && typeof r.caption === "string" ? `<div class="fn-sub" title="${upEsc(r.caption)}">${upEsc(r.caption)}</div>` : ""}
          <div class="fn-state ${cls}">${state}</div>
          ${upSteps(r)}
        </div>
        ${r.size ? `<span class="dim fn-size">${fmtSize(r.size)}</span>` : ""}
        <div class="fn-actions">${acts}</div>
      </div>`;
  }).join("") : `<div class="dim fn-empty">Nothing uploaded yet. Drop a finished short above.</div>`);

  upFormRender();
  if ($("navUploadsMeta")) setNavMeta("navUploadsMeta", failed ? `${failed} failed` : syncBad ? (sy.stalled ? "Dropbox stuck" : "Worker off") : "",
    failed || syncBad ? "bad" : "");
  if (working) UP.timer = setTimeout(loadUploads, desk ? 5000 : 4000);
}

async function upAct(path, body) {
  try {
    await post(path, body);
  } catch (e) {
    upMsg(e.message);
  }
  loadUploads();
}

/* ---- wiring ---- */

$("upPick").addEventListener("change", (e) => { upPickFile(e.target.files[0]); e.target.value = ""; });
$("upClear").addEventListener("click", (e) => { e.preventDefault(); UP.file = null; upFormRender(); });
$("upCampaign").addEventListener("change", (e) => {
  UP.form.campaign = e.target.value || null;
  upStore("campaign", UP.form.campaign || "");
  // A campaign brings its hashtags; back to no campaign, the last daily preset.
  UP.form.preset = upCampaign(UP.form.campaign)?.preset ?? UP.data?.last ?? null;
  upInitForm();
  UP.html.upSlots = null;
  upRender();
});
$("upTags").addEventListener("change", (e) => { UP.form.preset = e.target.value || null; upFormRender(); });
$("upText").addEventListener("input", (e) => { UP.form.text = e.target.value; upFormRender(); });
$("upGo").addEventListener("click", upGo);
$("upRefresh").addEventListener("click", loadUploads);
$("upConnectBtn").addEventListener("click", () => openSettings());
$("upSyncBtn").addEventListener("click", async () => {
  const b = $("upSyncBtn");
  b.disabled = true;
  b.textContent = "Restarting…";
  try {
    await post("/api/dropbox/restart", {});
    upMsg("Dropbox restarted. It takes a minute or two to catch up; this note goes away once it has.", true);
  } catch (e) {
    upMsg(e.message);
  }
  b.disabled = false;
  b.textContent = "Restart Dropbox";
  loadUploads();
});

const upDrop = $("upDrop");
upDrop.addEventListener("dragover", (e) => {
  if (UP.busy || ![...e.dataTransfer.types].includes("Files")) return;
  e.preventDefault();
  e.stopPropagation();
  upDrop.classList.add("over");
});
upDrop.addEventListener("dragleave", (e) => { if (!upDrop.contains(e.relatedTarget)) upDrop.classList.remove("over"); });
upDrop.addEventListener("drop", (e) => {
  if (![...e.dataTransfer.types].includes("Files")) return;
  e.preventDefault();
  e.stopPropagation();
  upDrop.classList.remove("over");
  if (!UP.busy) upPickFile(e.dataTransfer.files[0]);
});

$("screen-uploads").addEventListener("click", (e) => {
  const el = (sel) => e.target.closest(sel);
  let b;
  if ((b = el("[data-up-retry]"))) upAct("/api/posting/retry", { id: b.dataset.upRetry });
  else if ((b = el("[data-up-iretry]"))) upAct("/api/posting/incoming/retry", { id: b.dataset.upIretry });
  else if ((b = el("[data-up-hide]"))) upAct("/api/posting/incoming/hide", { id: b.dataset.upHide });
});

window.addEventListener("beforeunload", (e) => {
  if (UP.busy) { e.preventDefault(); e.returnValue = ""; }
});
