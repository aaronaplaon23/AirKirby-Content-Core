/* Finals: what's in TikTok Finals, and how each one stands with Metricool.

   Since 2026-12-16 a captioned vertical posts by itself (posting.py, on the
   Clip Catcher worker): the next open 5:00pm, Instagram trial reel + TikTok +
   YouTube Short in one Metricool post, then into Archieve. This page is for
   looking and fixing: the 5:00pm days ahead (read live from Metricool, so a
   post deleted there frees its day), a caption for a final that has none
   (older finals, ones from outside), a new day or caption for a scheduled
   post, and a retry for one that failed. Deleting a post happens in
   Metricool: its MCP has no delete.

   A preview <video> keeps the final open on the server while Chrome downloads
   it, which blocks the move to Archieve, so previews are emptied before
   they're taken off the page (fnStopVideos). */

const FN = { timer: null, data: null, playing: null, busy: new Set(), html: {}, edit: null, move: null };

const fnEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fnWhen = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
// "2026-12-17" -> "Thu, Dec 17" (a plain date: no time zone shift)
const fnDay = (d) => { const [y, m, dd] = d.split("-").map(Number); return new Date(y, m - 1, dd).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }); };

function fnMsg(id, text) {
  $(id).textContent = text || "";
  $(id).hidden = !text;
}

function fnSet(id, html) {
  if (FN.html[id] === html) return;
  FN.html[id] = html;
  fnStopVideos($(id));
  $(id).innerHTML = html;
}

function fnStopVideos(root) {
  root.querySelectorAll("video").forEach((v) => {
    v.pause();
    v.removeAttribute("src");
    v.load();
  });
}

async function loadFinals() {
  clearTimeout(FN.timer);
  let d;
  try {
    d = await api("/api/posting");
  } catch (e) {
    fnMsg("fnError", e.message);
    return;
  }
  FN.data = d;
  fnRender();
}

/* ---- the caption editor (a final with none, or a scheduled post) ---- */

const fnSlotOf = (cid) => (FN.data?.slots || []).find((s) => (s.campaign || null) === (cid || null)) || null;

function fnTags(name) { return (FN.data?.presets || []).find((p) => p.name === name)?.tags || ""; }

function fnFull(text, preset) {
  text = text.trim();
  if (!text) return "";
  const tags = fnTags(preset);
  return tags && !text.endsWith(tags) ? `${text} ${tags}` : text;
}

function fnEditor(key, text, preset, saveLabel, withCampaign) {
  const presets = FN.data?.presets || [];
  const opts = [`<option value="">No hashtags</option>`, ...presets.map((p) =>
    `<option value="${fnEsc(p.name)}"${p.name === preset ? " selected" : ""}>${fnEsc(p.name)}</option>`)].join("");
  // A final with no caption yet can join a campaign (its own daily slot, e.g. RLCRAFT at 10:00am).
  const camps = withCampaign ? FN.data?.campaigns || [] : [];
  const copts = camps.length ? `<select data-ed-camp title="A campaign posts on its own daily slot">
      <option value="">No campaign · 5:00pm</option>
      ${camps.map((c) => `<option value="${fnEsc(c.id)}">${fnEsc(c.name)} · ${fnEsc(fnSlotOf(c.id)?.label || c.time)}</option>`).join("")}</select>` : "";
  return `
    <div class="fn-edit" data-editor="${fnEsc(key)}">
      <div class="fn-edit-head"><span>Caption</span>${copts}<select data-ed-tags>${opts}</select></div>
      <textarea data-ed-text spellcheck="true" placeholder="What it says on every network (and the YouTube title)">${fnEsc(text)}</textarea>
      <div class="fn-edit-foot">
        <span class="fn-edit-prev" data-ed-prev></span>
        <span class="fn-edit-count" data-ed-count></span>
        <button class="btn ghost small" data-ed-cancel>Cancel</button>
        <button class="btn primary small" data-ed-save>${saveLabel}</button>
      </div>
    </div>`;
}

function fnEditorSync(box) {
  if (!box) return;
  const full = fnFull(box.querySelector("[data-ed-text]").value, box.querySelector("[data-ed-tags]").value);
  const n = full.replace(/\s+/g, " ").length, max = FN.data?.yt_title_max || 100;
  box.querySelector("[data-ed-prev]").textContent = full || "Type a caption.";
  const cnt = box.querySelector("[data-ed-count]");
  cnt.textContent = full ? `${n} / ${max}` + (n > max ? " · YouTube cuts the title" : "") : "";
  cnt.classList.toggle("over", n > max);
}

