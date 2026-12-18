/* Storage: Clip Catcher's due dates and deletions (phase 1 of
   clip-catcher-spec.md), in the menu as Storage (screen-home). The Recordings
   screen (recordings.js) reuses its actions and row helpers.

   Every recording since tracked_since, sorted by what's due. Tiers since
   2026-11-16: the raw deletes itself once the compressed copy, the YouTube
   upload and the Dropbox audio check out (the worker's drop_raw, no click).
   Then Keep (compressed copy to Dropbox for good), Archive (the video goes, the
   audio and YouTube stay; offered at day 90 through Review), or Delete
   (Recordings, everything). The server runs every safety check again at the
   moment of confirming. Recordings from before tracked_since are listed but
   never offered for deletion; Aaron clears those himself. */

const HM = { timer: 0, data: null, review: null, folds: {}, editing: false };

const HM_SECTION_FOLDED = new Set(["archived", "gone"]);

function hmSize(bytes) {
  const tb = bytes / 1024 ** 4, gb = bytes / 1024 ** 3, mb = bytes / 1024 ** 2;
  if (tb >= 1) return tb.toFixed(2) + " TB";
  if (gb >= 100) return gb.toFixed(0) + " GB";
  if (gb >= 1) return gb.toFixed(1) + " GB";
  return bytes && mb < 1 ? "<1 MB" : mb.toFixed(0) + " MB";
}
// The recordings drive (P: for Aaron), as the server reports it.
function hmDrive() { return HM.data?.drive || "P:"; }
function hmShort(iso) {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
function hmDay(iso) {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}
function hmWhen(iso) {
  const d = new Date(iso);
  return hmDay(iso) + ", " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}
// Recordings runs the same actions (Keep, Archive, Rename...), so what they
// say goes to whichever of the two screens is open, and so does the reload.
function hmError(msg) {
  const box = $("screen-recordings").hidden ? $("homeError") : $("recError");
  box.textContent = msg || "";
  box.hidden = !msg;
}
function hmOk(msg) {
  const box = $("screen-recordings").hidden ? $("homeOk") : $("recOk");
  box.textContent = msg || "";
  box.hidden = !msg;
}
function hmRefresh() {
  if (!$("screen-recordings").hidden) loadRecordings();
  else loadHome();
}
// Like post(), but keeps the HTTP status: 409 means "allowed once you confirm".
async function hmPost(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body) });
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const e = new Error((data && typeof data.detail === "string" && data.detail) || r.statusText);
    e.status = r.status;
    throw e;
  }
  return data;
}

