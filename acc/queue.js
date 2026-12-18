/* The Clip Catcher queue (2026-12-17): the header button left of Settings.

   Shows what the after-stream worker (catcher.py watch) is doing right now,
   with progress and time left, and what it does next in its own order: oldest
   recording first, every step of one before the next. Recordings that only
   have quick steps left fold into one line so the long work stays readable.
   The badge counts recordings with long work left (the one running included).

   Read-only, from /api/catcher/queue. Polls every 4 s while open, every 20 s
   while closed, and not at all while the tab is hidden. PC only: on the desk
   Editor (S.config.desk) the button is hidden and nothing polls. */

const Q = { data: null, err: null, timer: null, open: false, html: "" };

const qEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// 16594 -> "4h 37m", 1795 -> "30m"
function qLen(sec) {
  if (sec == null) return "";
  const m = Math.round(sec / 60);
  if (m < 60) return `${Math.max(1, m)}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

// Time left on a running step: "about 8 min left"
function qLeft(sec) {
  if (sec == null) return "";
  if (sec < 60) return "under a minute left";
  const m = Math.round(sec / 60);
  return m < 60 ? `about ${m} min left` : `about ${qLen(sec)} left`;
}

function qAgo(iso) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${qLen(s)} ago`;
}

const qDay = (iso) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
const qStep = (k) => (Q.data?.steps || {})[k] || k;

const Q_STATE = {
  working: ["Working", "on"],
  paused: ["Paused while OBS records", "paused"],
  waiting: ["Starting the next one", "on"],
  idle: ["All caught up", "ok"],
  stopped: ["Worker stopped", "bad"],
};

