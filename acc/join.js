/* Clip Editor -- Add clip: another clip from the stack, into this one.

   Aaron's ask (2026-12-14): while editing one clip, bring another clip from
   the stack (the Clips page's folders) in and turn the two into one. The
   editor reads one file, so the server makes one: live.join_clips writes
   "<this> + <that>" next to this clip and leaves both originals alone. The
   joined clip then opens in the same format with this timeline as it was,
   and the other clip's footage goes on it: at the end, or at the playhead,
   where it's put in Premiere's insert way and pushes everything after it
   along (sqInsertPiece). It comes in cut the way it is cut in this format,
   if it has been; else whole. One undo takes it back off the timeline (the
   joined file stays). */

const JN = { where: "end", busy: false, q: "", groups: null };
try { JN.where = localStorage.getItem("live.joinWhere") === "playhead" ? "playhead" : "end"; } catch {}
// What initSequence puts on the joined clip's timeline once it opens.
let JN_PENDING = null;            // {path, at, pieces, name, offset}

function jnHide() {
  if (JN.busy) return;            // the status line stays up while it works
  $("jnMenu").hidden = true;
}

function jnStatus(text, error) {
  const el = $("jnStatus");
  if (!el) return;
  el.textContent = text || "";
  el.hidden = !text;
  el.classList.toggle("error-text", !!error);
}

async function jnOpen() {
  const m = $("jnMenu");
  m.hidden = false;
  jnRender();
  try {
    JN.groups = (await api("/api/queue")).groups || [];
  } catch (e) {
    JN.groups = [];
    jnRender();
    return jnStatus("Couldn't load the clips: " + e.message, true);
  }
  jnRender();
  requestAnimationFrame(() => $("jnSearch")?.focus());
}

function jnRender() {
  const m = $("jnMenu");
  if (!m) return;
  const keep = $("jnStatus")?.textContent || "";
  m.innerHTML = "";
  const el = (tag, cls, text) => phoneEl(tag, cls, text);

  // Where it goes.
  const where = el("div", "jn-where");
  where.append(el("span", "dim", "Put it"));
  for (const [v, label, title] of [
    ["end", "At the end", "After everything on the timeline"],
    ["playhead", "At the playhead", "Where the playhead is, pushing what's after it along (Premiere's insert)"],
  ]) {
    const b = el("button", "jn-pick", label);
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-pressed", String(JN.where === v));
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      JN.where = v;
      try { localStorage.setItem("live.joinWhere", v); } catch {}
      jnRender();
    });
    where.append(b);
  }
  m.append(where);

  const search = el("input", "jn-search");
  search.id = "jnSearch";
  search.type = "text";
  search.placeholder = "Find a clip";
  search.spellcheck = false;
  search.value = JN.q;
  search.addEventListener("input", () => { JN.q = search.value; jnRenderList(); });
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.stopPropagation(); JN.busy || jnHide(); }
    if (e.key === "Enter") { e.preventDefault(); $("jnList")?.querySelector(".ov-menu-item")?.click(); }
  });
  m.append(search);

  const status = el("div", "jn-status dim");
  status.id = "jnStatus";
  status.hidden = true;
  m.append(status);
  if (keep) jnStatus(keep);

  const list = el("div", "jn-list");
  list.id = "jnList";
  m.append(list);
  jnRenderList();
}

function jnRenderList() {
  const list = $("jnList");
  if (!list) return;
  list.innerHTML = "";
  if (!JN.groups) {
    list.append(phoneEl("div", "ov-menu-empty dim", "Loading the clips…"));
    return;
  }
  const here = normPath(S.clip?.path);
  const q = JN.q.trim().toLowerCase();
  // This clip's own folder first: the other clips of the same stream.
  const mine = (g) => g.clips.some((c) => normPath(c.path) === here);
  const groups = [...JN.groups].sort((a, b) => mine(b) - mine(a));
  let shown = 0;
  for (const g of groups) {
    const clips = g.clips.filter((c) => normPath(c.path) !== here
      && (!q || c.name.toLowerCase().includes(q) || c.file.toLowerCase().includes(q)));
    if (!clips.length) continue;
    list.append(phoneEl("div", "ov-menu-head", g.vod));
    for (const c of clips) {
      const b = phoneEl("button", "ov-menu-item jn-clip");
      b.type = "button";
      b.disabled = JN.busy;
      b.title = `Put ${c.file} ${JN.where === "end" ? "at the end of this one" : "in at the playhead"}`;
      b.append(phoneEl("span", "jn-name", c.name));
      b.append(phoneEl("span", "jn-meta dim", `${Math.max(1, Math.round(c.size / 1e6))} MB`));
      b.addEventListener("click", (e) => { e.stopPropagation(); jnJoin(c); });
      list.append(b);
      shown++;
    }
  }
  if (!shown) list.append(phoneEl("div", "ov-menu-empty dim", q ? "No clip by that name." : "No other clips in the stack."));
}

