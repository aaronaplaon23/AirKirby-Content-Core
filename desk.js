"use strict";

/* AirKirby Markers, the desk page: the phone app's marking, built for a
   desktop screen, for Aaron's shorts editor (2026-12-14). It reads and writes
   the same Marker Sync Dropbox folder as the phone and the clip editor, in the
   same formats, so markers made here are Aaron's markers too. Clips are asked
   for through editor/inbox and cut on Aaron's PC (clip-editor/editor_clips.py),
   then downloaded from Dropbox.

   What it doesn't have, on purpose: the phone's Recordings controls (rename,
   keep, stop), Edit, Script, and making or changing tags. Its saved data uses
   its own "dk." keys, so it never mixes with the phone app's on one browser. */

(() => {
  const CFG = window.MARKER_SYNC_CONFIG || {};
  const APP_KEY = String(CFG.dropboxAppKey || "").trim();
  const API = CFG.apiBase || "https://api.dropboxapi.com";
  const CONTENT = CFG.contentBase || "https://content.dropboxapi.com";
  const AUTHORIZE = CFG.authorizeUrl || "https://www.dropbox.com/oauth2/authorize";
  const VOD_DAYS = 60;                 // Twitch keeps past broadcasts about this long
  const PC_ON_S = 180;                 // the PC rewrites editor/state.json at least every minute

  /* ---------- helpers ---------- */

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function button(cls, text, onClick) {
    const b = el("button", cls, text);
    b.type = "button";
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }

  function fmtTime(sec, tenths) {
    sec = Math.max(0, Number(sec) || 0);
    if (tenths) sec = Math.floor(sec * 10 + 1e-6) / 10;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const ss = tenths ? s.toFixed(1).padStart(4, "0") : String(Math.floor(s)).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  }
  const fmtLen = (sec) => (sec < 60 ? `${sec.toFixed(1)}s` : fmtTime(sec));
  const fmtWhen = (iso) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const fmtDay = (iso) => new Date(iso).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  const fmtMB = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
  const stripExt = (name) => String(name || "").replace(/\.[^.]+$/, "");
  const parseJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
  const ageS = (iso) => (Date.now() - Date.parse(iso)) / 1000;
  const newId = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  const store = {
    get(k, d = null) {
      try { const v = localStorage.getItem("dk." + k); return v == null ? d : JSON.parse(v); } catch { return d; }
    },
    set(k, v) { try { localStorage.setItem("dk." + k, JSON.stringify(v)); } catch { /* full or blocked */ } },
    del(k) { try { localStorage.removeItem("dk." + k); } catch { /* ignore */ } },
  };

  function typing(t) {
    t = t || document.activeElement;
    return !!t && (t.tagName === "TEXTAREA" || (t.tagName === "INPUT" && !["checkbox", "range", "radio"].includes(t.type)));
  }

  /* ---------- toast ---------- */

  let toastTimer = 0;
  function toast(text, action) {
    const t = $("#toast");
    t.replaceChildren(el("span", null, text));
    if (action) {
      t.append(button("", action.label, () => {
        t.hidden = true;
        action.run();
      }));
    }
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, action ? 7000 : 3500);
  }

  /* ---------- errors ---------- */

  class AuthError extends Error {}
  class NetError extends Error {}
  class ApiError extends Error {
    constructor(status, summary) {
      super(summary || `Dropbox error ${status}`);
      this.status = status;
      this.summary = summary || "";
    }
  }
  const notFound = (e) => e instanceof ApiError && e.status === 409 && /not_found/.test(e.summary);

  function errText(e) {
    if (e instanceof NetError) return "Can't reach Dropbox. Check your connection and try again.";
    if (e instanceof AuthError) return "Dropbox needs you to sign in again.";
    return (e && e.message) || String(e);
  }

  /* ---------- Dropbox sign-in (PKCE, paste-the-code) ----------
     The editor makes the link here (the secret half stays in this browser),
     Aaron opens it while signed in to his own Dropbox and sends back the code.
     The app only reaches its own app folder, not the rest of Aaron's Dropbox. */

  function b64url(bytes) {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  async function tokenRequest(body) {
    let r;
    try {
      r = await fetch(`${API}/oauth2/token`, { method: "POST", body });
    } catch (e) {
      throw new NetError(e.message);
    }
    let j = {};
    try { j = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) {
      const msg = j.error_description || j.error || `Dropbox said ${r.status}`;
      if (j.error === "invalid_grant") {
        if (body.get("grant_type") === "refresh_token") store.del("auth");
        throw new AuthError(msg);
      }
      throw new ApiError(r.status, msg);
    }
    return j;
  }

  const auth = {
    refreshing: null,
    data() { return store.get("auth"); },
    signedIn() { const a = this.data(); return !!(a && a.refresh); },

    async authorizeUrl() {
      let verifier = store.get("pkce");
      if (!verifier) {
        verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
        store.set("pkce", verifier);
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const q = new URLSearchParams({
        client_id: APP_KEY, response_type: "code", code_challenge: b64url(new Uint8Array(digest)),
        code_challenge_method: "S256", token_access_type: "offline",
      });
      return `${AUTHORIZE}?${q}`;
    },

    async finish(code) {
      const verifier = store.get("pkce");
      if (!verifier) throw new Error("Copy the sign-in link first (step 1), then paste the code it gives.");
      const j = await tokenRequest(new URLSearchParams({
        code: code.trim(), grant_type: "authorization_code", code_verifier: verifier, client_id: APP_KEY,
      }));
      store.set("auth", { refresh: j.refresh_token, access: j.access_token, exp: Date.now() + (j.expires_in - 120) * 1000 });
      store.del("pkce");
    },

    async token(force) {
      const a = this.data();
      if (!a || !a.refresh) throw new AuthError("Not connected");
      if (!force && a.access && Date.now() < a.exp) return a.access;
      if (!this.refreshing) {
        this.refreshing = (async () => {
          try {
            const j = await tokenRequest(new URLSearchParams({
              grant_type: "refresh_token", refresh_token: a.refresh, client_id: APP_KEY,
            }));
            const cur = this.data() || a;
            cur.access = j.access_token;
            cur.exp = Date.now() + (j.expires_in - 120) * 1000;
            store.set("auth", cur);
            return cur.access;
          } finally {
            this.refreshing = null;
          }
        })();
      }
      return this.refreshing;
    },
  };

  /* ---------- Dropbox API ---------- */

  const headerJson = (obj) =>
    JSON.stringify(obj).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

  async function call(url, init, retried) {
    const token = await auth.token();
    let r;
    try {
      r = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } });
    } catch (e) {
      throw new NetError(e.message);
    }
    if (r.status === 401 && !retried) {
      await auth.token(true);
      return call(url, init, true);
    }
    if (r.status === 429 && !retried) {
      await sleep(1000 * (Number(r.headers.get("Retry-After")) || 2));
      return call(url, init, true);
    }
    if (!r.ok) {
      let summary = "";
      try {
        const t = await r.text();
        summary = (parseJson(t) || {}).error_summary || t;
      } catch { /* no body */ }
      if (r.status === 401) throw new AuthError(summary);
      throw new ApiError(r.status, String(summary).slice(0, 300));
    }
    return r;
  }

  const dbx = {
    async rpc(name, args) {
      const r = await call(`${API}/2/${name}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args),
      });
      return r.json();
    },
    download(path) {
      return call(`${CONTENT}/2/files/download`, { method: "POST", headers: { "Dropbox-API-Arg": headerJson({ path }) } });
    },
    async upload(path, text) {
      const r = await call(`${CONTENT}/2/files/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "Dropbox-API-Arg": headerJson({ path, mode: "overwrite", mute: true, autorename: false }),
        },
        body: new Blob([text]),
      });
      return r.json();
    },
    async list(path, recursive) {
      let res;
      try {
        res = await this.rpc("files/list_folder", { path, recursive: !!recursive, include_deleted: false });
      } catch (e) {
        if (notFound(e)) return [];
        throw e;
      }
      const out = res.entries.slice();
      while (res.has_more) {
        res = await this.rpc("files/list_folder/continue", { cursor: res.cursor });
        out.push(...res.entries);
      }
      return out;
    },
    async meta(path) {
      try { return await this.rpc("files/get_metadata", { path }); } catch (e) { if (notFound(e)) return null; throw e; }
    },
    async remove(path) {
      try { await this.rpc("files/delete_v2", { path }); } catch (e) { if (!notFound(e)) throw e; }
    },
    async link(path) {
      return (await this.rpc("files/get_temporary_link", { path })).link;
    },
  };

  /* ---------- small-file cache, keyed by Dropbox rev ---------- */

  const cache = {
    map: store.get("cache", {}) || {},
    timer: 0,
    get(entry) {
      const c = this.map[entry.path_lower];
      return c && c.rev === entry.rev ? c.text : null;
    },
    put(pathLower, rev, text) { this.map[pathLower] = { rev, text }; this.persist(); },
    drop(pathLower) { delete this.map[pathLower]; this.persist(); },
    retain(paths) {
      for (const k of Object.keys(this.map)) if (k.startsWith("/clips/") && !paths.has(k)) delete this.map[k];
      this.persist();
    },
    persist() {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => store.set("cache", this.map), 400);
    },
  };

  async function readText(entry) {
    const hit = cache.get(entry);
    if (hit != null) return hit;
    const r = await dbx.download(entry.path_display || entry.path_lower);
    const text = await r.text();
    cache.put(entry.path_lower, entry.rev, text);
    return text;
  }

  async function readJsonAt(path) {
    const m = await dbx.meta(path);
    return m ? parseJson(await readText(m)) : null;
  }

  async function pool(items, n, fn) {
    let i = 0;
    const worker = async () => { while (i < items.length) await fn(items[i++]); };
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  }

  /* ---------- outbox: every write lands here first, then goes to Dropbox ----------
     Survives a reload or a dropped connection; a later write to the same file
     replaces a queued one. */

  const outbox = {
    ops: store.get("outbox", []) || [],
    inflight: null,
    timer: 0,
    backoff: 2000,
    failing: false,

    save() { store.set("outbox", this.ops); renderSync(); },
    put(path, text) { this.add({ kind: "put", path, text }); },
    del(path) { this.add({ kind: "del", path }); },
    add(op) {
      op.seq = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const key = op.path.toLowerCase();
      this.ops = this.ops.filter((o) => o.path.toLowerCase() !== key || o.seq === this.inflight);
      this.ops.push(op);
      this.save();
      this.flush();
    },
    pendingFor(prefix) {
      const p = prefix.toLowerCase();
      return this.ops.filter((o) => o.path.toLowerCase().startsWith(p));
    },
    async flush() {
      if (this.inflight || !this.ops.length || !auth.signedIn()) return;
      clearTimeout(this.timer);
      const op = this.ops[0];
      this.inflight = op.seq;
      renderSync();
      let retry = false;
      try {
        if (op.kind === "put") {
          const meta = await dbx.upload(op.path, op.text);
          cache.put(meta.path_lower, meta.rev, op.text);
        } else {
          await dbx.remove(op.path);
          cache.drop(op.path.toLowerCase());
        }
        this.ops = this.ops.filter((o) => o.seq !== op.seq);
        this.failing = false;
        this.backoff = 2000;
      } catch (e) {
        if (e instanceof AuthError) {
          this.inflight = null;
          this.save();
          needSignIn();
          return;
        }
        if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429) {
          this.ops = this.ops.filter((o) => o.seq !== op.seq);
          toast(`A change couldn't be saved: ${e.summary || e.message}`);
        } else {
          retry = true;
          this.failing = true;
        }
      }
      this.inflight = null;
      this.save();
      if (retry) {
        this.timer = setTimeout(() => this.flush(), this.backoff);
        this.backoff = Math.min(60000, this.backoff * 2);
      } else if (this.ops.length) {
        this.flush();
      }
    },
  };

  function renderSync() {
    const n = outbox.ops.length;
    let cls = "";
    let text = "All saved";
    if (n && (outbox.failing || !navigator.onLine)) {
      cls = "offline";
      text = `${navigator.onLine ? "Retrying" : "Offline"}, ${n} waiting`;
    } else if (n || outbox.inflight) {
      cls = "saving";
      text = "Saving";
    }
    for (const s of $$("[data-sync]")) {
      s.className = cls ? `sync ${cls}` : "sync";
      s.textContent = text;
    }
  }
  window.addEventListener("online", () => { renderSync(); outbox.flush(); });
  window.addEventListener("offline", renderSync);
  window.addEventListener("beforeunload", (ev) => {
    if (outbox.ops.length) {
      ev.preventDefault();
      ev.returnValue = "";
    }
  });

  /* ---------- screens ---------- */

  let current = null;
  function show(id) {
    for (const s of $$(".screen")) s.hidden = s.id !== id;
    current = id;
  }

  function needSignIn() {
    if (current === "screen-work") closeWork();
    showConnect("Dropbox signed you out. Ask Aaron for a new code (same steps as before).");
  }

  async function showConnect(msg) {
    show("screen-connect");
    const err = $("#cn-error");
    err.hidden = !msg;
    err.textContent = msg || "";
    $("#cn-open").href = await auth.authorizeUrl();
  }

  $("#cn-copy").addEventListener("click", async () => {
    const url = await auth.authorizeUrl();
    $("#cn-open").href = url;
    try {
      await navigator.clipboard.writeText(url);
      toast("Copied. Send it to Aaron.");
    } catch {
      window.prompt("Copy this link and send it to Aaron:", url);
    }
  });

  $("#cn-go").addEventListener("click", connect);
  $("#cn-code").addEventListener("keydown", (ev) => { if (ev.key === "Enter") connect(); });

  async function connect() {
    const code = $("#cn-code").value.trim();
    const err = $("#cn-error");
    err.hidden = true;
    if (!code) {
      err.textContent = "Paste the code Aaron sent you first.";
      err.hidden = false;
      return;
    }
    $("#cn-go").disabled = true;
    try {
      await auth.finish(code);
      $("#cn-code").value = "";
      outbox.flush();
      showList();
    } catch (e) {
      err.textContent = e instanceof AuthError
        ? "That code didn't work. Codes only work once and only with this browser's link: copy the link again, send it to Aaron, and paste the new code."
        : errText(e);
      err.hidden = false;
    } finally {
      $("#cn-go").disabled = false;
    }
  }

  $("#sign-out").addEventListener("click", () => {
    const n = outbox.ops.length;
    if (n && !window.confirm(`${n} change(s) haven't reached Dropbox yet and will be lost. Sign out anyway?`)) return;
    outbox.ops = [];
    outbox.save();
    store.del("auth");
    store.del("cache");
    cache.map = {};
    recs = [];
    showConnect();
  });

  /* ---------- tags (read only here: Aaron makes them) ---------- */

  let tags = [];
  const cleanName = (s) => String(s || "").trim().replace(/\s+/g, " ");
  const legacyTagId = (name) => `n:${cleanName(name).toLowerCase()}`;
  const tagById = (id) => tags.find((t) => t.id === id) || null;

  const COLORS = [
    { id: "", label: "Default", hex: "#e3b341" },
    { id: "red", label: "Red", hex: "#f87171" },
    { id: "orange", label: "Orange", hex: "#fb923c" },
    { id: "green", label: "Green", hex: "#4ade80" },
    { id: "cyan", label: "Cyan", hex: "#22d3ee" },
    { id: "blue", label: "Blue", hex: "#60a5fa" },
    { id: "purple", label: "Purple", hex: "#a78bfa" },
    { id: "pink", label: "Pink", hex: "#f472b6" },
  ];
  const cleanColor = (c) => (c && COLORS.some((x) => x.id === c) ? c : "");
  const colorHex = (id) => (COLORS.find((c) => c.id === (id || "")) || COLORS[0]).hex;

  async function loadTags() {
    const data = await readJsonAt("/tags.json");
    const out = [];
    for (const t of (data && Array.isArray(data.tags) ? data.tags : [])) {
      const name = cleanName(t && t.name);
      if (!name) continue;
      out.push({ id: String(t.id || "") || legacyTagId(name), name, suffix: cleanName(t.suffix), color: cleanColor(t.color) });
    }
    tags = out;
  }

  function markerTagRefs(m) {
    const raw = Array.isArray(m.tags) ? m.tags : m.tag ? [{ name: m.tag, suffix: m.tag_suffix }] : [];
    const out = [];
    for (const r of raw) {
      if (!r) continue;
      const name = cleanName(r.name);
      const id = String(r.id || "") || (name ? legacyTagId(name) : "");
      if (id && !out.some((x) => x.id === id)) out.push({ id, name, suffix: cleanName(r.suffix) });
    }
    return out;
  }

  function markerTags(m) {
    return markerTagRefs(m).map((r) => tagById(r.id)
      || tags.find((t) => r.name && t.name.toLowerCase() === r.name.toLowerCase()) || r);
  }

  function setMarkerTags(m, list) {
    const order = (t) => {
      const i = tags.findIndex((x) => x.id === t.id);
      return i < 0 ? 1e9 : i;
    };
    const sorted = list.slice().sort((a, b) => order(a) - order(b));
    m.tags = sorted.map((t) => ({ id: t.id, name: t.name, suffix: t.suffix }));
    m.tag = sorted.length ? sorted[0].name : null;
    m.tag_suffix = sorted.length ? sorted[0].suffix : null;
    m.version = 3;
  }

  /* ---------- the PC's clip state (editor/state.json) ---------- */

  let pcState = null;                  // what editor_clips.py last wrote
  let asked = store.get("asked", []) || [];    // [{id, clip_id, markers, at}] sent, maybe not seen by the PC yet

  async function loadPcState() {
    try {
      pcState = await readJsonAt("/editor/state.json");
    } catch (e) {
      if (e instanceof AuthError) throw e;
    }
    // A request the PC has answered (or that is over a day old) stops counting as pending.
    const seen = new Set([...((pcState && pcState.clips) || []).map((c) => String(c.id).split("-")[0]),
      ...((pcState && pcState.requests) || [])]);
    const before = asked.length;
    asked = asked.filter((a) => !seen.has(a.id) && ageS(a.at) < 86400);
    if (asked.length !== before) store.set("asked", asked);
    for (const k of $$("[data-keep-days]")) k.textContent = String((pcState && pcState.keep_days) || 14);
    renderPc();
  }

  function pcInfo() {
    if (!pcState) return { cls: "off", text: "Aaron's PC hasn't set this up yet", hint: "Clips you ask for wait until it has." };
    const seen = pcState.pc && pcState.pc.seen_at;
    const on = seen && ageS(seen) < PC_ON_S;
    if (!on) {
      return { cls: "off", text: "Aaron's PC is off", hint: `Last on ${seen ? fmtWhen(seen) : "a while ago"}. Clips you ask for are cut when it's back on.` };
    }
    if (pcState.pc.waiting) return { cls: "wait", text: "Aaron's PC is on, waiting", hint: pcState.pc.waiting };
    return { cls: "on", text: "Aaron's PC is on", hint: "Clips you ask for are cut within a minute or two." };
  }

  function renderPc() {
    const info = pcInfo();
    for (const id of ["#list-pc", "#work-pc"]) {
      const s = $(id);
      s.className = `pc-state ${info.cls}`;
      s.textContent = info.text;
      s.title = info.hint;
    }
    renderAllClips();
    if (current === "screen-work") {
      renderSendList();
      renderWorkClips();
      renderMarkers();
    }
  }

  const STATUS = {
    queued: ["Waiting for the PC", "busy"], cutting: ["Cutting", "busy"], uploading: ["Uploading", "busy"],
    ready: ["Ready", "ok"], failed: ["Failed", "bad"], cancelled: ["Cancelled", "bad"], removed: ["Expired", ""],
  };

  // The PC's clips, newest first; for one recording if clipId is given.
  function pcClips(clipId) {
    const list = ((pcState && pcState.clips) || []).filter((c) => !clipId || c.clip_id === clipId);
    return list.slice().sort((a, b) => String(b.asked_at).localeCompare(String(a.asked_at)));
  }

  // The newest thing the PC (or a pending request) says about a marker's clip.
  function markerClipState(clipId, m) {
    const r = mRegion(m);
    const pc = pcClips(clipId).find((c) => c.marker_id === m.id && c.status !== "removed");
    if (pc && r && pc.in != null && (Math.abs(pc.in - r[0]) > 0.05 || Math.abs(pc.out - r[1]) > 0.05)
        && pc.status !== "failed") {
      return { status: "changed", pc };
    }
    if (asked.some((a) => a.clip_id === clipId && a.markers.includes(m.id) && (!pc || a.at > pc.asked_at))) {
      return { status: "asked" };
    }
    return pc ? { status: pc.status, pc } : null;
  }

  function dlRow(c, withRecording) {
    const row = el("div", "dl");
    const name = el("span", "dl-name", c.name || "(no note)");
    name.title = c.name || "";
    row.append(name);
    const acts = el("span", "dl-acts");
    const [label, cls] = STATUS[c.status] || [c.status, ""];
    const busy = (c.status === "cutting" || c.status === "uploading") && c.progress != null;
    acts.append(el("span", `pill ${cls}`, busy ? `${label} ${Math.round(c.progress * 100)}%` : label));
    if (c.status === "ready" && c.remote) {
      acts.append(button("btn primary small", "Download", (ev) => download(c, ev.currentTarget)));
    }
    if (["ready", "failed", "cancelled", "removed"].includes(c.status)) {
      const x = button("btn ghost small", "Remove", () => forget([c]));
      x.title = c.status === "ready" ? "Done with it: take it off this list and off Dropbox" : "Take it off this list";
      acts.append(x);
    }
    row.append(acts);
    const bits = [];
    if (withRecording && c.recording) bits.push(c.recording);
    if (c.in != null) bits.push(`at ${fmtTime(c.in)}`);
    if (c.in != null && c.out != null) bits.push(fmtLen(c.out - c.in));
    if (c.bytes) bits.push(fmtMB(c.bytes));
    if (c.status === "ready" && c.expires_at) bits.push(`until ${fmtDay(c.expires_at)}`);
    row.append(el("span", "dl-meta", bits.join(" · ")));
    if (busy) {
      const b = el("div", "bar-mini");
      const i = el("i");
      i.style.width = `${Math.round(c.progress * 100)}%`;
      b.append(i);
      row.append(b);
    }
    if (c.error && c.status === "failed") row.append(el("div", "dl-err", c.error));
    return row;
  }

  async function download(c, btn) {
    if (btn) btn.disabled = true;
    try {
      const url = await dbx.link(c.remote);
      const a = document.createElement("a");
      a.href = url;
      a.download = c.remote.split("/").pop();
      a.target = "_blank";              // if the browser plays it instead of saving, it's in its own tab
      a.rel = "noopener";
      document.body.append(a);
      a.click();
      a.remove();
    } catch (e) {
      if (e instanceof AuthError) return needSignIn();
      toast(notFound(e) ? "That clip isn't on Dropbox any more." : `Couldn't start the download: ${errText(e)}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function forget(list) {
    const ids = list.map((c) => c.id);
    const id = newId("f");
    outbox.put(`/editor/inbox/${id}.json`, JSON.stringify({ type: "forget", id, ids, at: new Date().toISOString() }));
    if (pcState) pcState.clips = pcState.clips.filter((c) => !ids.includes(c.id));
    renderPc();
  }

  function renderAllClips() {
    const box = $("#all-clips");
    box.replaceChildren();
    const list = pcClips();
    if (!list.length) {
      box.append(el("p", "dim small", "Nothing yet. Open a stream, give a marker a clip, and send it from the Clips tab."));
      return;
    }
    for (const c of list) box.append(dlRow(c, true));
  }

  /* ---------- recordings ---------- */

  let recs = [];
  let listTimer = 0;

  async function showList() {
    show("screen-list");
    renderSync();
    renderRecs();
    refreshList();
  }

  async function refreshList() {
    clearTimeout(listTimer);
    if (current !== "screen-list") return;
    const banner = $("#list-banner");
    try {
      if (!tags.length) await loadTags();
      const [list] = await Promise.all([loadRecs(), loadPcState()]);
      recs = list;
      banner.hidden = true;
      renderRecs();
    } catch (e) {
      if (e instanceof AuthError) return needSignIn();
      banner.replaceChildren(el("span", null, errText(e)), button("btn small", "Try again", refreshList));
      banner.hidden = false;
    }
    if (current === "screen-list") listTimer = setTimeout(refreshList, 20000);
  }
  $("#list-refresh").addEventListener("click", refreshList);

  async function loadRecs() {
    const entries = await dbx.list("/clips", true);
    const byKey = new Map();
    const seen = new Set();
    for (const e of entries) {
      seen.add(e.path_lower);
      const parts = e.path_display.split("/");
      if (parts.length < 3 || !parts[2]) continue;
      const key = parts[2].toLowerCase();
      let c = byKey.get(key);
      if (!c) {
        c = { id: parts[2], folder: `/clips/${parts[2]}`, files: {}, markerCount: 0 };
        byKey.set(key, c);
      }
      if (e[".tag"] !== "file") continue;
      const rel = e.path_lower.split("/").slice(3).join("/");
      if (rel.startsWith("markers/")) {
        if (rel.endsWith(".json") && !e.name.startsWith("~")) c.markerCount++;
      } else {
        c.files[rel] = e;
      }
    }
    cache.retain(seen);
    const list = [...byKey.values()];
    await pool(list, 6, async (c) => {
      try {
        if (c.files["manifest.json"]) c.manifest = parseJson(await readText(c.files["manifest.json"]));
        if (!c.manifest && c.files["status.json"]) c.status = parseJson(await readText(c.files["status.json"]));
      } catch (e) {
        if (e instanceof AuthError) throw e;
      }
    });
    await loadTitles();
    for (const c of list) {
      describeRec(c);
      const t = titles[c.id.toLowerCase()];
      if (t) c.name = t;
    }
    return list.filter((c) => c.state).sort((a, b) => String(b.created || "").localeCompare(String(a.created || "")));
  }

  /* Recording names: the titles Aaron gave the VODs on YouTube, from the
     PC's recordings/state.json (the phone's Recordings screen). That file is
     big and rewritten every minute, so it isn't kept in the file cache: just
     this small id -> title map, re-read every few minutes. " | AirKirby" is
     on every title, so it's left off. */
  const TITLES_EVERY_MS = 3 * 60e3;
  let titles = store.get("titles", null) || {};
  let titlesAt = 0;
  const cleanTitle = (s) => String(s || "").replace(/\s*\|\s*AirKirby\s*$/i, "").trim();

  async function loadTitles() {
    if (Date.now() - titlesAt < TITLES_EVERY_MS) return;
    try {
      const r = await dbx.download("/recordings/state.json");
      const doc = parseJson(await r.text());
      const map = {};
      for (const x of (doc && doc.recordings) || []) {
        const name = cleanTitle(x.youtube_title || x.title);
        if (!name) continue;
        for (const id of [x.id, x.marks && x.marks.clip_id]) if (id) map[String(id).toLowerCase()] = name;
      }
      titles = map;
      titlesAt = Date.now();
      store.set("titles", map);
    } catch (e) {
      if (e instanceof AuthError) throw e;
      titlesAt = Date.now() - TITLES_EVERY_MS + 30e3;   // missing or unreadable: keep the old names, try again soon
    }
  }

  // Only what can be marked here: streams on YouTube (the VOD channel), or on
  // Twitch and lined up by the PC until the YouTube upload lands.
  const ytOf = (m) => (m && m.youtube && m.youtube.video_id ? m.youtube : null);
  const twitchSynced = (m) => !!(m && m.twitch && Array.isArray(m.twitch.sync) && m.twitch.sync.length);

  function describeRec(c) {
    const m = c.manifest;
    const s = c.status;
    c.state = null;
    if (m && !m.pc_only && (ytOf(m) || twitchSynced(m))) {
      const wf = c.files["waveform.bin"];
      const complete = wf && wf.size === (m.waveform || {}).size;
      const tw = m.twitch || {};
      c.name = stripExt(m.source_name) || c.id;
      c.duration = m.duration;
      c.created = tw.vod_start || m.recorded || m.created;
      // YouTube keeps it; Twitch deletes its VODs after about 60 days.
      c.vodEnds = !ytOf(m) && tw.vod_start ? Date.parse(tw.vod_start) + VOD_DAYS * 86400e3 : null;
      c.state = complete ? (c.vodEnds && Date.now() > c.vodEnds ? "gone" : "ready") : "uploading";
    } else if (s && !m) {
      c.name = stripExt(s.source_name) || c.id;
      c.created = s.started || s.updated;
      c.progress = s.progress;
      c.error = s.error;
      c.state = s.state === "failed" ? "failed" : "processing";
    }
  }

  const REC_STATES = {
    ready: (c) => {
      const days = c.vodEnds ? Math.floor((c.vodEnds - Date.now()) / 86400e3) : null;
      return days != null && days <= 10 ? [`Twitch deletes it in ${Math.max(0, days)} day${days === 1 ? "" : "s"}`, "warn"] : ["Ready", "ok"];
    },
    uploading: () => ["Syncing from the PC", "busy"],
    processing: (c) => [c.progress ? `Getting ready ${Math.round(c.progress * 100)}%` : "Getting ready", "busy"],
    failed: () => ["Didn't get ready", "bad"],
    gone: () => ["Twitch deleted the VOD", "bad"],
  };

  function renderRecs() {
    const box = $("#list-items");
    box.replaceChildren();
    $("#list-empty").hidden = recs.length > 0;
    for (const c of recs) {
      const [text, cls] = REC_STATES[c.state](c);
      const can = c.state === "ready";
      const b = button(`rec${can ? "" : " wait"}`, null, () => {
        if (can) openWork(c);
        else toast(c.state === "gone" ? "Twitch deleted this stream's VOD, so it can't be played here any more."
          : c.state === "failed" ? `Aaron's PC couldn't get this one ready${c.error ? `: ${c.error}` : "."}`
            : "Still getting ready on Aaron's PC. It opens in a few minutes.");
      });
      b.append(el("span", "rec-name", c.name));
      const right = el("span", "rec-right");
      right.append(el("span", `pill ${cls}`, text));
      const mine = pcClips(c.id).filter((x) => x.status !== "removed").length;
      if (mine) right.append(el("span", "dim", `${mine} clip${mine === 1 ? "" : "s"} asked for`));
      b.append(right);
      const meta = el("span", "rec-meta");
      if (c.created) meta.append(el("span", null, fmtDay(c.created)));
      if (c.duration) meta.append(el("span", null, fmtTime(c.duration)));
      meta.append(el("span", null, c.markerCount ? `${c.markerCount} marker${c.markerCount === 1 ? "" : "s"}` : "no markers yet"));
      b.append(meta);
      box.append(b);
    }
  }

  /* ---------- the workspace ---------- */

  const S = {
    clip: null, manifest: null, vodId: null, sync: [{ clip: 0, vod: 0 }], vodDuration: 0, streams: [],
    yt: null, twSync: null, twVodId: null,   // YouTube {id, start}; Twitch's line-up, for Twitch-clock markers
    duration: 0, fps: 30, markers: [], waves: [], lanesOn: new Set(store.get("lanes", null) || []),
    view: { start: 0, span: 600 }, picked: null, open: 0, rate: 1, tab: "markers", sendSel: new Set(), sendSeen: new Set(),
    drag: null, scrub: null,
  };
  let workTimer = 0;

  // S.sync is the player's line-up: Twitch's (stream drops included), or on
  // YouTube none at all, since the upload is the recording itself.
  function anchorsToVod(A, c) {
    let k = 0;
    for (let i = 0; i < A.length; i++) if (A[i].clip <= c) k = i;
    let v = A[k].vod + (c - A[k].clip);
    if (k + 1 < A.length && v > A[k + 1].vod) v = A[k + 1].vod;
    return v;
  }

  function anchorsToClip(A, v) {
    let k = 0;
    for (let i = 0; i < A.length; i++) if (A[i].vod <= v) k = i;
    let c = A[k].clip + (v - A[k].vod);
    if (k + 1 < A.length && c > A[k + 1].clip) c = A[k + 1].clip;
    return c;
  }

  const clipToVod = (c) => anchorsToVod(S.sync, c);
  const vodToClip = (v) => anchorsToClip(S.sync, v);
  const round3 = (x) => Math.round(x * 1000) / 1000;

  // The clock a marker was placed on: the phone's and this page's on Twitch
  // are on the VOD's; the clip editor's, and any placed while it plays from
  // YouTube, on the recording's own ("clock": "clip").
  const onClipClock = (m) => m.clock === "clip" || typeof m.vod_time !== "number";
  const mClip = (m) => (S.drag && S.drag.kind === "move" && S.drag.m === m ? S.drag.at
    : onClipClock(m) ? m.timestamp : S.twSync ? anchorsToClip(S.twSync, m.vod_time) : m.timestamp);

  // Pins a marker placed or moved here to clip time c, on the clock of what's playing.
  function pinMarker(m, c) {
    if (S.yt) {
      m.clock = "clip";
      m.timestamp = round3(c);
      m.vod_time = S.twSync ? round3(anchorsToVod(S.twSync, c)) : null;
      m.vod_id = S.twSync ? S.twVodId : null;
    } else {
      const v = round3(clipToVod(c));
      m.vod_time = v;
      m.vod_id = S.vodId;
      m.timestamp = round3(vodToClip(v));
      delete m.clock;
    }
  }
  const spanOf = (v) => (typeof v === "number" && v > 0 && v < 1e7 ? v : 0);

  function mRegion(m) {
    const live = S.drag && S.drag.m === m && S.drag.kind !== "move" ? S.drag : m;
    const pre = spanOf(live.pre);
    const post = spanOf(live.post);
    if (!(pre || post)) return null;
    const t = mClip(m);
    return [Math.max(0, t - pre), Math.min(S.duration || Infinity, t + post)];
  }

  async function openWork(c) {
    const token = ++S.open;
    const tw = c.manifest.twitch || {};
    const yt = ytOf(c.manifest);
    const start = yt ? Number(yt.start) || 0 : 0;
    const twSync = twitchSynced(c.manifest) ? tw.sync : null;
    Object.assign(S, {
      clip: c, manifest: c.manifest,
      yt: yt ? { id: String(yt.video_id), start } : null, twSync, twVodId: tw.vod_id ? String(tw.vod_id) : null,
      vodId: yt ? String(yt.video_id) : String(tw.vod_id),
      sync: yt ? [{ clip: 0, vod: start }] : twSync,
      vodDuration: yt ? (c.manifest.duration || 0) + start : tw.vod_duration || 0,
      streams: yt ? [] : tw.streams || [],
      duration: c.manifest.duration || 0, fps: c.manifest.fps || 30, markers: [], waves: [], picked: null,
      sendSel: new Set(), sendSeen: new Set(), sendPrimed: false,
    });
    S.view = { start: 0, span: S.duration || 600 };
    Object.assign(TRS, { data: null, clipId: null });
    renderTranscript();
    show("screen-work");
    $("#work-title").textContent = c.name;
    const days = c.vodEnds ? Math.floor((c.vodEnds - Date.now()) / 86400e3) : null;
    $("#work-sub").textContent = [c.created && fmtDay(c.created), fmtTime(S.duration),
      S.yt ? "on YouTube" : days != null && `Twitch keeps it ${Math.max(0, days)} more day${days === 1 ? "" : "s"}`]
      .filter(Boolean).join(" · ");
    $("#dur").textContent = `/ ${fmtTime(S.duration)}`;
    setTab(S.tab);
    renderEditor();
    renderMarkers("Loading markers");
    renderSendList();
    renderWorkClips();
    renderSync();
    renderPc();
    sizeCanvases();
    const pos = clamp(Number(store.get(`pos.${c.id}`, 0)) || 0, 0, S.duration);
    startPlayer(clipToVod(pos));
    S.view = { start: 0, span: Math.min(S.duration || 600, 600) };
    centerOn(pos);
    try {
      await Promise.all([loadMarkers(), loadWaves(token), loadPcState(), loadTranscript()]);
    } catch (e) {
      if (e instanceof AuthError) return needSignIn();
      toast(errText(e));
    }
    if (token !== S.open) return;
    renderMarkers();
    renderSendList();
    S.sendPrimed = true;
    requestDraw();
    workTimer = setTimeout(pollWork, 10000);
  }

  function closeWork() {
    clearTimeout(workTimer);
    if (S.clip) store.set(`pos.${S.clip.id}`, now());
    S.open++;
    destroyPlayer();
    S.clip = null;
    S.picked = null;
  }

  $("#back").addEventListener("click", () => {
    closeWork();
    showList();
  });

  // Every 10 s: markers (Aaron may be marking too) and the PC's clip state.
  async function pollWork() {
    clearTimeout(workTimer);
    const token = S.open;
    if (current !== "screen-work") return;
    if (!document.hidden) {
      try {
        // The transcript: checked once a minute (it's written once, a while after the stream).
        const trDue = Date.now() - TRS.checkedAt > 60000;
        await Promise.all([loadMarkers(true), loadPcState(), trDue ? loadTranscript() : null]);
        if (token !== S.open) return;
        renderMarkers();
        renderSendList();
        requestDraw();
      } catch (e) {
        if (e instanceof AuthError) return needSignIn();
      }
    }
    if (token === S.open) workTimer = setTimeout(pollWork, 10000);
  }

  /* ---------- markers ---------- */

  async function loadMarkers(refresh) {
    const c = S.clip;
    const entries = await dbx.list(`${c.folder}/markers`, false);
    const files = entries.filter((e) => e[".tag"] === "file" && /\.json$/i.test(e.name) && !e.name.startsWith("~"));
    const found = new Map();
    await pool(files, 6, async (e) => {
      try {
        const m = parseJson(await readText(e));
        if (!m || typeof m.timestamp !== "number") return;
        const id = m.id || e.name.replace(/\.json$/i, "");
        const prev = found.get(id);
        if (!prev || String(m.updated || "") > String(prev.updated || "")) found.set(id, { ...m, id, _path: e.path_display });
      } catch (err) {
        if (err instanceof AuthError) throw err;
      }
    });
    for (const op of outbox.pendingFor(`${c.folder}/markers/`)) {
      const id = op.path.split("/").pop().replace(/\.json$/i, "");
      if (op.kind === "del") found.delete(id);
      else {
        const m = parseJson(op.text);
        if (m) found.set(id, { ...m, _path: op.path });
      }
    }
    if (c !== S.clip) return;
    if (refresh) {
      // Keep the objects that are open or being dragged, so nothing jumps under the mouse.
      const keep = new Map(S.markers.map((m) => [m.id, m]));
      for (const [id, m] of found) {
        const mine = keep.get(id);
        if (mine && (mine === S.picked || (S.drag && S.drag.m === mine)) && String(mine.updated) >= String(m.updated)) {
          found.set(id, mine);
        } else if (mine) {
          Object.keys(mine).forEach((k) => delete mine[k]);
          Object.assign(mine, m);
          found.set(id, mine);
        }
      }
      if (S.picked && !found.has(S.picked.id) && !outbox.pendingFor(S.picked._path || "~").length) {
        S.picked = null;
        renderEditor();
      }
    }
    S.markers = [...found.values()];
    sortMarkers();
  }

  const sortMarkers = () => S.markers.sort((a, b) => mClip(a) - mClip(b));

  function persist(m) {
    m.updated = new Date().toISOString();
    if (!m._path) m._path = `${S.clip.folder}/markers/${m.id}.json`;
    const clean = {};
    for (const [k, v] of Object.entries(m)) if (!k.startsWith("_")) clean[k] = v;
    outbox.put(m._path, JSON.stringify(clean, null, 1));
  }

  function addMarker() {
    if (!S.clip) return;
    const v = round3(vodNow());
    const stamp = new Date().toISOString();
    const m = {
      version: 3, id: newId("m"), clip_id: S.clip.id, vod_id: S.vodId, vod_time: v,
      timestamp: round3(vodToClip(v)),
      note: "", tags: [], tag: null, tag_suffix: null, created: stamp, updated: stamp, by: "desk",
    };
    if (S.yt) pinMarker(m, vodToClip(v));     // on YouTube: the recording's own clock
    S.markers.push(m);
    sortMarkers();
    persist(m);
    pick(m, { edit: true });
  }

  function deleteMarker(m) {
    S.markers = S.markers.filter((x) => x !== m);
    outbox.del(m._path || `${S.clip.folder}/markers/${m.id}.json`);
    if (S.picked === m) S.picked = null;
    renderEditor();
    renderMarkers();
    renderSendList();
    requestDraw();
    const back = { ...m };
    toast(`Marker at ${fmtTime(mClip(m), true)} deleted`, {
      label: "Undo",
      run: () => {
        if (!S.clip || back.clip_id !== S.clip.id) return;
        const again = { ...back };
        S.markers.push(again);
        sortMarkers();
        persist(again);
        pick(again);
      },
    });
  }

  // Moved on the timeline: onto the clock of what's playing, like the phone does.
  function moveMarker(m, c) {
    pinMarker(m, clamp(c, 0, S.duration));
    sortMarkers();
    persist(m);
  }

  function setSpan(m, pre, post) {
    pre = Math.round(spanOf(pre) * 1000) / 1000;
    post = Math.round(spanOf(post) * 1000) / 1000;
    if (pre) m.pre = pre;
    else delete m.pre;
    if (post) m.post = post;
    else delete m.post;
  }

  function changed(m) {
    persist(m);
    renderEditor(true);
    renderMarkers();
    renderSendList();
    requestDraw();
  }

  function pick(m, opts = {}) {
    S.picked = m;
    renderEditor();
    renderMarkers();
    if (m && opts.seek) seekClip(mClip(m));
    if (m) centerIfOff(mClip(m));
    requestDraw();
    if (m && opts.edit) {
      const n = $("#ed-note");
      n.focus();
      n.setSelectionRange(n.value.length, n.value.length);
    }
  }

  // The clip at the playhead: I (start) or O (end) for the picked marker.
  function setInOut(which) {
    const m = S.picked;
    if (!m) return toast("Pick a marker first: click its flag or its row, or press M for a new one.");
    const t = mClip(m);
    const p = now();
    let pre = spanOf(m.pre);
    let post = spanOf(m.post);
    if (which === "in") {
      if (p > t + 0.01) return toast("The clip has to start at or before its marker. Move the playhead back, or drag the marker.");
      pre = t - p;
      if (!post && !pre) return;
    } else {
      if (p < t - 0.01) return toast("The clip has to end at or after its marker. Move the playhead on, or drag the marker.");
      post = p - t;
    }
    setSpan(m, pre, post);
    changed(m);
  }

  /* ---------- the marker editor (right panel, while a marker is picked) ---------- */

  let noteTimer = 0;

  function renderEditor(keepNote) {
    const m = S.picked;
    $("#ed").hidden = !m;
    if (!m) return;
    const ed = $("#ed");
    ed.style.setProperty("--mc", colorHex(m.color));
    $("#ed-time").textContent = `Marker at ${fmtTime(mClip(m), true)}`;
    if (!keepNote && document.activeElement !== $("#ed-note")) $("#ed-note").value = m.note || "";
    const box = $("#ed-tags");
    box.replaceChildren();
    const on = new Set(markerTags(m).map((t) => t.id));
    for (const t of tags) {
      const b = button("chip", null, () => {
        const cur = markerTags(m);
        const next = cur.some((x) => x.id === t.id) ? cur.filter((x) => x.id !== t.id) : [...cur, t];
        setMarkerTags(m, next);
        changed(m);
      });
      b.append(el("span", null, t.name));
      if (t.suffix) b.append(el("span", "sfx", t.suffix));
      if (t.color) b.style.setProperty("--tc", colorHex(t.color));
      b.setAttribute("aria-pressed", String(on.has(t.id)));
      box.append(b);
    }
    if (!tags.length) box.append(el("span", "dim small", "No tags yet (Aaron makes them)."));
    const sw = $("#ed-colors");
    sw.replaceChildren(...COLORS.map((c) => {
      const b = button("swatch", null, () => {
        if (c.id) m.color = c.id;
        else delete m.color;
        changed(m);
      });
      b.style.setProperty("--c", c.hex);
      b.setAttribute("role", "radio");
      b.title = c.label;
      b.setAttribute("aria-checked", String((m.color || "") === c.id));
      return b;
    }));
    const r = mRegion(m);
    $("#ed-clip").textContent = r ? `Clip ${fmtTime(r[0], true)} to ${fmtTime(r[1], true)} (${fmtLen(r[1] - r[0])})`
      : "No clip yet: I and O at the playhead set it";
    $("#ed-clip-clear").hidden = !r;
  }

  $("#ed-note").addEventListener("input", () => {
    const m = S.picked;
    if (!m) return;
    m.note = $("#ed-note").value.replace(/\s*\n\s*/g, " ");
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { if (S.markers.includes(m)) changed(m); }, 500);
    renderMarkers();
  });
  $("#ed-note").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      flushNote();
      $("#ed-note").blur();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      flushNote();
      $("#ed-note").blur();
    }
  });
  $("#ed-note").addEventListener("blur", flushNote);

  function flushNote() {
    if (!noteTimer) return;
    clearTimeout(noteTimer);
    noteTimer = 0;
    if (S.picked && S.markers.includes(S.picked)) changed(S.picked);
  }

  $("#ed-close").addEventListener("click", () => { flushNote(); pick(null); });
  $("#ed-delete").addEventListener("click", () => { if (S.picked) deleteMarker(S.picked); });
  $("#ed-clip-clear").addEventListener("click", () => {
    if (!S.picked) return;
    setSpan(S.picked, 0, 0);
    changed(S.picked);
  });

  /* ---------- the lists ---------- */

  function setTab(t) {
    S.tab = t;
    for (const b of $$(".tab")) b.classList.toggle("on", b.dataset.tab === t);
    $("#tab-markers").hidden = t !== "markers";
    $("#tab-clips").hidden = t !== "clips";
    $("#tab-tr").hidden = t !== "tr";
    if (t === "clips") renderSendList();
    if (t === "tr") trTick(true);          // a hidden list can't scroll to the line
  }
  for (const b of $$(".tab")) b.addEventListener("click", () => setTab(b.dataset.tab));

  const tagChipsFor = (m) => {
    const box = el("span", "sfxs");
    for (const t of markerTags(m).filter((x) => x.suffix)) {
      const s = el("span", "sfx-tag", t.suffix);
      if (t.color) s.style.setProperty("--tc", colorHex(t.color));
      box.append(s);
    }
    return box;
  };

  let nearId = null;
  function renderMarkers(loading) {
    const ul = $("#markers");
    ul.replaceChildren();
    const q = $("#find").value.trim().toLowerCase();
    const only = $("#only-clips").checked;
    const shown = S.markers.filter((m) => (!only || mRegion(m)) && (!q || String(m.note || "").toLowerCase().includes(q)));
    $("#count-markers").textContent = S.markers.length ? String(S.markers.length) : "";
    const withClip = S.markers.filter((m) => mRegion(m)).length;
    $("#count-clips").textContent = withClip ? String(withClip) : "";
    if (loading) {
      ul.append(el("li", "empty", loading));
      return;
    }
    if (!S.markers.length) {
      ul.append(el("li", "empty", "No markers yet. Press M (or + Marker) at a moment worth keeping."));
      return;
    }
    if (!shown.length) ul.append(el("li", "empty", "No markers match."));
    for (const m of shown) {
      const li = el("li", "mrow" + (m === S.picked ? " picked" : "") + (m.id === nearId ? " near" : ""));
      li.dataset.id = m.id;
      li.style.setProperty("--mc", colorHex(m.color));
      li.append(el("span", "t", fmtTime(mClip(m), true)));
      const r = mRegion(m);
      li.append(el("span", "len", r ? fmtLen(r[1] - r[0]) : ""));
      li.append(el("span", m.note ? "n" : "n none", m.note || "No note"));
      const right = tagChipsFor(m);
      const st = markerClipState(S.clip.id, m);
      if (st) {
        const label = st.status === "ready" ? "ready" : st.status === "failed" ? "failed" : st.status === "changed" ? "clip changed"
          : st.status === "removed" ? "" : "asked";
        if (label) right.append(el("span", `st pill ${st.status === "ready" ? "ok" : st.status === "failed" ? "bad" : "busy"}`, label));
      }
      li.append(right);
      li.addEventListener("click", () => pick(m, { seek: true }));
      li.addEventListener("dblclick", () => pick(m, { seek: true, edit: true }));
      ul.append(li);
    }
  }
  $("#find").addEventListener("input", () => renderMarkers());
  $("#only-clips").addEventListener("change", () => renderMarkers());

  function updateNear(t) {
    let best = null;
    let bestD = 1.5;
    for (const m of S.markers) {
      const d = Math.abs(mClip(m) - t);
      if (d <= bestD) {
        bestD = d;
        best = m.id;
      }
    }
    if (best === nearId) return;
    nearId = best;
    for (const li of $$("#markers .mrow")) li.classList.toggle("near", li.dataset.id === nearId);
  }

  /* ---------- transcript ----------
     What was said on Aaron's mic and on voice chat, made by Whisper on his PC
     after each stream; Clip Catcher puts a copy in the clip's folder
     (transcript.json, times on the recording's clock). Both tracks together
     by time, or one; Find narrows the list; the line being said is lit and,
     with Follow, kept in view (scrolling yourself leaves it alone for 3 s).
     A click plays the line; its flag makes a marker there with what was said
     as the note. The same panel as the clip editor's. */

  const TR_FLAG = `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 14V2.5h7.5L9.7 5.5l1.8 3H4" ` +
    `fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  const TRS = {
    data: null,        // transcript.json, or {missing: true}
    clipId: null,
    items: [],         // the lines on show: {a, b, text, who}, by time
    starts: [],
    now: -1,
    pick: null,        // the line just clicked ({i, from, at}), lit through its lead-in
    who: ["both", "mic", "vc"].includes(store.get("trWho")) ? store.get("trWho") : "both",
    find: "",
    userAt: 0,
    checkedAt: 0,
  };
  $("#tr-follow").checked = store.get("trFollow", true) !== false;

  const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  async function loadTranscript() {
    const c = S.clip;
    if (!c) return;
    TRS.checkedAt = Date.now();
    let t = null;
    try {
      t = await readJsonAt(`${c.folder}/transcript.json`);
    } catch (e) {
      if (e instanceof AuthError) throw e;
      if (!notFound(e)) return;            // offline for a moment: the next poll tries again
    }
    if (c !== S.clip) return;
    const fresh = t && t.tracks ? t : { missing: true };
    if (TRS.clipId === c.id && TRS.data && !TRS.data.missing && fresh.made_at === TRS.data.made_at) return;
    TRS.clipId = c.id;
    TRS.data = fresh;
    renderTranscript();
  }

  function trItems() {
    const tracks = (TRS.data && TRS.data.tracks) || {};
    const out = [];
    for (const who of ["mic", "vc"]) {
      if (TRS.who !== "both" && TRS.who !== who) continue;
      for (const [a, b, text] of (tracks[who] && tracks[who].lines) || []) out.push({ a, b, text, who });
    }
    out.sort((x, y) => x.a - y.a);
    const q = TRS.find.trim().toLowerCase();
    return q ? out.filter((x) => x.text.toLowerCase().includes(q)) : out;
  }

  function trMarkup(text) {
    const q = TRS.find.trim();
    if (!q) return escHtml(text);
    const low = text.toLowerCase();
    const ql = q.toLowerCase();
    let html = "";
    let at = 0;
    for (let i = low.indexOf(ql); i >= 0; i = low.indexOf(ql, at)) {
      html += escHtml(text.slice(at, i)) + `<mark>${escHtml(text.slice(i, i + q.length))}</mark>`;
      at = i + q.length;
    }
    return html + escHtml(text.slice(at));
  }

  function renderTranscript() {
    const ul = $("#tr-list");
    for (const b of $$("#tr-who button")) b.classList.toggle("on", b.dataset.who === TRS.who);
    TRS.items = [];
    TRS.starts = [];
    TRS.now = -1;
    TRS.pick = null;
    $("#tr-count").textContent = "";
    const d = TRS.data;
    const ready = d && d.tracks;
    $("#tr-find").disabled = !ready;
    const note = (text) => ul.replaceChildren(el("li", "empty", text));
    if (!d) return note("Loading the transcript…");
    if (!ready) {
      return note("No transcript for this stream yet. Aaron's PC writes one a little while after each stream, " +
        "and it shows up here on its own.");
    }
    TRS.items = trItems();
    TRS.starts = TRS.items.map((x) => x.a);
    const count = (k) => ((d.tracks[k] && d.tracks[k].lines) || []).length;
    const total = TRS.who === "both" ? count("mic") + count("vc") : count(TRS.who);
    $("#tr-count").textContent = TRS.find.trim() ? `${TRS.items.length.toLocaleString()} of ${total.toLocaleString()} lines`
      : `${total.toLocaleString()} lines`;
    if (!TRS.items.length) {
      return note(TRS.find.trim() ? `Nothing said with "${TRS.find.trim()}" in it.`
        : TRS.who === "vc" ? "Nobody said anything on voice chat in this stream."
          : TRS.who === "mic" ? "Nothing on the mic in this stream." : "Nothing said in this stream.");
    }
    const both = TRS.who === "both";
    // One string: a long stream is a few thousand lines.
    ul.innerHTML = TRS.items.map((x, i) =>
      `<li class="tr-line who-${x.who}" data-i="${i}">` +
      `<span class="t">${fmtTime(x.a)}</span>` +
      (both ? `<span class="who">${x.who === "vc" ? "VC" : "MIC"}</span>` : "") +
      `<span class="x">${trMarkup(x.text)}</span>` +
      `<button type="button" class="mk" tabindex="-1" title="Make this line a marker" aria-label="Make a marker">${TR_FLAG}</button>` +
      `</li>`).join("");
    trTick(true);
  }

  // The last line that starts at or before t.
  function trIndexAt(t) {
    let lo = 0;
    let hi = TRS.starts.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (TRS.starts[mid] <= t + 0.05) { at = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return at;
  }

  function trTick(jump) {
    if (!TRS.items.length || !S.clip || S.tab !== "tr") return;
    const t = now();
    let i = trIndexAt(t);
    if (TRS.pick) {
      if (t >= TRS.pick.from - 0.1 && t < TRS.pick.at + 0.05) i = TRS.pick.i;
      else if (!videoActive() && Math.abs(t - TRS.pick.from) < 0.6) i = TRS.pick.i;   // the seek hasn't landed yet
      else TRS.pick = null;
    }
    const ul = $("#tr-list");
    if (i !== TRS.now) {
      const old = ul.querySelector(".tr-line.now");
      if (old) old.classList.remove("now", "past");
      TRS.now = i;
    }
    const row = i >= 0 ? ul.children[i] : null;
    if (!row) return;
    row.classList.add("now");
    row.classList.toggle("past", t > TRS.items[i].b + 0.3);
    if ($("#tr-follow").checked && (jump || Date.now() - TRS.userAt > 3000)) {
      const top = row.offsetTop - ul.offsetTop;
      if (top < ul.scrollTop + ul.clientHeight * 0.15 || top > ul.scrollTop + ul.clientHeight * 0.7) {
        ul.scrollTop = Math.max(0, top - ul.clientHeight * 0.3);
      }
    }
  }

  // A line into a marker: at the line's start, what was said as its note.
  function trMarker(x) {
    if (!S.clip) return;
    const stamp = new Date().toISOString();
    const note = `${x.who === "vc" ? "VC: " : ""}"${x.text}"`;
    const m = {
      version: 3, id: newId("m"), clip_id: S.clip.id, vod_id: S.vodId, vod_time: null, timestamp: 0,
      note, tags: [], tag: null, tag_suffix: null, created: stamp, updated: stamp, by: "desk",
    };
    pinMarker(m, clamp(x.a, 0, S.duration || x.a));   // on the clock of what's playing, like M
    S.markers.push(m);
    sortMarkers();
    persist(m);
    pick(m);
    renderSendList();
    toast(`Marker at ${fmtTime(mClip(m))}: ${note}`, { label: "Undo", run: () => deleteMarker(m) });
  }

  $("#tr-list").addEventListener("click", (ev) => {
    const row = ev.target.closest(".tr-line");
    if (!row) return;
    const x = TRS.items[Number(row.dataset.i)];
    if (!x) return;
    if (ev.target.closest(".mk")) { trMarker(x); return; }
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && row.contains(sel.anchorNode)) return;   // selecting text to copy, not a click
    TRS.userAt = 0;
    const from = Math.max(0, x.a - 0.25);       // a beat before, so the first word isn't cut off
    TRS.pick = { i: Number(row.dataset.i), from, at: x.a };
    seekClip(from);
    if (!videoActive()) playVideo();
    trTick(true);
  });
  for (const ev of ["wheel", "pointerdown", "touchstart", "keydown"]) {
    $("#tr-list").addEventListener(ev, () => { TRS.userAt = Date.now(); }, { passive: true });
  }
  $("#tr-who").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-who]");
    if (!b || b.dataset.who === TRS.who) return;
    TRS.who = b.dataset.who;
    store.set("trWho", TRS.who);
    renderTranscript();
  });
  $("#tr-follow").addEventListener("change", () => {
    store.set("trFollow", $("#tr-follow").checked);
    TRS.userAt = 0;
    trTick(true);
  });
  let trFindTimer = 0;
  $("#tr-find").addEventListener("input", () => {
    clearTimeout(trFindTimer);
    trFindTimer = setTimeout(() => { TRS.find = $("#tr-find").value; renderTranscript(); }, 150);
  });
  $("#tr-find").addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && $("#tr-find").value) {
      ev.stopPropagation();
      $("#tr-find").value = "";
      TRS.find = "";
      renderTranscript();
    }
  });

  // Clips tab: markers with a clip, ticked to send. New ones (never asked
  // for, or changed since) start ticked.
  function renderSendList() {
    if (!S.clip) return;
    const ul = $("#send-list");
    ul.replaceChildren();
    const list = S.markers.filter((m) => mRegion(m));
    const fresh = (m) => {
      const st = markerClipState(S.clip.id, m);
      return !st || ["changed", "failed", "cancelled", "removed"].includes(st.status);
    };
    for (const id of [...S.sendSel]) if (!list.some((m) => m.id === id)) S.sendSel.delete(id);
    // A clip made or changed while the stream is open gets ticked once (unticking it sticks).
    // The clips already there when it opened (Aaron's own, mostly) start unticked.
    for (const m of list) {
      const key = `${m.id}@${mRegion(m).map((x) => x.toFixed(2)).join("-")}`;
      if (S.sendPrimed && fresh(m) && !S.sendSeen.has(key)) S.sendSel.add(m.id);
      S.sendSeen.add(key);
    }
    if (!list.length) {
      ul.append(el("li", "empty", "No marker has a clip yet. Pick a marker, then I at the clip's start and O at its end."));
    }
    for (const m of list) {
      const li = el("li", "mrow");
      li.style.setProperty("--mc", colorHex(m.color));
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = S.sendSel.has(m.id);
      cb.addEventListener("click", (ev) => ev.stopPropagation());
      cb.addEventListener("change", () => {
        if (cb.checked) S.sendSel.add(m.id);
        else S.sendSel.delete(m.id);
        renderSendFoot();
      });
      li.append(cb);
      const r = mRegion(m);
      li.append(el("span", "t", `${fmtTime(r[0])} · ${fmtLen(r[1] - r[0])}`));
      li.append(el("span", m.note ? "n" : "n none", m.note || "No note"));
      const st = markerClipState(S.clip.id, m);
      const right = tagChipsFor(m);
      if (st && !fresh(m)) right.append(el("span", `st pill ${st.status === "ready" ? "ok" : "busy"}`, st.status === "ready" ? "sent" : "asked"));
      else if (st && st.status === "changed") right.append(el("span", "st pill warn", "changed"));
      li.append(right);
      li.addEventListener("click", () => pick(m, { seek: true }));
      ul.append(li);
    }
    renderSendFoot();
  }

  function renderSendFoot() {
    const list = S.markers.filter((m) => mRegion(m));
    const n = list.filter((m) => S.sendSel.has(m.id)).length;
    const all = $("#send-all");
    all.checked = n > 0 && n === list.length;
    all.indeterminate = n > 0 && n < list.length;
    const b = $("#send");
    b.disabled = !n;
    b.textContent = n ? `Send ${n} clip${n === 1 ? "" : "s"} to the PC` : "Send to the PC";
  }

  $("#send-all").addEventListener("change", (ev) => {
    const list = S.markers.filter((m) => mRegion(m));
    S.sendSel = new Set(ev.target.checked ? list.map((m) => m.id) : []);
    renderSendList();
  });

  $("#send").addEventListener("click", () => {
    const ids = S.markers.filter((m) => mRegion(m) && S.sendSel.has(m.id)).map((m) => m.id);
    if (!ids.length || !S.clip) return;
    // The markers go first (the outbox keeps order), so the PC reads the clip as it is now.
    const id = newId("r");
    const req = { type: "cut", id, clip_id: S.clip.id, markers: ids, at: new Date().toISOString() };
    outbox.put(`/editor/inbox/${id}.json`, JSON.stringify(req));
    asked.push({ id, clip_id: S.clip.id, markers: ids, at: req.at });
    store.set("asked", asked);
    S.sendSel.clear();
    renderSendList();
    renderMarkers();
    renderWorkClips();
    const info = pcInfo();
    toast(info.cls === "off" ? `Asked for ${ids.length} clip${ids.length === 1 ? "" : "s"}. Aaron's PC is off: they're cut when it's back on.`
      : `Asked for ${ids.length} clip${ids.length === 1 ? "" : "s"}. They show up under "From the PC" as they're cut.`);
  });

  function renderWorkClips() {
    if (!S.clip) return;
    const box = $("#work-clips");
    box.replaceChildren();
    const waiting = asked.filter((a) => a.clip_id === S.clip.id).reduce((n, a) => n + a.markers.length, 0);
    if (waiting) box.append(el("p", "dim small", `${waiting} asked for, not picked up by the PC yet.`));
    const list = pcClips(S.clip.id);
    if (!list.length && !waiting) box.append(el("p", "dim small", "Nothing asked for from this stream yet."));
    for (const c of list) box.append(dlRow(c, false));
  }

  /* ---------- the video ----------
     YouTube: the stream's upload to the VOD channel, in YouTube's embedded
     player (yt.js); used whenever there is one. Before it lands:
     Direct: a plain <video> playing the VOD from Twitch's video servers
     (links the PC saved). Exact and quick; needs a browser that plays HLS
     itself (Safari does). Twitch: Twitch's embedded player, steered by
     messages, for everything else. Same few functions either way. */

  let mode = null;
  let playerPref = store.get("player", "direct");
  let YP = null;

  let hlsOk = null;
  function canPlayHls() {
    if (hlsOk == null) {
      try { hlsOk = !!document.createElement("video").canPlayType("application/vnd.apple.mpegurl"); } catch { hlsOk = false; }
    }
    return hlsOk;
  }

  function directBlocker() {
    if (!S.streams.length) return "This stream has no direct video links.";
    if (!canPlayHls()) return "This browser can't play Twitch's video directly (Safari can), so Twitch's player is used.";
    if (DV.failed) return "The direct video didn't load this time, so Twitch's player is used.";
    return null;
  }

  function startPlayer(at) {
    destroyPlayer();
    at = clamp(Number(at) || 0, 0, S.vodDuration ? S.vodDuration - 0.5 : Infinity);
    mode = S.yt ? "youtube" : playerPref === "direct" && !directBlocker() ? "direct" : "twitch";
    if (mode === "youtube") {
      YP = window.MSYT.create($("#player"), S.yt.id, at, {
        msg: videoMsg,
        playing: (on) => { showPlaying(on); requestDraw(); },
        hint: (on) => { $("#player-hint").hidden = !on; },
        changed: requestDraw,
      });
      if (S.rate > YP.maxRate) S.rate = YP.maxRate;
      if (S.rate !== 1) YP.setRate(S.rate);
    } else if (mode === "direct") directCreate(at);
    else twitchCreate(at);
    renderSpeed();
    renderSwitch();
    applyVolume();
  }

  function destroyPlayer() {
    clearTimeout(TP.hintTimer);
    clearInterval(TP.poll);
    if (YP) {
      YP.destroy();
      YP = null;
    }
    if (DV.el) {
      try {
        DV.el.pause();
        DV.el.removeAttribute("src");
        DV.el.load();
      } catch { /* ignore */ }
    }
    Object.assign(DV, { el: null, want: null, src: null });
    $("#player").replaceChildren();
    $("#player-hint").hidden = true;
    Object.assign(TP, { player: null, ready: false, playing: false, starting: false, lastReport: null,
      seeking: false, stalled: false, want: null });
    mode = null;
    showPlaying(false);
  }

  const vodNow = () => (mode === "youtube" ? (YP ? YP.now() : 0)
    : mode === "direct" ? directNow() : mode === "twitch" ? twitchNow() : 0);
  const videoActive = () => (mode === "youtube" ? !!YP && YP.active()
    : mode === "direct" ? !!DV.el && !DV.el.paused : TP.playing || TP.starting);
  const now = () => (S.scrub != null ? S.scrub : vodToClip(vodNow()));

  function playVideo() {
    if (mode === "youtube") { if (YP) YP.play(); }
    else if (mode === "direct") directPlay();
    else if (mode === "twitch") twitchPlay();
  }
  function pauseVideo() {
    if (mode === "youtube") { if (YP) YP.pause(); }
    else if (mode === "direct") { if (DV.el) DV.el.pause(); } else if (mode === "twitch") twitchPause();
  }
  function togglePlay() {
    if (videoActive()) pauseVideo();
    else playVideo();
  }

  function seekVod(v, fast) {
    const end = S.vodDuration ? S.vodDuration - 0.5 : Infinity;
    v = clamp(Number(v) || 0, 0, end);
    if (mode === "youtube") { if (YP) YP.seek(v); }
    else if (mode === "direct") directSeek(v, fast);
    else if (mode === "twitch") twitchSeek(v);
    requestDraw();
  }
  const seekClip = (c, fast) => seekVod(clipToVod(clamp(c, 0, S.duration)), fast);

  function videoMsg(text) {
    const m = $("#video-msg");
    m.hidden = !text;
    m.textContent = text || "";
  }

  function showPlaying(on) {
    $("#play").textContent = on ? "Pause" : "Play";
  }

  function renderSwitch() {
    const b = $("#player-switch");
    if (mode === "youtube") {
      b.textContent = "YouTube";
      b.title = "This stream is on YouTube, so it plays from there: the video is the recording itself, and it doesn't expire like a Twitch VOD.";
      b.disabled = true;
      return;
    }
    const blocker = directBlocker();
    b.textContent = mode === "direct" ? "Direct video" : "Twitch player";
    b.title = mode === "direct" ? "Playing Twitch's video directly. Click to use Twitch's own player instead."
      : blocker || "Playing in Twitch's player. Click to try the direct video.";
    b.disabled = mode === "twitch" && !!blocker && !DV.failed;
  }

  $("#player-switch").addEventListener("click", () => {
    if (mode === "youtube") return;
    const at = vodNow();
    playerPref = mode === "direct" ? "twitch" : "direct";
    if (playerPref === "direct") DV.failed = null;
    store.set("player", playerPref);
    startPlayer(at);
  });

  // Speed: the direct video takes any, YouTube's player up to 2x; Twitch's
  // player has none to steer.
  const RATES = [1, 1.5, 2, 3, 4];
  const rates = () => (mode === "youtube" ? RATES.filter((r) => r <= window.MSYT.MAX_RATE) : RATES);
  function renderSpeed() {
    const box = $("#speed");
    box.replaceChildren();
    box.hidden = mode !== "direct" && mode !== "youtube";
    for (const r of rates()) {
      const b = button(r === S.rate ? "on" : "", `${r}x`, () => setRate(r));
      box.append(b);
    }
  }
  function setRate(r) {
    S.rate = r;
    if (DV.el) DV.el.playbackRate = r;
    if (YP) YP.setRate(r);
    renderSpeed();
  }
  function stepRate(d) {
    if (mode !== "direct" && mode !== "youtube") return toast("Speed works with the direct video only (Safari).");
    const list = rates();
    const i = clamp(list.indexOf(S.rate) + d, 0, list.length - 1);
    setRate(list[i]);
    toast(`${list[i]}x`);
  }

  function applyVolume() {
    const v = Number($("#volume").value);
    if (YP) YP.setVolume(v, v === 0);
    if (DV.el) DV.el.volume = v;
    if (TP.player) {
      try { TP.player.setVolume(v); TP.player.setMuted(v === 0); } catch { /* not ready */ }
    }
  }
  $("#volume").value = String(store.get("volume", 1));
  $("#volume").addEventListener("input", () => {
    store.set("volume", Number($("#volume").value));
    applyVolume();
  });

  /* Direct */
  const DV = { el: null, want: null, src: null, failed: null };

  function pickStream() {
    const want = store.get("quality", 720);
    const list = S.streams;
    return list.filter((s) => s.height <= want).sort((a, b) => b.height - a.height)[0]
      || list.slice().sort((a, b) => a.height - b.height)[0];
  }

  function directCreate(at) {
    const v = document.createElement("video");
    v.playsInline = true;
    v.preload = "auto";
    v.addEventListener("loadedmetadata", () => { applyWant(); v.playbackRate = S.rate; });
    v.addEventListener("loadeddata", () => videoMsg(null));
    v.addEventListener("play", () => { showPlaying(true); requestDraw(); });
    v.addEventListener("playing", () => { videoMsg(null); showPlaying(true); requestDraw(); });
    v.addEventListener("pause", () => { showPlaying(false); requestDraw(); });
    v.addEventListener("seeked", () => requestDraw());
    v.addEventListener("waiting", () => requestDraw());
    v.addEventListener("error", () => directFailed());
    v.addEventListener("click", togglePlay);
    DV.el = v;
    $("#player").append(v);
    videoMsg("Loading the VOD");
    const s = pickStream();
    DV.src = s;
    DV.want = at;
    v.src = `${s.url}#t=${Math.max(0, at).toFixed(2)}`;
  }

  function applyWant() {
    const v = DV.el;
    if (!v || DV.want == null || v.readyState < 1) return;
    const t = DV.want;
    DV.want = null;
    if (Math.abs(v.currentTime - t) > 0.05) {
      try { v.currentTime = t; } catch { DV.want = t; }
    }
    requestDraw();
  }

  const directNow = () => (!DV.el ? 0 : DV.want != null ? DV.want : DV.el.currentTime);

  function directPlay() {
    const v = DV.el;
    if (!v) return;
    applyWant();
    let p;
    try { p = v.play(); } catch (e) { p = Promise.reject(e); }
    if (p && p.catch) {
      p.catch((e) => {
        if (v !== DV.el || (e && e.name === "AbortError")) return;
        showPlaying(!v.paused);
        if (e && e.name === "NotAllowedError") toast("The browser didn't let it start. Click Play again.");
        else directFailed(e && e.name);
      });
    }
  }

  function directSeek(t, fast) {
    const v = DV.el;
    if (!v) return;
    if (v.readyState < 1) {
      DV.want = t;
      return;
    }
    DV.want = null;
    try {
      if (fast && typeof v.fastSeek === "function") v.fastSeek(t);
      else v.currentTime = t;
    } catch {
      DV.want = t;
    }
  }

  function directFailed(why) {
    if (mode !== "direct" || DV.failed) return;
    const v = DV.el;
    DV.failed = (v && v.error && `error ${v.error.code}`) || why || "error";
    const at = vodNow();
    toast("The direct video didn't load, so this stream is on Twitch's player for now.");
    startPlayer(at);
  }

  /* Twitch: it reports its position about twice a second, so the page keeps
     its own clock (set on each seek, run by the wall clock while playing,
     held while Twitch buffers, corrected by Twitch's reports). */
  const TP = {
    player: null, ready: false, playing: false, starting: false, base: 0, at: 0, guardUntil: 0,
    lastReport: null, hintTimer: 0, poll: 0, seeking: false, seekAt: 0, sawBuffer: false, stalled: false,
    playAsked: -1e9, pauseAsked: -1e9, sentAt: -1e9, want: null,
  };

  const running = () => TP.playing && !TP.seeking && !TP.stalled;
  const twitchNow = () => (running() ? TP.base + (performance.now() - TP.at) / 1000 : TP.base);
  function setClock(v) {
    TP.base = v;
    TP.at = performance.now();
  }
  function twitchTime(t) {
    t = Math.max(0, Math.floor(t));
    return `${Math.floor(t / 3600)}h${Math.floor((t % 3600) / 60)}m${t % 60}s`;
  }

  function twitchCreate(at) {
    setClock(at);
    const P = window.Twitch && window.Twitch.Player;
    if (!P) {
      videoMsg("Twitch's player didn't load. Check the connection, then reopen the stream.");
      return;
    }
    videoMsg("Loading the Twitch VOD");
    TP.player = new P("player", {
      video: S.vodId, time: twitchTime(at), autoplay: false, controls: false,
      width: "100%", height: "100%", parent: [location.hostname],
    });
    TP.want = at;
    const player = TP.player;
    TP.poll = setInterval(() => {
      if (TP.player !== player) return clearInterval(TP.poll);
      if (!TP.ready) checkReady();
      twitchReconcile();
    }, 250);
    const on = (name, fn) => { if (P[name]) TP.player.addEventListener(P[name], fn); };
    on("READY", markReady);
    on("VIDEO_READY", markReady);
    on("PLAY", onPlay);
    on("PLAYING", onPlaying);
    on("PAUSE", onPauseMessage);
    on("ENDED", onPaused);
    on("SEEK", onSeekMessage);
    on("PLAYBACK_BLOCKED", () => {
      TP.starting = false;
      showPlaying(false);
      $("#player-hint").hidden = false;
    });
  }

  function markReady() {
    if (TP.ready || !TP.player) return;
    TP.ready = true;
    videoMsg(null);
    applyVolume();
    if (TP.want != null) sendSeek(TP.want);
  }
  function sendSeek(v) {
    TP.sentAt = performance.now();
    try { TP.player.seek(v); } catch { /* not loaded yet */ }
  }
  function twitchGo(v) {
    setClock(v);
    TP.seeking = TP.playing;
    TP.sawBuffer = false;
    TP.seekAt = performance.now();
    TP.guardUntil = performance.now() + 2000;
    if (TP.player) sendSeek(v);
  }
  function twitchSeek(v) {
    TP.want = v;
    twitchGo(v);
  }
  function onSeekMessage(arg) {
    markReady();
    if (arg && typeof arg.position === "number" && TP.want != null && Math.abs(arg.position - TP.want) < 0.25) TP.want = null;
  }
  function resendSeek() {
    if (TP.want == null) return;
    const w = TP.want;
    TP.want = null;
    if (performance.now() - TP.sentAt > 700) twitchGo(w);
  }
  function onPlay() {
    markReady();
    if (!TP.starting && !TP.playing && performance.now() - TP.pauseAsked < 1500) return;
    TP.starting = true;
    showPlaying(true);
    resendSeek();
    requestDraw();
  }
  function onPlaying() {
    markReady();
    const t = performance.now();
    if (!TP.starting && !TP.playing && t - TP.pauseAsked < 1500) {
      try { TP.player.pause(); } catch { /* ignore */ }
      return;
    }
    clearTimeout(TP.hintTimer);
    $("#player-hint").hidden = true;
    resendSeek();
    if (!TP.playing) {
      TP.playing = true;
      setClock(TP.base);
      TP.guardUntil = Math.max(TP.guardUntil, t + 1500);
    }
    TP.starting = false;
    showPlaying(true);
    requestDraw();
  }
  function onPaused() {
    if (TP.playing) setClock(twitchNow());
    TP.playing = false;
    TP.starting = false;
    TP.seeking = false;
    TP.stalled = false;
    showPlaying(false);
    requestDraw();
  }
  function onPauseMessage() {
    const t = performance.now();
    if ((TP.playing || TP.starting) && (t - TP.sentAt < 1200 || t - TP.playAsked < 1500)) return;
    onPaused();
  }
  function twitchPlay() {
    if (!TP.player) return;
    TP.starting = true;
    TP.playAsked = performance.now();
    showPlaying(true);
    try { TP.player.play(); } catch { /* not loaded yet */ }
    clearTimeout(TP.hintTimer);
    TP.hintTimer = setTimeout(() => { if (!TP.playing && TP.starting) $("#player-hint").hidden = false; }, 2500);
  }
  function twitchPause() {
    if (!TP.player) return;
    TP.pauseAsked = performance.now();
    onPaused();
    try { TP.player.pause(); } catch { /* not loaded yet */ }
  }
  function playbackState() {
    try {
      const s = TP.player.getPlayerState && TP.player.getPlayerState();
      return (s && s.playback) || null;
    } catch {
      return null;
    }
  }
  function checkReady() {
    let dur = 0;
    try { dur = TP.player.getDuration() || 0; } catch { /* ignore */ }
    if (dur > 0) markReady();
  }
  function twitchReconcile() {
    if (!TP.player) return;
    const t = performance.now();
    const state = playbackState();
    if (TP.playing) {
      const since = t - TP.seekAt;
      if (TP.seeking) {
        if (state === "Buffering") TP.sawBuffer = true;
        const resumed = state === "Playing" && (TP.sawBuffer || since > 350);
        if (resumed || since > (state ? 6000 : 600)) {
          TP.seeking = false;
          setClock(TP.base);
        }
      } else if (state === "Buffering" && !TP.stalled) {
        setClock(twitchNow());
        TP.stalled = true;
      } else if (state === "Playing" && TP.stalled) {
        TP.stalled = false;
        setClock(TP.base);
      } else if (state === "Idle" && t - TP.sentAt > 1500 && t - TP.playAsked > 1500) {
        onPaused();
        return;
      }
    }
    let r;
    try { r = TP.player.getCurrentTime(); } catch { return; }
    if (typeof r !== "number" || !Number.isFinite(r) || r === TP.lastReport) return;
    const prev = TP.lastReport;
    TP.lastReport = r;
    if (t < TP.guardUntil || TP.seeking || TP.stalled) return;
    if (!TP.playing) {
      const moving = prev !== null && r > prev + 0.2;
      if (moving && (TP.starting || (state === "Playing" && t - TP.pauseAsked > 1500))) {
        TP.starting = true;
        setClock(r);
        onPlaying();
      }
      return;
    }
    const d = r - twitchNow();
    if (Math.abs(d) >= 0.1) setClock(r);
  }

  /* ---------- waveforms ---------- */

  const LANE_COLORS = { mic: "#ffd166", game: "#4cc2ff", desktop: "#4cc2ff", vc: "#6ee7a0", voice: "#6ee7a0",
    music: "#b07cff", spotify: "#b07cff", vod: "#9aa3b5", mix: "#9aa3b5" };
  function laneColor(w) {
    const s = `${w.short || ""} ${w.label || ""}`.toLowerCase();
    for (const [k, c] of Object.entries(LANE_COLORS)) if (s.includes(k)) return c;
    return "#9aa3b5";
  }

  async function loadWaves(token) {
    const man = S.manifest;
    const list = Array.isArray(man.waveforms) && man.waveforms.length ? man.waveforms
      : [{ track: 0, label: "Mic", short: "Mic", file: "waveform.bin", rate: (man.waveform || {}).rate || 50 }];
    S.waves = list.map((w) => ({ ...w, color: laneColor(w), peaks: null, mips: null }));
    if (!S.lanesOn.size) for (const w of S.waves) S.lanesOn.add(w.short || w.label);
    renderLaneChips();
    sizeCanvases();
    await pool(S.waves, 3, async (w) => {
      try {
        const r = await dbx.download(`${S.clip.folder}/${w.file}`);
        const buf = new Uint8Array(await r.arrayBuffer());
        if (token !== S.open) return;
        w.peaks = buf;
        w.mips = buildMips(buf);
        requestDraw();
      } catch (e) {
        if (e instanceof AuthError) throw e;
        w.error = true;
      }
    });
  }

  // Level k holds the loudest of every 2^k samples, so a whole stream draws as fast as ten seconds of it.
  function buildMips(p) {
    const out = [p];
    let cur = p;
    while (cur.length > 256) {
      const n = Math.ceil(cur.length / 2);
      const next = new Uint8Array(n);
      for (let i = 0; i < n; i++) next[i] = Math.max(cur[2 * i], cur[2 * i + 1] || 0);
      out.push(next);
      cur = next;
    }
    return out;
  }

  function renderLaneChips() {
    const box = $("#lanes");
    box.replaceChildren();
    for (const w of S.waves) {
      const key = w.short || w.label;
      const b = button("chip lane-chip", key, () => {
        if (S.lanesOn.has(key)) S.lanesOn.delete(key);
        else S.lanesOn.add(key);
        store.set("lanes", [...S.lanesOn]);
        renderLaneChips();
        sizeCanvases();
        requestDraw();
      });
      b.style.setProperty("--tc", w.color);
      b.setAttribute("aria-pressed", String(S.lanesOn.has(key)));
      b.title = `${w.label || key}: show or hide its waveform`;
      box.append(b);
    }
  }

  /* ---------- the timeline ---------- */

  const RULER = 20;
  const FLAGS = 22;
  const LANE = 46;
  const tl = $("#tl");
  const ov = $("#overview");
  const tctx = tl.getContext("2d");
  const octx = ov.getContext("2d");
  let dpr = 1;
  let drawQueued = false;

  const lanesShown = () => S.waves.filter((w) => S.lanesOn.has(w.short || w.label));

  function sizeCanvases() {
    dpr = window.devicePixelRatio || 1;
    const h = RULER + FLAGS + Math.max(1, lanesShown().length) * LANE;
    tl.style.height = `${h}px`;
    for (const c of [tl, ov]) {
      const r = c.getBoundingClientRect();
      c.width = Math.max(1, Math.round(r.width * dpr));
      c.height = Math.max(1, Math.round(r.height * dpr));
    }
    requestDraw();
  }
  window.addEventListener("resize", sizeCanvases);

  const W = () => tl.width / dpr;
  const xOf = (t) => ((t - S.view.start) / S.view.span) * W();
  const tOf = (x) => S.view.start + (x / W()) * S.view.span;

  function setView(start, span) {
    const d = S.duration || 1;
    span = clamp(span, Math.min(5, d), d);
    S.view = { start: clamp(start, 0, Math.max(0, d - span)), span };
    $("#zoom-label").textContent = `${fmtLen(span)} on screen`;
    requestDraw();
  }
  const centerOn = (t) => setView(t - S.view.span / 2, S.view.span);
  function centerIfOff(t) {
    if (t < S.view.start || t > S.view.start + S.view.span) centerOn(t);
  }
  function zoomAt(f, t) {
    const span = clamp(S.view.span * f, Math.min(5, S.duration || 5), S.duration || 1);
    const k = (t - S.view.start) / S.view.span;
    setView(t - k * span, span);
  }

  $("#zoom-in").addEventListener("click", () => zoomAt(0.5, now()));
  $("#zoom-out").addEventListener("click", () => zoomAt(2, now()));
  $("#zoom-fit").addEventListener("click", () => setView(0, S.duration));

  function requestDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(frame);
  }

  let lastSaved = 0;
  function frame() {
    drawQueued = false;
    if (current !== "screen-work" || !S.clip) return;
    const t = now();
    const playing = videoActive();
    if (playing && $("#follow").checked && S.scrub == null && !S.drag) {
      if (t > S.view.start + S.view.span * 0.95 || t < S.view.start) setView(t - S.view.span * 0.1, S.view.span);
    }
    $("#time").textContent = fmtTime(t, true);
    updateNear(t);
    trTick();
    drawTimeline(t);
    drawOverview(t);
    if (performance.now() - lastSaved > 5000) {
      lastSaved = performance.now();
      store.set(`pos.${S.clip.id}`, t);
    }
    if (playing || S.drag || S.scrub != null || TP.seeking) requestDraw();
  }

  function tickStep(span, w) {
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
    const per = span / Math.max(1, w / 90);
    return steps.find((s) => s >= per) || 7200;
  }

  function drawTimeline(t) {
    const w = W();
    const h = tl.height / dpr;
    const c = tctx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    // ruler
    c.fillStyle = "#161a21";
    c.fillRect(0, 0, w, RULER);
    const step = tickStep(S.view.span, w);
    c.fillStyle = "#8b93a3";
    c.strokeStyle = "#262c38";
    c.font = "11px ui-monospace, Menlo, Consolas, monospace";
    c.textBaseline = "middle";
    for (let s = Math.ceil(S.view.start / step) * step; s <= S.view.start + S.view.span; s += step) {
      const x = Math.round(xOf(s)) + 0.5;
      c.beginPath();
      c.moveTo(x, RULER - 6);
      c.lineTo(x, h);
      c.stroke();
      c.fillText(fmtTime(s), x + 4, RULER / 2);
    }
    // lanes
    const lanes = lanesShown();
    const top = RULER + FLAGS;
    lanes.forEach((wv, i) => {
      const y0 = top + i * LANE;
      c.fillStyle = i % 2 ? "#12151b" : "#10131a";
      c.fillRect(0, y0, w, LANE);
      drawWave(c, wv, y0, LANE, w);
      c.fillStyle = wv.color;
      c.globalAlpha = 0.9;
      c.font = "600 10px -apple-system, Segoe UI, sans-serif";
      c.textBaseline = "top";
      c.fillText(wv.short || wv.label, 6, y0 + 4);
      c.globalAlpha = 1;
    });
    if (!lanes.length) {
      c.fillStyle = "#8b93a3";
      c.font = "12px -apple-system, Segoe UI, sans-serif";
      c.textBaseline = "middle";
      c.fillText("All waveforms hidden: turn one on above.", 10, top + LANE / 2);
    }
    // clips (regions)
    for (const m of S.markers) {
      const r = mRegion(m);
      if (!r) continue;
      const x0 = xOf(r[0]);
      const x1 = xOf(r[1]);
      if (x1 < 0 || x0 > w) continue;
      const col = colorHex(m.color);
      c.fillStyle = col;
      c.globalAlpha = m === S.picked ? 0.2 : 0.1;
      c.fillRect(x0, RULER, x1 - x0, h - RULER);
      c.globalAlpha = m === S.picked ? 1 : 0.6;
      c.fillRect(x0, RULER + FLAGS - 4, x1 - x0, 4);
      c.fillRect(x0, RULER, 2, h - RULER);
      c.fillRect(x1 - 2, RULER, 2, h - RULER);
      c.globalAlpha = 1;
    }
    // markers: lines and flags first, then the notes on top where they fit
    c.font = "600 11px -apple-system, Segoe UI, sans-serif";
    c.textBaseline = "middle";
    const xs = [];
    for (const m of S.markers) {
      const x = Math.round(xOf(mClip(m))) + 0.5;
      if (x < -200 || x > w + 10) continue;
      const col = colorHex(m.color);
      const picked = m === S.picked;
      c.strokeStyle = col;
      c.globalAlpha = picked ? 1 : 0.75;
      c.lineWidth = picked ? 2 : 1;
      c.beginPath();
      c.moveTo(x, RULER);
      c.lineTo(x, h);
      c.stroke();
      c.fillStyle = col;
      c.beginPath();
      c.moveTo(x, RULER + 2);
      c.lineTo(x + 9, RULER + 7);
      c.lineTo(x, RULER + 12);
      c.closePath();
      c.fill();
      c.globalAlpha = 1;
      c.lineWidth = 1;
      xs.push([x, m]);
    }
    // A note shows only where it has room before the next flag (the picked one always does).
    for (let i = 0; i < xs.length; i++) {
      const [x, m] = xs[i];
      const label = m.note || "";
      if (!label) continue;
      const room = (i + 1 < xs.length ? xs[i + 1][0] : w + 400) - x - 16;
      const picked = m === S.picked;
      if (room < 40 && !picked) continue;
      let text = label;
      const max = picked ? 400 : Math.min(room, 320);
      if (c.measureText(text).width > max) {
        while (text.length > 3 && c.measureText(text + "…").width > max) text = text.slice(0, -1);
        text += "…";
      }
      const tw = c.measureText(text).width;
      c.fillStyle = "rgba(14, 16, 20, .85)";
      c.fillRect(x + 11, RULER + 1, tw + 6, FLAGS - 6);
      c.fillStyle = picked ? "#fff" : "#c9cfda";
      c.fillText(text, x + 14, RULER + 8);
    }
    // playhead
    const px = Math.round(xOf(t)) + 0.5;
    c.strokeStyle = "#ffffff";
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(px, 0);
    c.lineTo(px, h);
    c.stroke();
    c.fillStyle = "#ffffff";
    c.beginPath();
    c.moveTo(px - 6, 0);
    c.lineTo(px + 6, 0);
    c.lineTo(px, 8);
    c.closePath();
    c.fill();
    c.lineWidth = 1;
  }

  function drawWave(c, wv, y0, hgt, w) {
    if (!wv.mips) {
      c.fillStyle = "#3a4252";
      c.font = "11px -apple-system, Segoe UI, sans-serif";
      c.textBaseline = "middle";
      c.fillText(wv.error ? "Couldn't load this waveform" : "Loading…", 60, y0 + hgt / 2);
      return;
    }
    const rate = wv.rate || 50;
    const perPx = (S.view.span * rate) / w;              // samples per pixel at level 0
    let lv = 0;
    while (lv + 1 < wv.mips.length && (1 << (lv + 1)) <= perPx) lv++;
    const data = wv.mips[lv];
    const scale = 1 << lv;
    const mid = y0 + hgt / 2;
    const amp = (hgt / 2 - 3) / 255;
    c.fillStyle = wv.color;
    c.globalAlpha = 0.85;
    const cols = Math.ceil(w);
    for (let x = 0; x < cols; x++) {
      const a = Math.floor(((S.view.start + (x / w) * S.view.span) * rate) / scale);
      const b = Math.max(a + 1, Math.floor(((S.view.start + ((x + 1) / w) * S.view.span) * rate) / scale));
      let peak = 0;
      for (let i = a; i < b && i < data.length; i++) if (data[i] > peak) peak = data[i];
      if (!peak) continue;
      const hh = Math.max(1, peak * amp);
      c.fillRect(x, mid - hh, 1, hh * 2);
    }
    c.globalAlpha = 1;
  }

  function drawOverview(t) {
    const w = ov.width / dpr;
    const h = ov.height / dpr;
    const c = octx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    const d = S.duration || 1;
    const wv = S.waves.find((x) => x.mips);
    if (wv) {
      const rate = wv.rate || 50;
      const per = (d * rate) / w;
      let lv = 0;
      while (lv + 1 < wv.mips.length && (1 << (lv + 1)) <= per) lv++;
      const data = wv.mips[lv];
      const scale = 1 << lv;
      c.fillStyle = "#3a4252";
      for (let x = 0; x < w; x++) {
        const a = Math.floor(((x / w) * d * rate) / scale);
        const b = Math.max(a + 1, Math.floor((((x + 1) / w) * d * rate) / scale));
        let peak = 0;
        for (let i = a; i < b && i < data.length; i++) if (data[i] > peak) peak = data[i];
        const hh = (peak / 255) * (h / 2 - 2);
        c.fillRect(x, h / 2 - hh, 1, hh * 2);
      }
    }
    for (const m of S.markers) {
      c.fillStyle = colorHex(m.color);
      c.fillRect(Math.round((mClip(m) / d) * w), 0, 1, h);
    }
    c.strokeStyle = "#a970ff";
    c.fillStyle = "rgba(145, 71, 255, .15)";
    const vx = (S.view.start / d) * w;
    const vw = Math.max(3, (S.view.span / d) * w);
    c.fillRect(vx, 0, vw, h);
    c.strokeRect(vx + 0.5, 0.5, vw - 1, h - 1);
    c.fillStyle = "#fff";
    c.fillRect(Math.round((t / d) * w), 0, 2, h);
  }

  /* ---------- timeline mouse ---------- */

  function hitMarker(x, y) {
    let best = null;
    let bestD = 7;
    for (const m of S.markers) {
      const d = Math.abs(xOf(mClip(m)) - x);
      // The flag row catches a wide band; the line through the lanes a narrow one.
      const reach = y < RULER + FLAGS ? 9 : 4;
      if (d <= reach && d < bestD) {
        bestD = d;
        best = m;
      }
    }
    return best;
  }

  // A clip's edges are grabbed down in the lanes (the flag row belongs to the
  // flags), and only on a clip wide enough on screen to tell its edges apart.
  function hitEdge(x, y) {
    if (y < RULER + FLAGS) return null;
    const order = S.picked ? [S.picked, ...S.markers.filter((m) => m !== S.picked)] : S.markers;
    for (const m of order) {
      const r = mRegion(m);
      if (!r) continue;
      const x0 = xOf(r[0]);
      const x1 = xOf(r[1]);
      if (x1 - x0 < 14) continue;
      if (Math.abs(x0 - x) <= 5) return { m, side: "pre" };
      if (Math.abs(x1 - x) <= 5) return { m, side: "post" };
    }
    return null;
  }

  tl.addEventListener("pointermove", (ev) => {
    if (S.drag || S.scrub != null) return;
    const r = tl.getBoundingClientRect();
    const x = ev.clientX - r.left;
    const y = ev.clientY - r.top;
    tl.style.cursor = hitEdge(x, y) ? "ew-resize" : hitMarker(x, y) ? (ev.altKey ? "col-resize" : "grab") : "crosshair";
  });

  tl.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || !S.clip) return;
    const r = tl.getBoundingClientRect();
    const x = ev.clientX - r.left;
    const y = ev.clientY - r.top;
    tl.setPointerCapture(ev.pointerId);
    const edge = hitEdge(x, y);
    const m = edge ? null : hitMarker(x, y);
    if (edge) {
      const mm = edge.m;
      S.drag = { kind: "edge", m: mm, side: edge.side, pre: spanOf(mm.pre), post: spanOf(mm.post) };
      if (S.picked !== mm) pick(mm);
    } else if (m && ev.altKey) {
      S.drag = { kind: "span", m, pre: spanOf(m.pre), post: spanOf(m.post), moved: false };
      if (S.picked !== m) pick(m);
    } else if (m) {
      S.drag = { kind: "move", m, x0: x, at: mClip(m), from: mClip(m), moved: false };
      if (S.picked !== m) pick(m);
    } else {
      S.scrub = clamp(tOf(x), 0, S.duration);
      seekClip(S.scrub, true);
    }
    requestDraw();
  });

  tl.addEventListener("pointermove", (ev) => {
    if (!S.drag && S.scrub == null) return;
    const r = tl.getBoundingClientRect();
    const x = ev.clientX - r.left;
    const tt = clamp(tOf(x), 0, S.duration);
    const d = S.drag;
    if (S.scrub != null) {
      S.scrub = tt;
      seekClip(tt, true);
    } else if (d.kind === "move") {
      if (!d.moved && Math.abs(x - d.x0) < 4) return;
      d.moved = true;
      d.at = tt;
    } else if (d.kind === "edge") {
      const mt = mClip(d.m);
      if (d.side === "pre") d.pre = Math.max(0, mt - tt);
      else d.post = Math.max(0, tt - mt);
    } else if (d.kind === "span") {
      const mt = mClip(d.m);
      if (tt < mt) d.pre = mt - tt;
      else d.post = tt - mt;
      d.moved = true;
    }
    if (d) renderEditor(true);
    requestDraw();
  });

  function endDrag(cancel) {
    const d = S.drag;
    S.drag = null;
    if (S.scrub != null) {
      const tt = S.scrub;
      S.scrub = null;
      seekClip(tt);
      return;
    }
    if (!d || cancel) {
      renderEditor(true);
      requestDraw();
      return;
    }
    if (d.kind === "move") {
      if (d.moved && Math.abs(d.at - d.from) > 0.02) {
        moveMarker(d.m, d.at);
        changed(d.m);
        const m = d.m;
        const from = d.from;
        toast(`Marker moved to ${fmtTime(mClip(m), true)}`, { label: "Undo", run: () => { moveMarker(m, from); changed(m); } });
      } else {
        seekClip(mClip(d.m));
      }
    } else {
      const before = { pre: spanOf(d.m.pre), post: spanOf(d.m.post) };
      if (Math.abs(d.pre - before.pre) > 0.01 || Math.abs(d.post - before.post) > 0.01) {
        setSpan(d.m, d.pre, d.post);
        changed(d.m);
      }
    }
    requestDraw();
  }

  tl.addEventListener("pointerup", () => endDrag(false));
  tl.addEventListener("pointercancel", () => endDrag(true));
  tl.addEventListener("dblclick", (ev) => {
    const r = tl.getBoundingClientRect();
    const m = hitMarker(ev.clientX - r.left, ev.clientY - r.top);
    if (m) pick(m, { edit: true });
  });

  // Scroll: up/down zooms around the pointer, sideways (or Shift) moves along.
  tl.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const r = tl.getBoundingClientRect();
    const x = ev.clientX - r.left;
    const dx = ev.shiftKey ? ev.deltaY : ev.deltaX;
    const dy = ev.shiftKey ? 0 : ev.deltaY;
    if (Math.abs(dx) > Math.abs(dy)) {
      setView(S.view.start + (dx / W()) * S.view.span, S.view.span);
    } else if (dy) {
      zoomAt(Math.exp(dy * (ev.ctrlKey ? 0.01 : 0.002)), tOf(x));
    }
  }, { passive: false });

  // Overview: click or drag to move the view there (and the playhead with it).
  let ovDrag = false;
  function ovTo(ev) {
    const r = ov.getBoundingClientRect();
    const tt = clamp(((ev.clientX - r.left) / r.width) * (S.duration || 0), 0, S.duration);
    centerOn(tt);
    return tt;
  }
  ov.addEventListener("pointerdown", (ev) => {
    ovDrag = true;
    ov.setPointerCapture(ev.pointerId);
    ovTo(ev);
  });
  ov.addEventListener("pointermove", (ev) => { if (ovDrag) ovTo(ev); });
  ov.addEventListener("pointerup", (ev) => {
    if (!ovDrag) return;
    ovDrag = false;
    seekClip(ovTo(ev));
  });

  /* ---------- buttons and keys ---------- */

  $("#play").addEventListener("click", togglePlay);
  $("#add").addEventListener("click", addMarker);
  $("#keys-btn").addEventListener("click", () => { $("#keys").hidden = false; });
  $("#keys-close").addEventListener("click", () => { $("#keys").hidden = true; });
  $("#keys").addEventListener("click", (ev) => { if (ev.target === $("#keys")) $("#keys").hidden = true; });

  function nextMarker(dir) {
    const t = now();
    const list = S.markers;
    if (!list.length) return;
    const m = dir > 0 ? list.find((x) => mClip(x) > t + 0.05) : [...list].reverse().find((x) => mClip(x) < t - 0.05);
    if (m) pick(m, { seek: true });
  }

  let escAt = 0;
  document.addEventListener("keydown", (ev) => {
    if (current !== "screen-work") return;
    if (!$("#keys").hidden) {
      if (ev.key === "Escape" || ev.key === "?") $("#keys").hidden = true;
      return;
    }
    if (typing(ev.target) || ev.metaKey || ev.ctrlKey) return;
    const k = ev.key;
    const done = () => ev.preventDefault();
    if (k === " ") { done(); togglePlay(); }
    else if (k === "m" || k === "M") { done(); addMarker(); }
    else if (k === "i" || k === "I") { done(); setInOut("in"); }
    else if (k === "o" || k === "O") { done(); setInOut("out"); }
    else if ((k === "x" || k === "X") && S.picked) { done(); setSpan(S.picked, 0, 0); changed(S.picked); }
    else if (k === "Enter" && S.picked) { done(); pick(S.picked, { edit: true }); }
    else if ((k === "Delete" || k === "Backspace") && S.picked) { done(); deleteMarker(S.picked); }
    else if (k === "ArrowUp") { done(); nextMarker(-1); }
    else if (k === "ArrowDown") { done(); nextMarker(1); }
    else if (k === "ArrowLeft" || k === "ArrowRight") {
      done();
      const step = ev.altKey ? 0.1 : ev.shiftKey ? 1 : 5;
      seekClip(now() + (k === "ArrowLeft" ? -step : step));
    }
    else if (k === "[") { done(); stepRate(-1); }
    else if (k === "]") { done(); stepRate(1); }
    else if (k === "+" || k === "=") { done(); zoomAt(0.5, now()); }
    else if (k === "-" || k === "_") { done(); zoomAt(2, now()); }
    else if (k === "0") { done(); setView(0, S.duration); }
    else if (k === "?") { done(); $("#keys").hidden = false; }
    else if (k === "Escape") {
      done();
      if (S.drag) { endDrag(true); return; }
      if (S.picked) { pick(null); escAt = performance.now(); return; }
      if (performance.now() - escAt < 800) { closeWork(); showList(); }
      escAt = performance.now();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && current === "screen-work") pollWork();
    if (!document.hidden && current === "screen-list") refreshList();
  });

  /* ---------- start ---------- */

  // For the automated click-through only (desk.html?test=1): read-only peeks at positions.
  if (/[?&]test=1\b/.test(location.search)) {
    window.__desk = { S, xOf, mClip, mRegion, asked: () => asked, pc: () => pcState };
  }

  renderSync();
  if (!APP_KEY) show("screen-setup");
  else if (!auth.signedIn()) showConnect();
  else {
    outbox.flush();
    showList();
  }
  /* ---------- the menu (top left): Streams here, Editor in acc/ ---------- */

  {
    const menu = $("#nav-menu");
    const close = () => { menu.hidden = true; };
    for (const b of $$("[data-menu]")) {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!menu.hidden) return close();
        const r = b.getBoundingClientRect();
        menu.style.left = `${r.left}px`;
        menu.style.top = `${r.bottom + 6}px`;
        menu.hidden = false;
      });
    }
    document.addEventListener("click", (e) => { if (!menu.contains(e.target)) close(); });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !menu.hidden) { e.stopPropagation(); close(); }
    }, true);
  }
})();