/* ---- the page ---- */

function fnRender() {
  const d = FN.data;
  if (!d || $("screen-finals").hidden) return;
  const f = d.finals || {};

  // Metricool sign-in
  fnMsg("fnError", d.calendar_error ? "Couldn't read Metricool's calendar: " + d.calendar_error : "");
  $("fnConnect").hidden = d.connected;
  $("fnConnectText").textContent = d.warning || "Metricool isn't connected, so captioned finals wait here until you sign in.";

  // the 5:00pm days ahead
  const calOk = d.connected && !d.calendar_error;
  const next = calOk ? d.next_open : null;
  $("fnCalNote").textContent = d.connected ? "from Metricool" : "";
  fnSet("fnDays", calOk ? d.upcoming.map((u) => {
    const full = u.posts.length > 0, isNext = !full && u.day === next;
    return `<div class="fn-day${full ? " full" : " open"}${isNext ? " next" : ""}">
      <div class="fn-day-date">${fnDay(u.day)}</div>
      <div class="fn-day-text">${full ? fnEsc(u.posts[0].text) : isNext ? "Next open" : "Open"}</div>
    </div>`;
  }).join("") : "");
  const start = d.settings?.start_from || "";
  if (document.activeElement !== $("fnStart")) $("fnStart").value = start;
  $("fnStartClear").hidden = !start;

  // each final in TikTok Finals, with its newest posting record
  const posts = d.posts || [];
  const recOf = (file) => posts.filter((p) => p.name === file.name)
    .sort((a, b) => (b.added_at || "").localeCompare(a.added_at || ""))[0] || null;
  let needCaption = 0, working = false;
  const rows = (f.files || []).map((file) => {
    const r = recOf(file);
    const key = "f:" + file.name;
    let state, cls = "", acts = "";
    if (!r) {
      needCaption++;
      cls = "none";
      state = "No caption, so it won't post";
      acts = `<button class="btn primary small" data-caption="${fnEsc(file.name)}">Add caption</button>`;
    } else if (r.status === "replaced") {
      cls = "none";
      state = "Replaced by a newer export of this clip";
    } else if (r.status === "ready" || r.status === "scheduling") {
      working = true;
      cls = r.error ? "bad" : "wait";
      state = r.error ? `Waiting to post: ${fnEsc(r.error)}` : "Posting to Metricool…";
    } else if (r.status === "failed") {
      cls = "bad";
      state = `Didn't post: ${fnEsc(r.error || "unknown error")}`;
      acts = `<button class="btn ghost small" data-caption="${fnEsc(file.name)}">New caption</button>
              <button class="btn primary small" data-retry="${fnEsc(r.id)}">Retry</button>`;
    } else if (r.status === "scheduled") {
      working = working || !!r.archive_pending;
      const camp = (d.campaigns || []).find((c) => c.id === r.campaign);
      state = `Scheduled for ${fnDay(r.day)}, ${fnEsc(r.label || "5:00pm")}${camp ? ` (${fnEsc(camp.name)})` : ""} · moves to Archieve once nothing has it open`;
    } else {
      state = fnEsc(r.status);
    }
    const busy = FN.busy.has(key) || (r && FN.busy.has("r:" + r.id));
    // Instagram turns down anything over its bitrate limit, and only when the post goes out.
    const warn = file.too_high && r?.status !== "replaced"
      ? `<div class="fn-warn">${file.mbps} Mbps: Instagram won't take over ${d.ig_max_mbps || 25}, so it would fail there. Re-export it under ${d.ig_max_mbps || 25} Mbps (ACC's exports already are).</div>` : "";
    return `
      <div class="fn-row${r?.status === "replaced" ? " replaced" : ""}">
        <button class="fn-play" data-play="${fnEsc(file.name)}" title="${FN.playing === file.name ? "Close the preview" : "Play it"}" aria-label="Play ${fnEsc(file.name)}">
          ${FN.playing === file.name
            ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"></path></svg>`
            : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4v16l13-8z"></path></svg>`}
        </button>
        <div class="fn-main">
          <div class="fn-name" title="${fnEsc(file.path)}">${fnEsc(file.name)}</div>
          <div class="fn-state ${cls}">${state}</div>
          ${warn}
        </div>
        <span class="dim fn-size">${fmtSize(file.size)}</span>
        <span class="dim fn-when">${fnWhen(file.mtime)}</span>
        <div class="fn-actions">${busy ? `<span class="dim">Working…</span>` : acts}</div>
      </div>
      ${FN.edit === key ? fnEditor(key, "", d.last ?? (d.presets || [])[0]?.name ?? "", "Post it", true) : ""}
      ${FN.playing === file.name ? `<div class="fn-preview"><video src="/api/media?path=${encodeURIComponent(file.path)}" controls autoplay playsinline></video></div>` : ""}`;
  });
  $("fnFolder").textContent = f.folder || "";
  $("fnArchive").textContent = `Open ${(f.archive || "Archieve").split(/[\\/]/).pop()}${f.archive_count ? ` (${f.archive_count})` : ""}`;
  $("fnCount").textContent = needCaption ? `${needCaption} need a caption` : "";
  fnSet("fnList", rows.length ? rows.join("")
    : `<div class="dim fn-empty">Nothing in TikTok Finals. Captioned exports post and move to Archieve by themselves.</div>`);

  // scheduled posts from today on (ones gone from Metricool drop off)
  const today = d.upcoming?.[0]?.day || "";
  const sched = posts.filter((p) => p.status === "scheduled" && p.day >= today && p.pending !== false)
    .sort((a, b) => a.day.localeCompare(b.day));
  $("fnSchedHead").hidden = !sched.length;
  fnSet("fnSched", sched.map((p) => {
    const key = "s:" + p.id, busy = FN.busy.has(key);
    const openDays = fnSlotOf(p.campaign)?.open_days || (p.campaign ? [] : d.open_days || []);
    const off = p.label && p.label !== "5:00pm";
    return `
      <div class="fn-row">
        <span class="fn-badge"${off ? ` title="${fnEsc(p.label)} slot"` : ""}>${fnDay(p.day)}${off ? `<br><small>${fnEsc(p.label)}</small>` : ""}</span>
        <div class="fn-main">
          <div class="fn-cap">${fnEsc(p.caption)}</div>
          <div class="fn-sub">${fnEsc(p.name)}</div>
        </div>
        <div class="fn-actions">${busy ? `<span class="dim">Working…</span>` : `
          ${p.planner_url ? `<a class="btn ghost small" href="${fnEsc(p.planner_url)}" target="_blank" rel="noopener">Open in Metricool</a>` : ""}
          <button class="btn ghost small" data-move="${fnEsc(p.id)}">Change date</button>
          <button class="btn ghost small" data-editcap="${fnEsc(p.id)}">Edit caption</button>`}
        </div>
      </div>
      ${FN.move === p.id ? `<div class="fn-move">Move to
          <select data-move-day>${openDays.map((dd) => `<option value="${dd}">${fnDay(dd)}</option>`).join("")}</select>
          <button class="btn ghost small" data-move-cancel>Cancel</button>
          <button class="btn primary small" data-move-save="${fnEsc(p.id)}"${openDays.length ? "" : " disabled"}>Move</button></div>` : ""}
      ${FN.edit === key ? fnEditor(key, p.text || p.caption, p.preset || "", "Save caption") : ""}`;
  }).join(""));

  // the old Posted flow's recent moves, still undoable for a week
  const moved = f.moved || [];
  $("fnMovedHead").hidden = !moved.length;
  fnSet("fnMoved", moved.map((m) => `
    <div class="fn-row moved">
      <span class="fn-moved-dot" aria-hidden="true"></span>
      <div class="fn-main"><div class="fn-name">${fnEsc(m.name)}${m.archived_name !== m.name ? ` <span class="dim">(saved as ${fnEsc(m.archived_name)})</span>` : ""}</div></div>
      <span class="dim fn-when">Moved ${fnWhen(m.moved_at)}</span>
      <div class="fn-actions"><button class="btn ghost small" data-restore="${fnEsc(m.archived_name)}" title="Move it back into TikTok Finals">Undo</button></div>
    </div>`).join(""));

  $("screen-finals").querySelectorAll("[data-editor]").forEach(fnEditorSync);
  setNavMeta("navFinalsMeta", needCaption ? `${needCaption} need a caption` : "");
  // Keep watching while something is on its way to Metricool or Archieve.
  if (working) FN.timer = setTimeout(loadFinals, 10000);
}

async function fnDo(path, body, key) {
  fnMsg("fnError");
  FN.busy.add(key);
  fnRender();
  try {
    FN.data = await post(path, body);
    return true;
  } catch (e) {
    fnMsg("fnError", e.message);
    return false;
  } finally {
    FN.busy.delete(key);
    fnRender();
  }
}

$("screen-finals").addEventListener("input", (e) => {
  if (e.target.matches("[data-ed-text]")) fnEditorSync(e.target.closest("[data-editor]"));
});
$("screen-finals").addEventListener("change", (e) => {
  if (e.target.matches("[data-ed-camp]")) {           // a campaign brings its hashtags
    const box = e.target.closest("[data-editor]");
    const c = (FN.data?.campaigns || []).find((x) => x.id === e.target.value);
    const tags = box.querySelector("[data-ed-tags]");
    const want = c ? c.preset : FN.data?.last;
    if (want && [...tags.options].some((o) => o.value === want)) tags.value = want;
  }
  if (e.target.matches("[data-ed-tags], [data-ed-camp]")) fnEditorSync(e.target.closest("[data-editor]"));
});

$("screen-finals").addEventListener("click", async (e) => {
  const b = (sel) => e.target.closest(sel);
  let el;
  if ((el = b("[data-play]"))) {
    FN.playing = FN.playing === el.dataset.play ? null : el.dataset.play;
    fnRender();
  } else if ((el = b("[data-caption]"))) {
    FN.edit = "f:" + el.dataset.caption;
    FN.move = null;
    fnRender();
    $("screen-finals").querySelector("[data-editor] textarea")?.focus();
  } else if ((el = b("[data-editcap]"))) {
    FN.edit = "s:" + el.dataset.editcap;
    FN.move = null;
    fnRender();
    $("screen-finals").querySelector("[data-editor] textarea")?.focus();
  } else if ((el = b("[data-move]"))) {
    FN.move = FN.move === el.dataset.move ? null : el.dataset.move;
    FN.edit = null;
    fnRender();
  } else if (b("[data-ed-cancel]") || b("[data-move-cancel]")) {
    FN.edit = FN.move = null;
    fnRender();
  } else if ((el = b("[data-ed-save]"))) {
    const box = el.closest("[data-editor]"), key = box.dataset.editor;
    const text = box.querySelector("[data-ed-text]").value, preset = box.querySelector("[data-ed-tags]").value || null;
    const campaign = box.querySelector("[data-ed-camp]")?.value || null;
    if (!text.trim()) { fnMsg("fnError", "Type a caption first."); return; }
    const ok = key.startsWith("f:")
      ? await fnDo("/api/posting/caption", { name: key.slice(2), text, preset, campaign }, key)
      : await fnDo("/api/posting/edit", { id: key.slice(2), text, preset }, key);
    if (ok) { FN.edit = null; fnRender(); }
  } else if ((el = b("[data-move-save]"))) {
    const day = el.closest(".fn-move").querySelector("[data-move-day]").value;
    const id = el.dataset.moveSave;
    if (await fnDo("/api/posting/move", { id, day }, "s:" + id)) { FN.move = null; fnRender(); }
  } else if ((el = b("[data-retry]"))) {
    fnDo("/api/posting/retry", { id: el.dataset.retry }, "r:" + el.dataset.retry);
  } else if ((el = b("[data-restore]"))) {
    try { await post("/api/finals/restore", { archived_name: el.dataset.restore }); } catch (err) { fnMsg("fnError", err.message); }
    loadFinals();
  }
});

$("fnStart").addEventListener("change", () => fnDo("/api/posting/start-from", { day: $("fnStart").value || null }, "start"));
$("fnStartClear").addEventListener("click", () => fnDo("/api/posting/start-from", { day: null }, "start"));
$("fnConnectBtn").addEventListener("click", () => openSettings());
$("fnRefresh").addEventListener("click", loadFinals);
$("fnArchive").addEventListener("click", () => post("/api/finals/open-archive", {}).catch((e) => fnMsg("fnError", e.message)));