async function loadHome() {
  clearTimeout(HM.timer);
  if (HM.editing) return hmSchedule();       // don't wipe a title being typed
  const body = $("homeBody");
  if (!HM.data) body.innerHTML = `<div class="empty">Loading…</div>`;
  let data;
  try {
    data = await api("/api/catcher/home");
  } catch (e) {
    hmError("Couldn't read the recordings: " + e.message);
    if (!HM.data) body.innerHTML = "";
    return hmSchedule();
  }
  hmError("");
  HM.data = data;
  if (!HM.editing) hmRender(data);
  hmSchedule();
}
// A new recording shows up without a click; while something is recording or
// compressing, the page follows it every few seconds.
function hmSchedule() {
  clearTimeout(HM.timer);
  if ($("screen-home").hidden) return;
  const busy = HM.data?.sections.some((s) => s.key === "progress" && (s.rows.length || s.live.length));
  HM.timer = setTimeout(loadHome, busy ? 5000 : 60000);
}
function hmMinutes(sec) {
  const m = Math.max(1, Math.round(sec / 60));
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

function hmRender(data) {
  hmSpace(data.space, data.settings);

  const note = $("homeNote");
  note.hidden = data.pipeline;
  if (!data.pipeline) {
    note.textContent = "Compressing, YouTube uploads and the Dropbox audio backup come in the next " +
      "build. Until then they show as not done here, and nothing can be deleted." +
      (data.next_due ? ` The first raw file is due ${hmShort(data.next_due)}.` : "");
  }

  const review = $("homeReview");
  review.disabled = !data.review_count;
  review.textContent = data.review_count ? `Review archiving (${data.review_count})` : "Review archiving";
  review.title = data.review_count ? "" : `Nothing is past day ${data.settings.compressed_days} yet`;

  const body = $("homeBody");
  body.innerHTML = "";
  const any = data.sections.some((s) => s.rows.length || s.live.length);
  if (!any) {
    body.append(phoneEl("div", "empty",
      `Nothing recorded since ${hmDay(data.settings.tracked_since + "T00:00")} yet. ` +
      "Your next stream or recording shows up here once OBS finishes the file."));
  }
  for (const sec of data.sections) {
    if (sec.rows.length || sec.live.length) body.append(hmSection(sec));
  }
  const old = hmUntracked(data.untracked, data.settings);
  if (old) body.append(old);
}

/* ---------- P: space ---------- */
const HM_SPACE = [
  ["raw", "raw", "Raw files since"],
  ["compressed", "comp", "Compressed copies"],
  ["backlog", "backlog", "Not tracked (older)"],
  ["other", "other", "Everything else"],
];

function hmSpace(sp, settings) {
  const box = $("homeSpace");
  box.innerHTML = "";
  if (!sp) {
    box.append(phoneEl("div", "error", "Can't read the recordings drive. Is it connected?"));
    return;
  }
  // Recordings the worker won't compress (so can't upload) until there's room.
  // Can happen over the warning line too: a long stream needs its copy on top of it.
  const stuck = sp.stuck || [];
  const card = phoneEl("div", "panel cc-space" + (sp.low || stuck.length ? " low" : ""));
  const head = phoneEl("div", "cc-space-head");
  const title = phoneEl("div", "cc-space-title");
  title.append(phoneEl("b", "", `${sp.drive} ${hmSize(sp.free)} free`), ` of ${hmSize(sp.total)}`);
  head.append(title);
  if (stuck.length) head.append(phoneEl("span", "pc-badge bad", "Uploads stuck"));
  else if (sp.low) head.append(phoneEl("span", "pc-badge bad", "Low on space"));
  card.append(head);

  const bar = phoneEl("div", "cc-bar");
  const legend = phoneEl("div", "cc-legend");
  const since = hmShort(settings.tracked_since + "T00:00");
  for (const [key, cls, label] of HM_SPACE) {
    const text = key === "raw" ? `${label} ${since}` : label;
    const seg = phoneEl("div", `cc-seg ${cls}`);
    seg.style.width = `${(sp[key] / sp.total) * 100}%`;
    seg.title = `${text}: ${hmSize(sp[key])}`;
    bar.append(seg);
    const item = phoneEl("span", "cc-key");
    item.append(phoneEl("i", `cc-dot ${cls}`), `${text} `, phoneEl("b", "", hmSize(sp[key])));
    legend.append(item);
  }
  const free = phoneEl("span", "cc-key");
  free.append(phoneEl("i", "cc-dot free"), "Free ", phoneEl("b", "", hmSize(sp.free)));
  legend.append(free);
  card.append(bar, legend);
  if (stuck.length) {
    const short = Math.max(...stuck.map(x => x.short));
    const what = stuck.length === 1
      ? `"${stuck[0].title}" can't compress, so it can't upload to YouTube either.`
      : `${stuck.length} recordings can't compress, so they can't upload to YouTube either.`;
    card.append(phoneEl("div", "cc-space-warn",
      `${what} Compressing keeps ${settings.p_free_warn_gb} GB free for OBS, so ${sp.drive} needs about ` +
      `${Math.ceil(short / 1024 ** 3)} GB more. Clear some space and it starts on its own within a minute.`));
  }
  if (sp.low) {
    card.append(phoneEl("div", "cc-space-warn",
      `${sp.drive} is under ${settings.p_free_warn_gb} GB free, and OBS needs room for the next stream. ` +
      "Review deletions, or clear some of the older recordings below."));
  }
  box.append(card);
}

/* ---------- sections + rows ---------- */
function hmSection(sec) {
  const n = sec.rows.length + sec.live.length;
  const fold = HM_SECTION_FOLDED.has(sec.key);
  const wrap = document.createElement(fold ? "details" : "div");
  wrap.className = `cc-section cc-${sec.key}`;
  const head = phoneEl(fold ? "summary" : "div", "cc-sec-head");
  head.append(phoneEl("span", "cc-sec-title", sec.title), phoneEl("span", "cc-sec-count", String(n)));
  if (sec.hint) head.append(phoneEl("span", "dim cc-sec-hint", sec.hint));
  wrap.append(head);
  for (const l of sec.live) wrap.append(hmLiveRow(l));
  for (const r of sec.rows) wrap.append(hmSafeRow(r));
  if (fold) {
    wrap.open = !!HM.folds[sec.key];
    wrap.addEventListener("toggle", () => { HM.folds[sec.key] = wrap.open; });
  }
  return wrap;
}

// One row that fails to draw (say, the page is newer than the server it's
// talking to) shows as one error line instead of blanking the whole list.
function hmSafeRow(r) {
  try {
    return hmRow(r);
  } catch (err) {
    console.error("Home row failed", r && r.id, err);
    const row = phoneEl("div", "cc-row");
    row.append(phoneEl("div", "cc-title", (r && r.title) || "A recording"),
      phoneEl("div", "pc-warn", "This row couldn't be shown (" + err.message + "). Restarting Content Core usually fixes it."));
    return row;
  }
}

function hmRow(r) {
  const row = phoneEl("div", "cc-row");
  const head = phoneEl("div", "cc-head");
  const title = phoneEl("div", "cc-title", r.title);
  const badges = phoneEl("div", "cc-badges");
  if (r.kind) badges.append(phoneEl("span", `pc-badge ${r.kind === "stream" ? "busy" : "plain"}`,
    r.kind === "stream" ? "Stream" : "Recording"));
  if (r.source === "manual") badges.append(phoneEl("span", "pc-badge plain", "Added by hand"));
  if (r.early) badges.append(phoneEl("span", "pc-badge warn", "Can go early"));
  if (r.archived) badges.append(phoneEl("span", "pc-badge ok", "Archived"));
  if (r.archive_pending) badges.append(phoneEl("span", "pc-badge busy", "Archiving"));
  if (r.keep) badges.append(phoneEl("span", "pc-badge ok", "Kept"));
  head.append(title, badges);

  const meta = phoneEl("div", "pc-line", [
    hmWhen(r.recorded_at),
    r.duration ? fmtTime(r.duration) : "length unknown",
    r.bytes ? `${hmSize(r.bytes)} on ${hmDrive()}` : `nothing left on ${hmDrive()}`,
  ].join("  ·  "));
  const file = phoneEl("div", "cc-file", r.file);

  const chips = phoneEl("div", "cc-chips");
  for (const k of ["compressed", "youtube", "audio"].concat(r.keep ? ["keep_copy"] : [])) {
    chips.append(phoneEl("span", `cc-chip ${r.status[k].state}`, r.status[k].text));
  }
  row.append(head, meta, file, chips);

  for (const w of hmWarnings(r)) row.append(phoneEl("div", "pc-warn", w));
  if (r.twitch) {
    const tw = phoneEl("div", "pc-line cc-twitch");
    const a = phoneEl("a", "", r.twitch.title || `VOD ${r.twitch.vod_id}`);
    a.href = r.twitch.url;
    a.target = "_blank";
    a.rel = "noopener";
    tw.append("Twitch: ", a, "  ·  " + (r.twitch.synced
      ? `lined up${r.twitch.drops ? ` (${r.twitch.drops} stream drop${r.twitch.drops === 1 ? "" : "s"})` : ""}`
      : "not lined up yet"));
    row.append(tw);
  }
  if (r.kind_unsure) row.append(phoneEl("div", "pc-warn", HM_UNSURE));
  if (r.pipeline?.status === "running") row.append(hmProgress(r, r.pipeline));
  else if (hmPipeNote(r)) row.append(phoneEl("div", "pc-warn", hmPipeNote(r)));

  const foot = phoneEl("div", "cc-foot");
  const clocks = phoneEl("div", "cc-clocks");
  clocks.append(hmClock("Raw", r.raw, false), hmClock("Compressed", r.compressed, true));

  const actions = phoneEl("div", "pc-actions cc-actions");
  const keep = phoneBtn(r.keep ? "Kept" : "Keep", r.keep ? "cc-keep on" : "cc-keep", () => hmKeep(r, keep));
  keep.title = r.keep
    ? "Kept: its compressed copy is saved to Dropbox for good. Click to stop keeping it."
    : "Keep this one: its compressed copy gets saved to Dropbox for good";
  keep.disabled = !r.can_keep;
  actions.append(keep, phoneBtn("Rename", "", () => hmRename(r, title)));
  hmArchiveButton(r, actions, loadHome);
  if (r.open) actions.append(phoneBtn("Open in editor", "", () => openRecording(r.open)));
  if (r.open_compressed) {
    const b = phoneBtn("Open compressed", "", () => openRecording(r.open_compressed));
    b.title = "Open the compressed copy in the editor (the raw is still here too)";
    actions.append(b);
  }
  if (r.youtube_url) {
    const a = phoneEl("a", "btn ghost small", "YouTube");
    a.href = r.youtube_url;
    a.target = "_blank";
    a.rel = "noopener";
    actions.append(a);
  }
  if (r.open) actions.append(phoneBtn("Show in folder", "", () => hmReveal(r.open.path)));
  if (r.can_retry) {
    const again = phoneBtn("Try again", "", async () => {
      again.disabled = true;
      try {
        await hmPost("/api/catcher/retry", { id: r.id });
        setTimeout(loadHome, 1500);
      } catch (e) {
        hmError(e.message);
        again.disabled = false;
      }
    });
    actions.prepend(again);
  }
  foot.append(clocks, actions);
  row.append(foot);
  return row;
}

const HM_STEPS = {
  classify: "Checking Twitch", sync: "Lining up with Twitch", waves: "Drawing waveforms",
  phone: "Putting it on the phone app", phone_yt: "Switching the phone app to YouTube",
  transcript: "Writing the transcripts", phone_tr: "Putting the transcript on the desk page", compress: "Compressing",
  audio: "Saving audio to Dropbox", upload: "Uploading to YouTube", keep: "Saving the Keep copy",
  drop_raw: "Deleting the raw file", repoint: "Moving its markers to the compressed copy",
  deaths: "Marking Minecraft deaths",
};

// Archive (the video goes, the audio stays), or Cancel archive while it waits.
// Shared with Recordings; `reload` is the screen's own refresh.
function hmArchiveButton(r, actions, reload) {
  if (r.archive_pending) {
    const cancel = phoneBtn("Cancel archive", "", async () => {
      cancel.disabled = true;
      try { await hmPost("/api/catcher/archive/cancel", { id: r.id }); reload(); }
      catch (e) { hmError(e.message); cancel.disabled = false; }
    });
    cancel.title = "Stop the archive: the compressed copy stays (anything already uploaded stays uploaded)";
    actions.append(cancel);
  } else if (r.can_archive) {
    // Archive: checks first (popup 1), then the point of no return (popup 2).
    const arch = phoneBtn("Archive", "", () => hmArchive(r));
    arch.title = "Delete the video from this PC. Every audio track stays in Dropbox and the YouTube upload stays.";
    actions.append(arch);
  }
}

/* What a row has to say about itself, shared with Recordings. */
const HM_UNSURE = "No Twitch VOD covers this one (they last about 60 days), so it can't be confirmed as a " +
  "stream. It uploads unlisted.";

function hmWarnings(r) {
  const out = [];
  for (const t of r.due) {
    if (r.missing[t].length) {
      out.push(`The ${t === "raw" ? "raw file" : "compressed copy"} is past its date but can't go yet. ` +
        `Still missing: ${r.missing[t].join(", ")}.`);
    }
  }
  if (r.raw.deleted_by === "outside" && !r.compressed.made) {
    out.push("The raw file was deleted outside the app before it was compressed or uploaded.");
  }
  return out.concat(r.warnings);
}

// A pipeline step that isn't running and didn't finish.
function hmPipeNote(r) {
  const pipe = r.pipeline;
  const what = HM_STEPS[pipe?.step] || "Processing";
  if (pipe?.status === "interrupted") {
    return `${what} stopped partway (the PC restarted, or its process was ended); it runs again by itself.`;
  }
  if (pipe?.status === "paused") return `${what} paused because OBS started recording. It starts over once OBS stops.`;
  if (pipe?.status === "stopped") return `${what} was stopped before it finished.`;
  if (pipe?.status === "failed") return `${what} failed: ` + String(pipe.error || "unknown error").slice(0, 240);
  return "";
}

function hmProgress(r, p) {
  const box = phoneEl("div", "cc-prog");
  const frac = p.progress || 0;
  const bar = phoneEl("div", "bar");
  const fill = phoneEl("div", "fill");
  fill.style.width = `${Math.round(frac * 100)}%`;
  bar.append(fill);
  const what = HM_STEPS[p.step] || "Processing";
  let text = `${what}: ${Math.round(frac * 100)}%`;
  if (frac >= 0.999) text = `${what}: finishing up`;
  else if (p.speed) {
    text += `  ·  ${p.speed.toFixed(1)}x speed`;
    if (r.duration) text += `  ·  about ${hmMinutes(((1 - frac) * r.duration) / p.speed)} left`;
  } else if (p.mbps || frac > 0.02) {
    // Uploads: the rate, and time left from how long the part so far took.
    if (p.mbps) text += `  ·  ${Math.round(p.mbps)} Mbps`;
    const spent = (Date.now() - new Date(p.started_at).getTime()) / 1000;
    if (frac > 0.02 && spent > 0) text += `  ·  about ${hmMinutes((spent * (1 - frac)) / frac)} left`;
  }
  box.append(bar, phoneEl("span", "", text));
  if (p.step === "compress") {
    const stopBtn = phoneBtn("Stop", "pc-remove", () => hmStop(r, stopBtn));
    box.append(stopBtn);
  }
  return box;
}

async function hmStop(r, btn) {
  if (!confirm(`Stop compressing "${r.title}"?\n\nThe half-made copy is thrown away; it starts over next time.`)) return;
  btn.disabled = true;
  try {
    await hmPost("/api/catcher/stop", { id: r.id });
    hmRefresh();
  } catch (e) {
    hmError(e.message);
    btn.disabled = false;
  }
}

function hmClock(label, c, isCompressed) {
  const el = phoneEl("span", "cc-clock");
  if (!isCompressed && c.here) {
    // The raw has no date: it deletes itself once everything after it checks out.
    el.textContent = c.waiting_for?.length
      ? `${label}: deletes itself once backed up (waiting on: ${c.waiting_for.join(", ")})`
      : `${label}: backed up, deletes itself on the next pass`;
    el.title = "No raw file is kept: once the compressed copy, the YouTube upload and the Dropbox audio " +
      "all check out, Clip Catcher deletes it and moves its markers to the compressed copy.";
    return el;
  }
  if (c.deleted_at) {
    el.textContent = `${label}: deleted ${hmShort(c.deleted_at)}` +
      (c.deleted_by === "outside" ? " (outside the app)" : "");
    el.classList.add("gone");
  } else if (!c.here) {
    el.textContent = isCompressed ? `${label}: ${c.made ? "missing" : "not made yet"}` : `${label}: not on ${hmDrive()}`;
    el.classList.add("gone");
  } else if (c.days_left <= 0) {
    el.textContent = `${label}: due since ${hmShort(c.due_at)}`;
    el.classList.add("due");
  } else {
    el.textContent = `${label}: ${c.days_left} day${c.days_left === 1 ? "" : "s"} left (${hmShort(c.due_at)})`;
    if (c.days_left <= HM.data.settings.warn_days) el.classList.add("soon");
  }
  return el;
}

function hmLiveRow(l) {
  const row = phoneEl("div", "cc-row live");
  const head = phoneEl("div", "cc-head");
  head.append(phoneEl("div", "cc-title", l.name), phoneEl("span", "pc-badge busy", "Recording now"));
  row.append(head, phoneEl("div", "pc-line",
    `Started ${hmWhen(l.recorded_at)}  ·  ${hmSize(l.bytes)} so far. It's tracked once OBS finishes the file.`));
  return row;
}

function hmUntracked(u, settings) {
  if (!u.rows.length) return null;
  const wrap = document.createElement("details");
  wrap.className = "cc-section cc-untracked";
  const head = phoneEl("summary", "cc-sec-head");
  head.append(phoneEl("span", "cc-sec-title", "Not tracked"),
    phoneEl("span", "cc-sec-count", String(u.rows.length)),
    phoneEl("span", "dim cc-sec-hint",
      `${hmSize(u.bytes)}, recorded before ${hmShort(settings.tracked_since + "T00:00")}. ` +
      "Clip Catcher never deletes these; clear them yourself."));
  wrap.append(head);
  const list = phoneEl("div", "cc-mini-list");
  for (const x of u.rows) {
    const row = phoneEl("div", "cc-mini");
    const name = phoneEl("div", "cc-mini-name", x.name);
    name.title = x.path;
    if (x.why === "cut") name.append(phoneEl("span", "dim", "  a cut, not a recording"));
    const actions = phoneEl("div", "pc-actions");
    actions.append(
      phoneBtn("Open in editor", "", () => openRecording({ name: x.name, path: x.path, size: x.bytes, mtime: x.mtime })),
      phoneBtn("Show in folder", "", () => hmReveal(x.path)));
    row.append(name, phoneEl("span", "dim", hmDay(x.recorded_at)), phoneEl("span", "cc-mini-size", hmSize(x.bytes)),
      actions);
    list.append(row);
  }
  wrap.append(list);
  wrap.open = !!HM.folds.untracked;
  wrap.addEventListener("toggle", () => { HM.folds.untracked = wrap.open; });
  return wrap;
}

/* ---------- row actions ---------- */
async function hmKeep(r, btn) {
  btn.disabled = true;
  try {
    try {
      await hmPost("/api/catcher/keep", { id: r.id, keep: !r.keep });
    } catch (e) {
      if (e.status !== 409) throw e;
      if (!confirm(e.message)) { btn.disabled = false; return; }
      await hmPost("/api/catcher/keep", { id: r.id, keep: !r.keep, confirm: true });
    }
    hmRefresh();
  } catch (e) {
    hmError(e.message);
    btn.disabled = false;
  }
}

function hmRename(r, titleEl) {
  if (HM.editing || !titleEl.isConnected) return;
  HM.editing = true;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "cc-title-input";
  input.value = r.title;
  input.maxLength = 100;
  titleEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (save && value && value !== r.title) {
      try { await hmPost("/api/catcher/rename", { id: r.id, title: value }); }
      catch (e) { hmError(e.message); }
    }
    HM.editing = false;
    hmRefresh();
  };
  // The editor's hotkeys (space, I, O...) must not see what's typed here.
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

async function hmReveal(path) {
  try { await post("/api/phone/reveal", { path }); }
  catch (e) { hmError(e.message); }
}

/* ---------- review deletions ---------- */
function hmCloseReview() { $("ccReviewModal").hidden = true; }

async function hmOpenReview() {
  $("ccReviewBody").innerHTML = `<div class="empty">Running every safety check…</div>`;
  $("ccReviewError").hidden = true;
  $("ccReviewTotal").textContent = "";
  $("ccReviewPerm").hidden = false;
  $("ccReviewCancel").textContent = "Cancel";
  const btn = $("ccReviewConfirm");
  btn.hidden = false;
  btn.disabled = true;
  btn.textContent = "Delete";
  $("ccReviewModal").hidden = false;
  try {
    HM.review = await hmPost("/api/catcher/review", {});
  } catch (e) {
    $("ccReviewBody").innerHTML = "";
    $("ccReviewError").textContent = "Couldn't run the checks: " + e.message;
    $("ccReviewError").hidden = false;
    return;
  }
  hmRenderReview();
}

function hmRenderReview() {
  const body = $("ccReviewBody");
  body.innerHTML = "";
  const items = HM.review.items;
  const ok = items.filter((i) => i.ok), blocked = items.filter((i) => !i.ok);
  if (!items.length) body.append(phoneEl("div", "empty", "Nothing is due for deletion right now."));
  if (ok.length) {
    body.append(phoneEl("div", "cc-rv-group", `Safe to delete (${ok.length})`));
    for (const i of ok) body.append(hmReviewItem(i, true));
  }
  if (blocked.length) {
    body.append(phoneEl("div", "cc-rv-group", `Can't delete yet (${blocked.length})`));
    for (const i of blocked) body.append(hmReviewItem(i, false));
  }
  $("ccReviewPerm").hidden = !ok.length;
  hmReviewTotal();
}

function hmReviewItem(i, selectable) {
  const el = phoneEl(selectable ? "label" : "div", "cc-rv-item" + (selectable ? "" : " blocked"));
  const top = phoneEl("div", "cc-rv-top");
  if (selectable) {
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = true;
    cb.dataset.id = i.id;
    cb.dataset.target = i.target;
    cb.dataset.bytes = i.bytes;
    cb.addEventListener("change", hmReviewTotal);
    top.append(cb);
  }
  top.append(phoneEl("span", "cc-rv-title", i.title),
    phoneEl("span", "dim", `${i.target === "raw" ? "Raw file" : "Compressed copy"}  ·  ${hmSize(i.bytes)}`));
  if (i.reason === "early") top.append(phoneEl("span", "pc-badge warn", `Early: ${hmDrive()} is low`));
  el.append(top, phoneEl("div", "cc-rv-path", i.path));
  const checks = phoneEl("div", "cc-rv-checks");
  for (const c of i.checks) {
    const line = phoneEl("div", `cc-rv-check ${c.ok ? "ok" : "bad"}`);
    line.append(phoneEl("b", "", c.label), phoneEl("span", "", c.detail));
    checks.append(line);
  }
  el.append(checks);
  return el;
}

function hmPicked() {
  return [...document.querySelectorAll("#ccReviewBody input[type=checkbox]:checked")];
}

function hmReviewTotal() {
  const picked = hmPicked();
  const bytes = picked.reduce((sum, cb) => sum + Number(cb.dataset.bytes), 0);
  $("ccReviewTotal").textContent = picked.length ? `Frees ${hmSize(bytes)}` : "";
  const btn = $("ccReviewConfirm");
  btn.disabled = !picked.length;
  btn.textContent = picked.length ? `Delete ${picked.length} file${picked.length === 1 ? "" : "s"}` : "Delete";
}

async function hmConfirmDelete() {
  const picks = hmPicked().map((cb) => ({ id: cb.dataset.id, target: cb.dataset.target }));
  if (!picks.length) return;
  const btn = $("ccReviewConfirm");
  btn.disabled = true;
  btn.textContent = "Checking again and deleting…";
  $("ccReviewError").hidden = true;
  let res;
  try {
    res = await hmPost("/api/catcher/delete", { picks });
  } catch (e) {
    $("ccReviewError").textContent = "Nothing was deleted: " + e.message;
    $("ccReviewError").hidden = false;
    hmReviewTotal();
    return;
  }
  const body = $("ccReviewBody");
  body.innerHTML = "";
  const done = res.results.filter((r) => r.ok), failed = res.results.filter((r) => !r.ok);
  if (done.length) {
    body.append(phoneEl("div", "cc-rv-done",
      `Deleted ${done.length} file${done.length === 1 ? "" : "s"}, ${hmSize(res.freed)} freed.`));
  }
  if (failed.length) {
    body.append(phoneEl("div", "cc-rv-group", `Not deleted (${failed.length})`));
    for (const f of failed) {
      const el = phoneEl("div", "cc-rv-item blocked");
      el.append(phoneEl("div", "cc-rv-title",
        `${f.title}: ${f.target === "raw" ? "raw file" : "compressed copy"} kept`));
      el.append(phoneEl("div", "cc-rv-check bad", f.error || "Unknown error"));
      body.append(el);
    }
  }
  $("ccReviewPerm").hidden = true;
  $("ccReviewTotal").textContent = "";
  btn.hidden = true;
  $("ccReviewCancel").textContent = "Close";
  loadHome();
}

$("homeRefresh").addEventListener("click", loadHome);
$("homeReview").addEventListener("click", () => hmOpenReview());

/* ---------- Archive: two popups ----------
   Archive = the video goes, the audio stays. 1. What it depends on (YouTube,
   the Dropbox audio), checked live: done, or "will do this first". 2. The
   point of no return. Confirmed with everything done, the compressed copy goes
   now; otherwise the worker does the rest first (the raw deletes itself on the
   way), then deletes it. */
async function hmArchive(r) {
  HM.archive = { row: r, plan: null };
  $("ccArchiveTitle").textContent = `Archive ${r.title}`;
  $("ccArchiveBody").innerHTML = `<div class="empty">Checking YouTube and Dropbox…</div>`;
  $("ccArchiveError").hidden = true;
  $("ccArchiveNext").disabled = true;
  $("ccArchiveModal").hidden = false;
  let plan;
  try {
    plan = await hmPost("/api/catcher/archive/plan", { id: r.id });
  } catch (e) {
    $("ccArchiveBody").innerHTML = "";
    $("ccArchiveError").textContent = "Couldn't check: " + e.message;
    $("ccArchiveError").hidden = false;
    return;
  }
  HM.archive.plan = plan;
  const body = $("ccArchiveBody");
  body.innerHTML = "";
  body.append(phoneEl("div", "tc-msg", "Archiving deletes the video from this PC. Every audio track stays " +
    "in Dropbox and the stream stays on YouTube, so the YouTube upload becomes the only video of it."));
  body.append(phoneEl("div", "tc-msg", plan.ready
    ? "The audio and the YouTube upload are backed up and checked. Next you confirm the video is deleted."
    : "Not everything is backed up yet. Clip Catcher does what's missing first, and deletes the video " +
      "only after it's all done and checked again."));
  const list = phoneEl("div", "cc-rv-item blocked");
  for (const s of plan.steps) {
    const line = phoneEl("div", `cc-rv-check ${s.done ? "ok" : "todo"}`);
    line.append(phoneEl("b", "", s.label), phoneEl("span", "", s.done ? s.detail : `${s.first}.`));
    list.append(line);
    if (s.warning) list.append(phoneEl("div", "pc-warn", s.warning));
  }
  body.append(list);
  $("ccArchiveNext").disabled = false;
}

function hmArchiveFinal() {
  const { row, plan } = HM.archive;
  $("ccArchiveModal").hidden = true;
  $("ccFinalBody").innerHTML = "";
  const what = plan.files.map((f) => f.what.toLowerCase()).join(" and the ");
  $("ccFinalBody").append(
    phoneEl("p", "", plan.ready
      ? `The ${what} of ${row.title} (${hmSize(plan.bytes)}) will be deleted now.`
      : `The ${what} of ${row.title} (${hmSize(plan.bytes)}) will be deleted as soon as the steps ` +
        "before it finish."),
    phoneEl("p", "", "The audio tracks in Dropbox and the YouTube upload stay."),
    phoneEl("p", "cc-final-warn", "It can't be recovered afterwards: files this big skip the Recycle Bin."),
    ...plan.files.map((f) => phoneEl("p", "dim", f.path)));
  $("ccFinalYes").disabled = false;
  $("ccFinalYes").textContent = plan.ready ? "Archive it" : "Archive it once that's done";
  $("ccFinalModal").hidden = false;
}

async function hmArchiveConfirm() {
  const { row } = HM.archive;
  const yes = $("ccFinalYes");
  yes.disabled = true;
  yes.textContent = "Checking again…";
  try {
    const res = await hmPost("/api/catcher/archive", { id: row.id });
    $("ccFinalModal").hidden = true;
    hmError("");
    hmOk(res.done
      ? `Archived ${row.title}: video deleted, audio kept, ${hmSize(res.freed)} freed.`
      : `Archiving ${row.title}: waiting on ${res.waiting_for.join(", ")}, then the video is deleted.`);
    hmRefresh();
  } catch (e) {
    $("ccFinalModal").hidden = true;
    hmError("Nothing was deleted: " + e.message);
  }
}

$("ccArchiveNext").addEventListener("click", hmArchiveFinal);
$("ccArchiveCancel").addEventListener("click", () => { $("ccArchiveModal").hidden = true; });
$("ccArchiveClose").addEventListener("click", () => { $("ccArchiveModal").hidden = true; });
$("ccFinalNo").addEventListener("click", () => { $("ccFinalModal").hidden = true; });
$("ccFinalYes").addEventListener("click", hmArchiveConfirm);
$("ccReviewConfirm").addEventListener("click", hmConfirmDelete);
$("ccReviewCancel").addEventListener("click", hmCloseReview);
$("ccReviewClose").addEventListener("click", hmCloseReview);
$("ccReviewModal").addEventListener("click", (e) => {
  if (e.target === $("ccReviewModal")) hmCloseReview();
});