async function jnJoin(c) {
  if (JN.busy || !SQ.on || !S.clip) return;
  JN.busy = true;
  jnRenderList();
  const at = JN.where === "playhead" ? SQ.t : null;
  const fmt = S.format;
  jnStatus(`Joining ${c.name}…`);
  try {
    if (SQ.playing) sqPause();
    if (SQ.lookBefore) sqLookCommit();
    txFlush();
    await sqSaveNow();                    // this timeline is what the joined clip starts from
    const res = await post("/api/live/join", { path: S.clip.path, other: c.path, format: fmt });
    const job = await pollJob(res.job_id, (p) => jnStatus(`Joining ${c.name}… ${Math.round(p * 100)}%`));
    const r = job.result;
    JN_PENDING = { path: r.path, at, pieces: r.pieces || [], name: c.name, offset: r.offset };
    JN.busy = false;
    jnStatus("");
    jnHide();
    teardownEditor();                     // saves; the joined clip opens fresh
    await openClip({ name: r.name, file: r.file, path: r.path }, fmt);
    if (!E.active) { show("clips"); loadCutClips(); }     // it couldn't open (openClip said why)
  } catch (e) {
    JN.busy = false;
    JN_PENDING = null;
    if (/not found/i.test(e.message)) jnStatus("This needs a restart of the clip editor (close it and open it again).", true);
    else jnStatus("Couldn't join them: " + e.message, true);
    jnRenderList();
  }
}

/* initSequence, once the joined clip's timeline is up: the other clip's
   parts go on, as one undo step. `saved` is the edit that opened (this
   timeline, carried over); without one the timeline opened on the whole
   joined file, so it's first cut back to the first clip. */
function jnApplyPending(saved) {
  const pend = JN_PENDING;
  JN_PENDING = null;
  if (!pend || normPath(pend.path) !== normPath(S.clip?.path) || !pend.pieces.length) return;
  if (!saved && SQ.pieces.length === 1) SQ.pieces[0].out = Math.min(SQ.pieces[0].out, pend.offset);
  const dur = S.meta.dur;
  let first = null;
  sqEdit(() => {
    let T = pend.at == null ? sqDur() : clamp(pend.at, 0, sqDur());
    // Parts with no look of their own take the one on the footage they go next to.
    const loc = sqLocate(Math.max(0, Math.min(T, sqDur()) - 1e-3));
    const look = (SQ.pieces[loc.k] || SQ.pieces[SQ.pieces.length - 1])?.look || sqStartLook();
    for (const p of pend.pieces) {
      const np = { id: sqId(), in: Math.max(0, +p.in), out: Math.min(dur, +p.out), gap: 0, speed: sqSpeed(p),
                   look: p.look && typeof p.look === "object" ? sqClone(p.look) : sqClone(look) };
      if (np.out - np.in < sqFrame() * 0.5) continue;
      // Its parts go in back to back (gaps it had between them close up).
      const s = sqInsertPiece(np, T);
      T = s + sqLen(np);
      if (!first) first = { id: np.id, start: s };
    }
    if (first) SQ.sel = { kind: "piece", id: first.id };
  });
  if (!first) return;
  sqFit();
  sqSeek(first.start);
  sqFlash(`${pend.name} is in, ${pend.at == null ? "at the end" : "at the playhead"}. Ctrl+Z takes it back off the timeline.`);
}

$("sqAddClip").addEventListener("click", (e) => {
  e.stopPropagation();
  e.currentTarget.blur();
  if (!$("jnMenu").hidden) return jnHide();
  ovHideMenu();
  jnOpen();
});
document.addEventListener("pointerdown", (e) => {
  const m = $("jnMenu");
  if (m && !m.hidden && !m.contains(e.target) && e.target !== $("sqAddClip")) jnHide();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("jnMenu").hidden) jnHide(); });
