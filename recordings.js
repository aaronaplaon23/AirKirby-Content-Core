"use strict";

/* Recordings: the clip editor's Recordings page on the phone.

   Every recording Clip Catcher tracks, newest first: is it backed up
   (compressed, on YouTube, audio in Dropbox), what the PC is doing to it
   right now and how far along, its clips and markers, and how long it stays
   on P:. The PC (the Clip Catcher worker, phone_recordings.py) writes all of
   that to recordings/state.json every few seconds while something is
   working, and reads this phone's requests from recordings/inbox: rename
   (the YouTube upload is renamed too), Keep, Stop a compress, Try again.
   Archive and Delete stay on the PC, where their checks and popups are. */

(() => {
  const A = window.MSAPP;
  if (!A) return;
  const { $, el, button, fmtTime, store, dbx, outbox, toast, show, errText, AuthError, notFound } = A;

  const STATE_PATH = "/recordings/state.json";
  const INBOX = "/recordings/inbox";
  const PC_STALE_S = 180;               // the PC rewrites state.json at least every minute
  const BUSY_POLL_MS = 4000;
  const IDLE_POLL_MS = 15000;
  const STEPS_DONE = ["compressed", "youtube", "audio"];

  const R = { doc: null, at: 0, err: null, timer: 0, busy: false, tab: "onp", sel: null, renaming: false };
  let sent = store.get("rc.sent", {}) || {};   // requests from here: id -> {type, rec, title, keep, at, done}

  /* ---------- the PC's side ---------- */

  async function fetchState() {
    if (R.busy) return;
    R.busy = true;
    try {
      const r = await dbx.download(STATE_PATH);
      const doc = JSON.parse(await r.text());
      if (doc && Array.isArray(doc.recordings)) {
        R.doc = doc;
        R.err = null;
        R.at = Date.now();
      }
    } catch (e) {
      if (e instanceof AuthError) {
        A.needSignIn();
        throw e;
      }
      R.err = notFound(e) ? "none" : errText(e);
    } finally {
      R.busy = false;
    }
    takeResults();
  }

  const pcAge = () => (R.doc && R.doc.pc && R.doc.pc.seen_at ? (Date.now() - Date.parse(R.doc.pc.seen_at)) / 1000 : Infinity);
  const pcOn = () => pcAge() < PC_STALE_S;

  function ago(sec) {
    if (sec < 90) return "a minute ago";
    if (sec < 3600) return `${Math.round(sec / 60)} minutes ago`;
    if (sec < 2 * 86400) return `${Math.round(sec / 3600)} hours ago`;
    return `${Math.round(sec / 86400)} days ago`;
  }

  function pcLine() {
    if (!R.doc) {
      if (R.err === "none") return { cls: "pc-off", text: "The PC hasn't shared its recordings yet. It does once Clip Catcher's worker restarts on the PC." };
      return { cls: "pc-off", text: R.err || "Loading" };
    }
    if (!pcOn()) return { cls: "pc-off", text: `The PC is off or asleep. It last checked in ${ago(pcAge())}.` };
    if (R.doc.pc.obs) return { cls: "pc-wait", text: "OBS is recording. Backups wait until it stops." };
    return { cls: "pc-on", text: "The PC is on." };
  }

  function send(req) {
    const id = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    outbox.put(`${INBOX}/${id}.json`, JSON.stringify({ v: 1, at: new Date().toISOString(), ...req, id }));
    sent[id] = { ...req, at: Date.now() };
    store.set("rc.sent", sent);
    return id;
  }

  // The PC's answers to this phone's requests: say what went wrong, ask when it needs a yes.
  function takeResults() {
    const results = (R.doc && R.doc.results) || {};
    let changed = false;
    for (const [id, s] of Object.entries(sent)) {
      const res = results[id];
      if (res && !s.done) {
        s.done = true;
        changed = true;
        if (res.confirm) {
          if (window.confirm(res.confirm)) send({ type: s.type, rec: s.rec, keep: s.keep, confirm: true });
        } else if (!res.ok) {
          toast(`${s.type === "rename" ? "Couldn't rename it" : s.type === "keep" ? "Couldn't change Keep" : "The PC said no"}: ${res.error || "unknown error"}`);
        }
      }
      if (Date.now() - s.at > 20 * 60e3) {
        delete sent[id];
        changed = true;
      }
    }
    if (changed) store.set("rc.sent", sent);
  }

  // A request still on its way: the PC hasn't answered it yet.
  function pending(rec, type) {
    let out = null;
    for (const [id, s] of Object.entries(sent)) {
      if (s.rec === rec && s.type === type && !s.done && (!out || s.at > out.at)) out = { id, ...s };
    }
    return out;
  }

  function schedule(ms) {
    clearTimeout(R.timer);
    R.timer = setTimeout(tick, ms);
  }

  const somethingBusy = () => !!R.doc && (R.doc.live.length > 0
    || R.doc.recordings.some((r) => (r.pipeline && r.pipeline.status === "running") || (r.marks && r.marks.processing))
    || Object.values(sent).some((s) => !s.done));

  async function tick() {
    const cur = A.current();
    if (cur !== "#screen-recs" && cur !== "#screen-rec") return;
    if (!document.hidden) {
      try {
        await fetchState();
      } catch {
        return;
      }
      render();
    }
    schedule(somethingBusy() ? BUSY_POLL_MS : IDLE_POLL_MS);
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && (A.current() === "#screen-recs" || A.current() === "#screen-rec")) tick();
  });

  function render() {
    if (A.current() === "#screen-recs") renderList();
    else if (A.current() === "#screen-rec" && !R.renaming) renderDetail();
  }

  /* ---------- words and numbers ---------- */

  function size(bytes) {
    const gb = (bytes || 0) / 1024 ** 3;
    if (gb >= 1000) return `${(gb / 1024).toFixed(2)} TB`;
    if (gb >= 10) return `${Math.round(gb)} GB`;
    if (gb >= 1) return `${gb.toFixed(1)} GB`;
    return `${Math.round((bytes || 0) / 1024 ** 2)} MB`;
  }
  const day = (iso) => new Date(iso).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  const when = (iso) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const shortDay = (iso) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const minutes = (sec) => (sec < 90 ? "a minute" : sec < 5400 ? `${Math.round(sec / 60)} min` : `${(sec / 3600).toFixed(1)} h`);
  const drive = () => (R.doc && R.doc.drive) || "P:";
  const kindLabel = (r) => (r.kind === "stream" ? "Stream" : r.kind === "recording" ? "Recording" : null);

  // What this phone has asked for wins until the PC answers.
  function shownTitle(r) {
    const p = pending(r.id, "rename");
    return p ? p.title : r.title;
  }
  function shownKeep(r) {
    const p = pending(r.id, "keep");
    return p ? !!p.keep : r.keep;
  }

  // The one-line status, same as the PC's Recordings list.
  function status(r) {
    const p = r.pipeline;
    if (p && p.status === "running") return [`${p.label} ${Math.round((p.progress || 0) * 100)}%`, "state-busy"];
    if (p && p.status === "failed") return ["Backup failed", "state-failed"];
    if (p && p.status === "paused") return ["Paused while OBS records", "state-busy"];
    if (p && (p.status === "interrupted" || p.status === "stopped")) return ["Backup unfinished", "state-busy"];
    if (r.archive_pending) return ["Archiving", "state-busy"];
    if (r.archived) return ["Archived", "state-ready"];
    if (STEPS_DONE.every((k) => r.status[k] && r.status[k].state === "ok")) return ["Backed up", "state-ready"];
    if (STEPS_DONE.some((k) => r.status[k] && r.status[k].state === "bad")) return ["Backup problem", "state-failed"];
    return ["Not backed up yet", "state-busy"];
  }

  function progressText(r, p) {
    const frac = p.progress || 0;
    let text = `${p.label} ${Math.round(frac * 100)}%`;
    if (frac >= 0.999) return `${p.label}: finishing up`;
    if (p.speed) {
      text += ` · ${p.speed.toFixed(1)}x`;
      if (r.duration) text += ` · about ${minutes(((1 - frac) * r.duration) / p.speed)} left`;
    } else if (p.mbps || frac > 0.02) {
      if (p.mbps) text += ` · ${Math.round(p.mbps)} Mbps`;
      const spent = (Date.now() - Date.parse(p.started_at)) / 1000;
      if (frac > 0.02 && spent > 0) text += ` · about ${minutes((spent * (1 - frac)) / frac)} left`;
    }
    return text;
  }

  function progressBar(r, p) {
    const box = el("div", "rc-prog");
    const bar = el("div", "rc-bar");
    const fill = el("div", "rc-fill");
    fill.style.width = `${Math.round((p.progress || 0) * 100)}%`;
    bar.append(fill);
    box.append(bar, el("span", "rc-prog-text", progressText(r, p)));
    return box;
  }

  /* ---------- the list ---------- */

  const onDrive = () => R.doc.recordings.filter((r) => r.section !== "archived" && r.section !== "gone");
  const archived = () => R.doc.recordings.filter((r) => r.section === "archived" || r.section === "gone");

  function showList() {
    R.renaming = false;
    show("#screen-recs");
    A.renderSync();
    renderList();
    tick();
  }

  function renderSpace() {
    const box = $("#rc-space");
    box.replaceChildren();
    const sp = R.doc && R.doc.space;
    box.hidden = !R.doc;
    if (!R.doc) return;
    if (!sp) {
      box.className = "rc-space low";
      box.append(el("span", null, "The PC can't read the recordings drive. Is it connected?"));
      return;
    }
    const stuck = sp.stuck.length;
    box.className = "rc-space" + (sp.low || stuck ? " low" : "");
    const line = el("div", "rc-space-line");
    line.append(el("b", null, `${sp.drive} ${size(sp.free)} free`), el("span", "muted", ` of ${size(sp.total)}`));
    const due = R.doc.review_count;
    const say = stuck ? "Uploads stuck" : sp.low ? "Low on space" : due ? `${due} ready to delete` : "";
    if (say) line.append(el("span", "rc-space-note", say));
    const bar = el("div", "rc-space-bar");
    for (const [key, cls] of [["raw", "raw"], ["compressed", "comp"], ["backlog", "backlog"], ["other", "other"]]) {
      const seg = el("div", `rc-seg ${cls}`);
      seg.style.width = `${(sp[key] / sp.total) * 100}%`;
      bar.append(seg);
    }
    const key = el("div", "rc-space-key");
    for (const [cls, label] of [["raw", "Raw"], ["comp", "Compressed"], ["backlog", "Older"], ["other", "Other"]]) {
      const k = el("span", null, label);
      k.prepend(el("i", `rc-seg ${cls}`));
      key.append(k);
    }
    box.append(line, bar, key);
    if (stuck) box.append(el("div", "rc-warn", `${R.doc.space.stuck[0]} can't compress, so it can't upload to YouTube either. Free up space on ${sp.drive}.`));
  }

  function renderList() {
    const pc = pcLine();
    const pcEl = $("#rc-pc");
    pcEl.className = `pc-status ${pc.cls}`;
    pcEl.textContent = pc.text;
    renderSpace();

    const tabs = $("#rc-tabs");
    const list = $("#rc-list");
    const empty = $("#rc-empty");
    list.replaceChildren();
    tabs.hidden = !R.doc;
    if (!R.doc) {
      empty.hidden = R.err !== "none";
      $("#rc-empty-title").textContent = "Nothing from the PC yet";
      $("#rc-empty-text").textContent = "The Clip Catcher worker on the PC shares the recordings list here. It starts on its own when you log in to the PC.";
      return;
    }
    const lists = { onp: onDrive(), archived: archived() };
    tabs.replaceChildren();
    for (const [id, label] of [["onp", `On ${drive()}`], ["archived", "Archived"]]) {
      const b = button("rc-tab", `${label} · ${lists[id].length}`, () => { R.tab = id; renderList(); });
      b.setAttribute("aria-pressed", String(R.tab === id));
      tabs.append(b);
    }

    if (R.tab === "onp") for (const lv of R.doc.live) list.append(liveCard(lv));
    for (const r of lists[R.tab]) list.append(recCard(r));
    empty.hidden = list.children.length > 0;
    $("#rc-empty-title").textContent = R.tab === "onp" ? "Nothing recorded yet" : "Nothing archived yet";
    $("#rc-empty-text").textContent = R.tab === "onp"
      ? "Your next stream or recording shows up here once OBS finishes the file."
      : "Recordings whose video is gone from the PC (audio and YouTube kept) show up here.";
  }

  function liveCard(lv) {
    const li = el("li");
    const card = button("clip-card", null, () => {
      if (lv.clip_id) A.openMarkerClip(lv.clip_id, "script", showList);
      else toast("No markers on it yet. Press a Stream Deck key and it shows up.");
    });
    card.append(el("span", "clip-name", lv.name));
    const meta = el("span", "clip-meta");
    meta.append(el("span", "state state-live", "Recording now"), el("span", null, `Started ${when(lv.recorded_at)}`),
      el("span", null, `${size(lv.bytes)} so far`));
    if (lv.markers) meta.append(el("span", null, plural(lv.markers, "marker")));
    card.append(meta);
    li.append(card);
    return li;
  }

  function recCard(r) {
    const li = el("li");
    const card = button("clip-card", null, () => openRec(r.id));
    const top = el("span", "rc-card-top");
    top.append(el("span", "clip-name", shownTitle(r)), el("span", "rc-len", r.duration ? fmtTime(r.duration) : "?"));
    card.append(top);
    const meta = el("span", "clip-meta");
    const [st, cls] = status(r);
    meta.append(el("span", `state ${cls}`, st));
    const bits = [kindLabel(r), day(r.recorded_at)];
    const n = (r.clips || []).length;
    const tw = r.twitch ? r.twitch.clips.length : 0;
    if (n) bits.push(plural(n, "clip"));
    if (tw) bits.push(`${tw} Twitch`);
    if (r.marks && r.marks.markers) bits.push(plural(r.marks.markers, "marker"));
    for (const b of bits.filter(Boolean)) meta.append(el("span", null, b));
    if (shownKeep(r)) meta.append(el("span", "rc-pill ok", "Kept"));
    card.append(meta);
    if (r.pipeline && r.pipeline.status === "running") card.append(progressBar(r, r.pipeline));
    li.append(card);
    return li;
  }

  /* ---------- one recording ---------- */

  function openRec(id) {
    R.sel = id;
    R.renaming = false;
    show("#screen-rec");
    A.renderSync();
    renderDetail();
    window.scrollTo(0, 0);
    tick();
  }

  function card(title, link) {
    const c = el("section", "rc-card");
    const head = el("div", "rc-card-head");
    head.append(el("h2", null, title));
    if (link) head.append(link);
    c.append(head);
    return c;
  }

  function linkBtn(text, href, cls) {
    const a = el("a", cls || "btn btn-small", text);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    return a;
  }

  function line(text, cls) {
    return el("div", cls || "rc-line", text);
  }

  function renderDetail() {
    const box = $("#rc-detail");
    box.replaceChildren();
    const r = R.doc && R.doc.recordings.find((x) => x.id === R.sel);
    $("#rc-detail-title").textContent = r ? shownTitle(r) : "Recording";
    const pc = pcLine();
    const pcEl = $("#rc-detail-pc");
    pcEl.className = `pc-status ${pc.cls}`;
    pcEl.textContent = pc.text;
    if (!r) {
      box.append(el("div", "empty-state", R.doc ? "This recording isn't on the PC's list any more." : "Loading"));
      return;
    }
    box.append(hero(r), backupCard(r), clipsCard(r), marksCard(r), driveCard(r));
  }

  function hero(r) {
    const h = el("section", "rc-hero");
    const title = el("h1", "rc-title", shownTitle(r));
    const ren = pending(r.id, "rename");
    h.append(title);
    h.append(el("div", "rc-meta", [kindLabel(r), when(r.recorded_at), r.duration ? fmtTime(r.duration) : "length unknown",
      r.bytes ? `${size(r.bytes)} on ${drive()}` : `nothing left on ${drive()}`].filter(Boolean).join(" · ")));

    const badges = el("div", "rc-badges");
    const [st, cls] = status(r);
    badges.append(el("span", `state ${cls}`, st));
    if (shownKeep(r)) badges.append(el("span", "rc-pill ok", "Kept"));
    if (r.early) badges.append(el("span", "rc-pill warn", "Can go early"));
    if (r.source === "manual") badges.append(el("span", "rc-pill", "Added by hand"));
    if (r.marks && r.marks.state && r.marks.state !== "pc-only") badges.append(el("span", "rc-pill ok", "On phone"));
    h.append(badges);

    if (ren) h.append(line(pcOn() ? "Renaming on the PC…" : "Renames when the PC is on", "rc-line rc-busy"));
    else if (r.youtube_url && r.youtube_title && r.youtube_title !== r.title) {
      h.append(line("Renaming the YouTube upload…", "rc-line rc-busy"));
    }
    for (const w of r.warnings) h.append(el("div", "rc-warn", w));

    const acts = el("div", "rc-actions");
    acts.append(button("btn btn-small", "Rename", () => startRename(r, h)));
    if (r.youtube_url) acts.append(linkBtn("YouTube", r.youtube_url));
    if (r.twitch && r.twitch.url) acts.append(linkBtn("Twitch VOD", r.twitch.url));
    h.append(acts);
    return h;
  }

  function startRename(r, h) {
    R.renaming = true;
    const form = el("form", "rc-rename");
    form.autocomplete = "off";
    const input = el("input", "input");
    input.type = "text";
    input.value = shownTitle(r);
    input.maxLength = 100;
    input.enterKeyHint = "done";
    input.setAttribute("aria-label", "New title");
    const hint = el("div", "rc-line", r.youtube_url ? "The YouTube upload gets the same title." : "Not on YouTube yet; it uploads with this title.");
    const row = el("div", "rc-actions");
    const cancel = button("btn btn-small", "Cancel", () => { R.renaming = false; renderDetail(); });
    const save = el("button", "btn btn-small btn-primary", "Save");
    save.type = "submit";
    row.append(cancel, save);
    form.append(input, hint, row);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const title = input.value.split(/\s+/).filter(Boolean).join(" ");
      R.renaming = false;
      if (!title) return toast("The title can't be empty.");
      if (/[<>]/.test(title)) return toast("YouTube titles can't contain < or >.");
      if (title !== shownTitle(r)) {
        send({ type: "rename", rec: r.id, title });
        toast(pcOn() ? "Renaming. YouTube follows in a few seconds." : "Saved. It renames when the PC is on.");
      }
      renderDetail();
      tick();
    });
    h.replaceChildren(form);
    input.focus();
    input.select();
  }

  function backupCard(r) {
    const c = card("Backup", r.youtube_url ? linkBtn("Watch", r.youtube_url, "btn btn-ghost btn-small") : null);
    const chips = el("div", "rc-chips");
    for (const k of STEPS_DONE.concat(r.keep ? ["keep_copy"] : [])) {
      const s = r.status[k];
      if (s) chips.append(el("span", `rc-chip ${s.state}`, s.text));
    }
    c.append(chips);
    const p = r.pipeline;
    if (p && p.status === "running") {
      c.append(progressBar(r, p));
      if (r.can_stop && !pending(r.id, "stop")) {
        const row = el("div", "rc-actions");
        row.append(button("btn btn-small btn-danger", "Stop compressing", () => {
          if (!window.confirm(`Stop compressing "${shownTitle(r)}"?\n\nThe half-made copy is thrown away; it starts over next time.`)) return;
          send({ type: "stop", rec: r.id });
          toast("Asked the PC to stop it.");
          renderDetail();
        }));
        c.append(row);
      } else if (pending(r.id, "stop")) c.append(line("Stopping…", "rc-line rc-busy"));
    } else if (r.note) {
      c.append(el("div", "rc-warn", r.note));
    }
    if (r.twitch) {
      c.append(line(r.twitch.synced
        ? `Lined up with Twitch${r.twitch.drops ? ` (${plural(r.twitch.drops, "stream drop")})` : ""}`
        : "Not lined up with Twitch yet"));
    }
    const tr = r.transcripts;
    c.append(line(tr ? `Transcripts: ${plural(tr.mic || 0, "mic line")}${tr.vc != null ? `, ${plural(tr.vc, "voice chat line")}` : ""}`
      : "No transcripts yet"));
    if (r.can_retry) {
      const row = el("div", "rc-actions");
      if (pending(r.id, "retry")) row.append(line("Starting…", "rc-line rc-busy"));
      else {
        row.append(button("btn btn-small", "Try again", () => {
          send({ type: "retry", rec: r.id });
          toast("Asked the PC to try again.");
          renderDetail();
        }));
      }
      c.append(row);
    }
    return c;
  }

  function clipsCard(r) {
    const c = card("Clips");
    const clips = r.clips;
    if (clips == null) c.append(line("The PC couldn't read the Stage 1 folder."));
    else if (!clips.length) c.append(line("Nothing cut from this one yet."));
    for (const x of clips || []) {
      const row = el("div", "rc-clip");
      row.append(el("span", "rc-clip-name", x.name));
      for (const t of x.tags) row.append(el("span", "rc-pill", t));
      if (x.edited != null) row.append(el("span", `rc-pill ${x.edited ? "ok" : "todo"}`, x.edited ? "Edited" : "To edit"));
      c.append(row);
    }
    const tw = r.twitch ? r.twitch.clips : [];
    if (tw.length) {
      c.append(el("h3", "rc-sub", `Twitch clips · ${tw.length}`));
      for (const x of tw) {
        const row = el("div", "rc-clip rc-tw");
        const text = el("div", "rc-tw-text");
        text.append(el("span", "rc-clip-name", x.title || "(untitled clip)"));
        const where = x.start == null ? "position pending" : x.outside ? "outside this recording"
          : `${x.aligned ? "at" : "about"} ${fmtTime(x.start)}`;
        text.append(el("span", "rc-tw-meta", `by ${x.creator || "someone"} · ${plural(x.views || 0, "view")} · ${Math.round(x.duration || 0)}s · ${where}`));
        row.append(text);
        if (x.url) row.append(linkBtn("Watch", x.url, "btn btn-ghost btn-small"));
        c.append(row);
      }
    }
    return c;
  }

  function marksCard(r) {
    const c = card("Markers");
    const m = r.marks;
    if (m == null) {
      c.append(line("The PC couldn't read the marker folder."));
      return c;
    }
    if (!m.clip_id) {
      c.append(line("No markers yet. Add them on the PC while cutting, or send it to the phone from the PC's Recordings page."));
      return c;
    }
    const head = el("div", "rc-line");
    head.append(el("b", null, m.markers ? plural(m.markers, "marker") : "No markers yet"));
    const state = m.state === "pc-only" ? ["PC only", ""]
      : m.processing || m.state === "processing" ? [m.progress ? `Sending ${Math.round(m.progress * 100)}%` : "Sending to phone", "warn"]
      : m.state === "ready" ? ["On phone", "ok"] : m.state === "needs-update" ? ["Send again from the PC", "bad"] : ["Phone failed", "bad"];
    head.append(" ", el("span", `rc-pill ${state[1]}`, state[0]));
    c.append(head);
    if (m.vod_title) c.append(line(`Twitch: ${m.vod_title}`));
    if (m.state === "failed" && m.error) c.append(el("div", "rc-warn", m.error));
    const row = el("div", "rc-actions");
    if (m.state === "ready") row.append(button("btn btn-small btn-primary", "Open in Markers", () => A.openMarkerClip(m.clip_id, "markers", () => openRec(r.id))));
    row.append(button("btn btn-small", "Script", () => A.openMarkerClip(m.clip_id, "script", () => openRec(r.id))));
    c.append(row);
    return c;
  }

  function clock(label, x, isCompressed) {
    const s = el("div", "rc-clock");
    if (!isCompressed && x.here) {
      s.textContent = x.waiting_for && x.waiting_for.length
        ? `${label}: deletes itself once backed up (waiting on ${x.waiting_for.join(", ")})`
        : `${label}: backed up, deletes itself on the next pass`;
    } else if (x.deleted_at) {
      s.textContent = `${label}: deleted ${shortDay(x.deleted_at)}${x.deleted_by === "outside" ? " (outside the app)" : ""}`;
      s.classList.add("gone");
    } else if (!x.here) {
      s.textContent = isCompressed ? `${label}: ${x.made ? "missing" : "not made yet"}` : `${label}: not on ${drive()}`;
      s.classList.add("gone");
    } else if (x.days_left <= 0) {
      s.textContent = `${label}: due since ${shortDay(x.due_at)}`;
      s.classList.add("due");
    } else {
      s.textContent = `${label}: ${plural(x.days_left, "day")} left (${shortDay(x.due_at)})`;
      if (x.days_left <= R.doc.warn_days) s.classList.add("soon");
    }
    return s;
  }

  function driveCard(r) {
    const c = card(`On ${drive()}`);
    c.append(clock("Raw", r.raw, false), clock("Compressed", r.compressed, true));
    if (r.archive_pending) c.append(line("Archiving: the video is deleted once its backup is done. Cancel it on the PC."));
    const keep = shownKeep(r);
    const row = el("div", "rc-actions");
    const b = button(`btn btn-small${keep ? " rc-keep-on" : ""}`, keep ? "Kept" : "Keep", () => {
      send({ type: "keep", rec: r.id, keep: !keep });
      renderDetail();
    });
    if (!r.can_keep && !keep) b.setAttribute("aria-disabled", "true");
    row.append(b);
    c.append(row);
    c.append(line(keep ? "Kept: its compressed copy is saved to Dropbox for good. Tap to stop keeping it."
      : r.can_keep ? "Keep saves its compressed copy to Dropbox for good." : "Nothing full quality left on the PC to keep."));
    c.append(line("Archive and Delete are on the PC's Recordings page.", "rc-line muted small"));
    return c;
  }

  /* ---------- wiring ---------- */

  $("#home-recs").addEventListener("click", showList);
  $("#rc-home").addEventListener("click", () => { clearTimeout(R.timer); A.showHome(); });
  $("#rc-refresh").addEventListener("click", tick);
  $("#rc-back").addEventListener("click", showList);

  window.MSRECS = {
    reset() {
      R.doc = null;
      sent = {};
      store.set("rc.sent", sent);
    },
  };
})();