function qRender() {
  const d = Q.data;
  const badge = $("queueBadge");
  const btn = $("queueBtn");
  if (!d) {
    badge.hidden = true;
    if (Q.err) $("queueState").textContent = "";
    const body = Q.err
      ? `<div class="queue-empty err">Couldn't reach Clip Catcher: ${qEsc(Q.err)}. It tries again in a few seconds.</div>`
      : `<div class="queue-empty dim">Loading&hellip;</div>`;
    if (Q.html !== body) { Q.html = body; $("queueBody").innerHTML = body; }
    return;
  }

  const heavy = d.upnext.filter((r) => r.long.length);
  const quick = d.upnext.filter((r) => !r.long.length);
  const count = heavy.length + (d.current ? 1 : 0);
  const [label, tone] = Q_STATE[d.status] || [d.status, ""];

  badge.hidden = !count && d.status !== "stopped";
  badge.textContent = d.status === "stopped" ? "!" : String(count);
  badge.className = `queue-badge ${tone}`;
  btn.title = d.current
    ? `Clip Catcher: ${qStep(d.current.step)}, ${d.current.title}` + (count > 1 ? ` (+${count - 1} more)` : "")
    : `Clip Catcher: ${label}`;
  const st = $("queueState");
  st.textContent = label;
  st.className = `queue-state ${tone}`;

  let h = "";
  if (d.status === "stopped") {
    h += `<div class="queue-note bad">The worker isn't running (task state: ${qEsc(d.worker || "unknown")}), so nothing below moves.
      It starts at logon; to start it now, run <b>Start-ScheduledTask "AirKirby Clip Catcher"</b>.</div>`;
  } else if (d.status === "paused") {
    const rec = d.recording_now.length ? ` (${qEsc(d.recording_now[0].name)})` : "";
    h += `<div class="queue-note">OBS is recording${rec}. Clip Catcher waits so the stream keeps the GPU and the drive, and picks up once it stops.</div>`;
  }

  // Now
  const c = d.current;
  h += `<div class="queue-sec">NOW</div>`;
  if (c) {
    const pct = c.progress != null ? Math.round(c.progress * 100) : null;
    h += `<div class="queue-now">
      <div class="queue-row-top"><span class="queue-name" title="${qEsc(c.title)}">${qEsc(c.title)}</span>
        <span class="dim">${qLen(c.duration)}</span></div>
      <div class="queue-step">${qEsc(c.text)}</div>`;
    if (pct != null) {
      h += `<div class="queue-prog"><div class="bar"><div class="fill" style="width:${pct}%"></div></div>
        <span class="dim">${pct}%${c.eta != null ? ` &middot; ${qLeft(c.eta)}` : ""}</span></div>`;
    } else {
      h += `<div class="queue-prog dim">Started ${qAgo(c.since)}</div>`;
    }
    if (c.left.length) h += `<div class="queue-then dim">Then: ${c.left.map(qStep).map(qEsc).join(" &middot; ")}</div>`;
    h += `</div>`;
  } else {
    h += `<div class="queue-empty dim">${d.status === "stopped" ? "Nothing running." : "Nothing running right now."}</div>`;
  }

  // Up next, in the worker's order
  if (heavy.length) {
    h += `<div class="queue-sec">UP NEXT <span class="dim">oldest recording first</span></div><ol class="queue-list">`;
    for (const r of heavy) {
      h += `<li class="queue-item">
        <div class="queue-row-top"><span class="queue-name" title="${qEsc(r.title)}">${qEsc(r.title)}</span>
          <span class="dim">${qDay(r.recorded_at)} &middot; ${qLen(r.duration)}</span></div>
        <div class="queue-steps dim">${r.long.map(qStep).map(qEsc).join(" &middot; ")}${
          r.steps.length > r.long.length ? ` <span class="queue-more">+${r.steps.length - r.long.length} quick</span>` : ""}</div>
      </li>`;
    }
    h += `</ol>`;
  }
  if (quick.length) {
    h += `<details class="queue-quick"><summary>${quick.length} more with quick steps only (a moment each)</summary><ul>`;
    for (const r of quick) {
      h += `<li><span class="queue-name">${qEsc(r.title)}</span><span class="dim">${r.steps.map(qStep).map(qEsc).join(", ")}</span></li>`;
    }
    h += `</ul></details>`;
  }
  if (!heavy.length && !quick.length && !c) {
    h += `<div class="queue-empty dim">Every recording is compressed, uploaded and backed up.</div>`;
  }

  // Recent worker log
  if (d.recent.length) {
    h += `<div class="queue-sec">RECENT</div><ul class="queue-log">`;
    for (const e of d.recent) {
      const t = e.at.slice(11, 16);
      h += `<li class="${e.level === "INFO" ? "" : "bad"}"><span class="dim">${t}</span><span>${qEsc(e.text)}</span></li>`;
    }
    h += `</ul>`;
  }

  // Keep an opened "quick steps" list open across refreshes.
  const wasOpen = $("queueBody").querySelector(".queue-quick")?.open;
  if (Q.html !== h) {
    Q.html = h;
    $("queueBody").innerHTML = h;
    if (wasOpen) { const q = $("queueBody").querySelector(".queue-quick"); if (q) q.open = true; }
  }
}

async function qLoad() {
  clearTimeout(Q.timer);
  if (!document.hidden) {
    try {
      Q.data = await api("/api/catcher/queue");
      Q.err = null;
    } catch (e) {
      Q.err = e.message;
      if (Q.open) Q.data = null;
    }
    qRender();
  }
  Q.timer = setTimeout(qLoad, Q.open ? 4000 : 20000);
}

function qToggle(open) {
  Q.open = open;
  $("queuePop").hidden = !open;
  $("queueBtn").setAttribute("aria-expanded", String(open));
  if (open) qLoad();
}

function qStart() {
  if (!S.config) { setTimeout(qStart, 300); return; }
  if (S.config.desk) { $("queueBtn").closest(".queue-wrap").hidden = true; return; }
  $("queueBtn").addEventListener("click", (e) => { e.stopPropagation(); qToggle($("queuePop").hidden); });
  document.addEventListener("click", (e) => {
    if (Q.open && !e.target.closest(".queue-wrap")) qToggle(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && Q.open) { qToggle(false); $("queueBtn").focus(); }
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) qLoad(); });
  qLoad();
}
qStart();
