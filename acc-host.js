"use strict";

/* The desk page's Editor: ACC itself (the clip editor's own app.js, editor.js,
   sequence.js, text.js, overlay.js... copied into acc/ at deploy time by
   build_acc.py), running on the shorts editor's Mac instead of Aaron's PC.

   ACC talks to its server with fetch("/api/..."), and plays media from
   "/api/media", "/sessions/..." and friends. This file loads first and
   answers all of that through Dropbox instead, so the editor he uses is the
   one Aaron uses, line for line. What stands in for the server on the PC side
   is clip-editor/desk_edit.py, a thread of the Clip Catcher worker: it gets
   clips ready (desk/state.json lists them), keeps the music and sound effects
   where this page can reach them (desk/library.json), and renders exports
   (desk/inbox requests) into TikTok Finals, then back to Dropbox for him.

   Sign-in is the desk page's own: the same browser storage ("dk." keys), so
   signing in there signs this in. Anything ACC asks for that only makes sense
   on Aaron's PC answers with a plain "not on the desk" error. */

(() => {
  const CFG = window.MARKER_SYNC_CONFIG || {};
  const APP_KEY = String(CFG.dropboxAppKey || "").trim();
  const API = CFG.apiBase || "https://api.dropboxapi.com";
  const CONTENT = CFG.contentBase || "https://content.dropboxapi.com";
  const REMOTE = "/Clip Catcher/desk";          // desk_edit.REMOTE: the big files
  const STATE = "/desk/state.json";
  const LIBRARY = "/desk/library.json";
  const INBOX = "/desk/inbox";
  const EDITS = "/desk/edits";
  const PC_ON_S = 180;
  const LINK_TTL_MS = 3.5 * 3600 * 1000;        // Dropbox temporary links last 4 hours
  const realFetch = window.fetch.bind(window);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const parseJson = (t) => { try { return JSON.parse(t); } catch { return null; } };
  const newId = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  const store = {
    get(k, d = null) { try { const v = localStorage.getItem("dk." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("dk." + k, JSON.stringify(v)); } catch { /* full */ } },
    del(k) { try { localStorage.removeItem("dk." + k); } catch { /* ignore */ } },
  };

  class AuthError extends Error {}
  class ApiError extends Error {
    constructor(status, summary) { super(summary || `Dropbox error ${status}`); this.status = status; this.summary = summary || ""; }
  }
  const notFound = (e) => e instanceof ApiError && e.status === 409 && /not_found/.test(e.summary);

  /* ---------- Dropbox (the desk page's sign-in, refresh only) ---------- */

  const auth = {
    refreshing: null,
    data() { return store.get("auth"); },
    signedIn() { const a = this.data(); return !!(a && a.refresh); },
    async token(force) {
      const a = this.data();
      if (!a || !a.refresh) throw new AuthError("Not signed in to Dropbox");
      if (!force && a.access && Date.now() < a.exp) return a.access;
      if (!this.refreshing) {
        this.refreshing = (async () => {
          try {
            const r = await realFetch(`${API}/oauth2/token`, {
              method: "POST",
              body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: a.refresh, client_id: APP_KEY }),
            });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) {
              if (j.error === "invalid_grant") { store.del("auth"); throw new AuthError("Dropbox needs you to sign in again"); }
              throw new ApiError(r.status, j.error_description || j.error);
            }
            const cur = this.data() || a;
            cur.access = j.access_token;
            cur.exp = Date.now() + (j.expires_in - 120) * 1000;
            store.set("auth", cur);
            return cur.access;
          } finally { this.refreshing = null; }
        })();
      }
      return this.refreshing;
    },
  };

  const headerJson = (o) => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

  async function call(url, init, retried) {
    const token = await auth.token();
    const r = await realFetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } });
    if (r.status === 401 && !retried) { await auth.token(true); return call(url, init, true); }
    if (r.status === 429 && !retried) { await sleep(1000 * (Number(r.headers.get("Retry-After")) || 2)); return call(url, init, true); }
    if (!r.ok) {
      let summary = "";
      try { const t = await r.text(); summary = (parseJson(t) || {}).error_summary || t; } catch { /* none */ }
      if (r.status === 401) throw new AuthError(summary);
      throw new ApiError(r.status, String(summary).slice(0, 300));
    }
    return r;
  }

  const dbx = {
    async rpc(name, args) {
      return (await call(`${API}/2/${name}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args) })).json();
    },
    download(path) {
      return call(`${CONTENT}/2/files/download`, { method: "POST", headers: { "Dropbox-API-Arg": headerJson({ path }) } });
    },
    async upload(path, body) {
      return (await call(`${CONTENT}/2/files/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "Dropbox-API-Arg": headerJson({ path, mode: "overwrite", mute: true, autorename: false }) },
        body: body instanceof Blob ? body : new Blob([body]),
      })).json();
    },
    // A big file in 8 MB pieces (one call takes at most 150 MB), with progress.
    async uploadBig(path, file, onProgress, signal) {
      const CHUNK = 8 * 1024 * 1024;
      if (file.size <= CHUNK) { const md = await this.upload(path, file); onProgress?.(1); return md; }
      const post = (endpoint, arg, body) => call(`${CONTENT}/2/${endpoint}`, {
        method: "POST", signal, headers: { "Content-Type": "application/octet-stream", "Dropbox-API-Arg": headerJson(arg) }, body,
      }).then((r) => r.json());
      const { session_id } = await post("files/upload_session/start", { close: false }, file.slice(0, CHUNK));
      let offset = CHUNK;
      for (;;) {
        onProgress?.(offset / file.size);
        const end = Math.min(offset + CHUNK, file.size);
        const cursor = { session_id, offset };
        if (end >= file.size) {
          const md = await post("files/upload_session/finish",
            { cursor, commit: { path, mode: "overwrite", autorename: false, mute: true } }, file.slice(offset, end));
          onProgress?.(1);
          return md;
        }
        await post("files/upload_session/append_v2", { cursor, close: false }, file.slice(offset, end));
        offset = end;
      }
    },
    async meta(path) { try { return await this.rpc("files/get_metadata", { path }); } catch (e) { if (notFound(e)) return null; throw e; } },
    async remove(path) { try { await this.rpc("files/delete_v2", { path }); } catch (e) { if (!notFound(e)) throw e; } },
    links: new Map(),
    async link(path) {
      const hit = this.links.get(path.toLowerCase());
      if (hit && Date.now() - hit.at < LINK_TTL_MS) return hit.link;
      const p = (async () => (await this.rpc("files/get_temporary_link", { path })).link)();
      this.links.set(path.toLowerCase(), { link: p, at: Date.now() });
      try { return await p; } catch (e) { this.links.delete(path.toLowerCase()); throw e; }
    },
  };

  async function readJson(path) {
    try { return parseJson(await (await dbx.download(path)).text()); } catch (e) { if (notFound(e)) return null; throw e; }
  }

  /* ---------- what the PC published ---------- */

  const DESK = {
    state: null, stateAt: 0, stateP: null,
    library: null, libraryAt: 0, libraryP: null,
    sent: new Map(),              // request id -> sent at (until the PC lists it as read)
    local: { presets: null, overlays: null, setups: null, uploads: [] },   // saved here, not yet republished by the PC
  };

  async function state(maxAgeMs = 3000) {
    if (DESK.state && Date.now() - DESK.stateAt < maxAgeMs) return DESK.state;
    if (!DESK.stateP) {
      DESK.stateP = (async () => {
        try {
          const s = await readJson(STATE);
          DESK.state = s || { clips: [], jobs: [], presets: [], overlays: [], setups: [], requests: [] };
          DESK.stateAt = Date.now();
          for (const id of DESK.state.requests || []) DESK.sent.delete(id);
          return DESK.state;
        } finally { DESK.stateP = null; }
      })();
    }
    return DESK.stateP;
  }

  async function library(maxAgeMs = 60000) {
    if (DESK.library && Date.now() - DESK.libraryAt < maxAgeMs) return DESK.library;
    if (!DESK.libraryP) {
      DESK.libraryP = (async () => {
        try {
          DESK.library = (await readJson(LIBRARY)) || { music: { songs: [] }, sfx: { songs: [] } };
          DESK.libraryAt = Date.now();
          return DESK.library;
        } finally { DESK.libraryP = null; }
      })();
    }
    return DESK.libraryP;
  }

  function pcOn(s) {
    const seen = s?.pc?.seen_at ? (Date.now() - Date.parse(s.pc.seen_at)) / 1000 : Infinity;
    return seen < PC_ON_S;
  }

  // A request for the PC: one file in desk/inbox, read and deleted there.
  async function request(req) {
    const id = req.id || newId("r");
    await dbx.upload(`${INBOX}/${id}.json`, JSON.stringify({ ...req, id, at: new Date().toISOString() }));
    DESK.sent.set(id, Date.now());
    return id;
  }

  const clipId = (path) => String(path || "").replace(/^desk:/, "");
  async function clipOf(idOrPath) {
    const id = clipId(idOrPath);
    const s = await state(10000);
    const c = (s.clips || []).find((x) => x.id === id);
    if (!c) throw new HttpError(404, "That clip isn't on the desk any more");
    return c;
  }

  /* ---------- the routes: what ACC's server would have said ---------- */

  class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
  const fileAt = async (path, init) => realFetch(await dbx.link(path), init && init.headers ? { headers: init.headers } : undefined);
  const notHere = () => { throw new HttpError(501, "That's only on Aaron's PC, not on the desk page."); };

  const editPath = (path, fmt) => `${EDITS}/${clipId(path).replace(/[^A-Za-z0-9_-]/g, "")}-${fmt === "horizontal" ? "horizontal" : "vertical"}.json`;

  function queueDoc(s) {
    const done = new Set((s.jobs || []).filter((j) => j.status === "done").map((j) => j.clip));
    const row = (c) => ({ name: c.name, path: "desk:" + c.id, size: c.size, mtime: Date.parse(c.added_at || 0) / 1000,
      done: done.has(c.id), live: null, desk: c });
    const ready = (s.clips || []).filter((c) => c.status === "ready");
    return {
      stage1_dir: "the desk",
      groups: [
        { vod: "From Aaron", clips: ready.filter((c) => c.kind === "pushed").map(row) },
        { vod: "Your files", clips: ready.filter((c) => c.kind === "upload").map(row) },
      ].filter((g) => g.clips.length),
    };
  }

  function jobState(s, id) {
    if (id.startsWith("open-")) return { status: "done", progress: 1, result: null };
    const j = (s.jobs || []).find((x) => x.id === id);
    const err = (s.errors || {})[id];
    if (err) return { status: "error", error: err };
    if (!j) {
      return { status: "running", progress: 0, message: pcOn(s) ? "Sent to Aaron's PC" : "Waiting for Aaron's PC to come on" };
    }
    if (j.status === "done") return { status: "done", progress: 1, result: j.result || { name: j.name, dur: 0 } };
    if (j.status === "failed") return { status: "error", error: j.error || "the export failed on Aaron's PC" };
    return { status: "running", progress: j.progress || 0, message: j.status };
  }

  async function sha1Name(bytes) {
    const d = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
    return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 20);
  }
  function imageExt(b) {                       // live._image_ext
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return ".png";
    if (b[0] === 0xff && b[1] === 0xd8) return ".jpg";
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return ".webp";
    if (b[0] === 0x42 && b[1] === 0x4d) return ".bmp";
    return null;
  }

  async function bodyJson(init) {
    const b = init && init.body;
    if (b == null) return {};
    return typeof b === "string" ? (parseJson(b) || {}) : {};
  }

  const ROUTES = [
    // ---- the app shell ----
    ["GET", /^\/api\/config$/, async () => json({
      tracks: [], timeline_scroll: 2, nvenc: true, ...((await state()).config || {}),
      stage2_dir: "Aaron's TikTok Finals (and your Editor list, to download)", live_dir: "", stage1_dir: "", desk: true,
    })],
    ["GET", /^\/api\/queue$/, async () => json(queueDoc(await state()))],
    ["GET", /^\/api\/export-queue$/, async () => json({ items: [] })],
    ["GET", /^\/api\/exports$/, async () => json(((await state()).jobs || []).filter((j) => j.status === "done")
      .map((j) => ({ name: j.result?.name || j.name, size: j.bytes || 0, mtime: Date.parse(j.done_at || 0) / 1000 })))],
    ["GET", /^\/api\/desk$/, async () => json({ clips: [] })],
    ["GET", /^\/api\/archive$/, async () => json({ groups: [], tags: [], archive_dir: null, found: false })],

    // ---- opening a clip ----
    ["POST", /^\/api\/clip\/open$/, async (m, q, init) => {
      const c = await clipOf((await bodyJson(init)).path);
      if (c.status !== "ready") throw new HttpError(409, "That clip isn't ready yet");
      return json({ session_id: c.id, job_id: "open-" + c.id, dur: c.dur });
    }],
    ["GET", /^\/api\/session\/([^/]+)\/meta$/, async (m) => {
      const c = await clipOf(m[1]);
      return json({ src: "desk:" + c.id, media: null, start: 0, dur: c.dur, created: Date.parse(c.ready_at || 0) / 1000,
        source_info: c.source_info, desk: true });
    }],
    ["GET", /^\/api\/session\/([^/]+)\/peaks$/, async (m) => {
      const c = await clipOf(m[1]);
      return json(Array.from({ length: c.tracks || 0 }, () => null));
    }],
    ["GET", /^\/sessions\/([^/]+)\/track(\d+)\.m4a$/, async (m, q, init) => {
      const c = await clipOf(m[1]);
      return fileAt(`${c.remote_dir}/track${m[2]}.m4a`, init);
    }],
    ["GET", /^\/api\/media$/, async (m, q, init) => fileAt((await clipOf(q.get("path"))).video, init)],
    ["GET", /^\/api\/jobs\/(.+)$/, async (m) => json(jobState(await state(m[1].startsWith("open-") ? 60000 : 2500), m[1]))],

    // ---- saved edits ----
    ["GET", /^\/api\/live\/edit$/, async (m, q) => json({ edit: await readJson(editPath(q.get("path"), q.get("format"))) })],
    ["POST", /^\/api\/live\/edit$/, async (m, q, init) => {
      const b = await bodyJson(init);
      await dbx.upload(editPath(b.path, b.format), JSON.stringify(b.edit || {}));
      return json({ ok: true });
    }],
    ["GET", /^\/api\/live\/intro$/, async () => json({ exists: false })],

    // ---- export: rendered on Aaron's PC ----
    ["POST", /^\/api\/live\/export$/, async (m, q, init) => {
      const b = await bodyJson(init);
      const c = await clipOf(b.session_id);
      const { session_id, name, ...edit } = b;
      const id = newId("x");
      await request({ type: "export", id, clip: c.id, name: name || c.name, edit });
      return json({ job_id: id });
    }],

    // ---- looks, overlays, watermark, hashtags ----
    ["GET", /^\/api\/presets$/, async () => json({ presets: DESK.local.presets || (await state()).presets || [] })],
    ["POST", /^\/api\/presets$/, async (m, q, init) => {
      const p = await bodyJson(init);
      await request({ type: "preset", op: "save", preset: p });
      const list = (DESK.local.presets || (await state()).presets || []).filter((x) => (x.name || "").toLowerCase() !== (p.name || "").toLowerCase());
      list.push(p);
      list.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      DESK.local.presets = list;
      return json({ presets: list });
    }],
    ["POST", /^\/api\/presets\/delete$/, async (m, q, init) => {
      const { name } = await bodyJson(init);
      await request({ type: "preset", op: "delete", name });
      DESK.local.presets = (DESK.local.presets || (await state()).presets || []).filter((x) => (x.name || "").toLowerCase() !== (name || "").toLowerCase());
      return json({ presets: DESK.local.presets });
    }],
    ["GET", /^\/api\/overlays$/, async () => json({ overlays: DESK.local.overlays || (await state()).overlays || [] })],
    ["POST", /^\/api\/overlays$/, async (m, q, init) => {
      const item = await bodyJson(init);
      item.id = item.id || `ov${Date.now().toString(16)}`;
      await request({ type: "overlay", op: "save", item });
      const list = (DESK.local.overlays || (await state()).overlays || []).filter((o) => o.id !== item.id);
      list.push({ id: item.id, name: item.name, src: item.src, place: { [item.format || "vertical"]: item.place } });
      DESK.local.overlays = list;
      return json({ overlays: list, id: item.id });
    }],
    ["POST", /^\/api\/overlays\/delete$/, async (m, q, init) => {
      const { id } = await bodyJson(init);
      await request({ type: "overlay", op: "delete", id });
      DESK.local.overlays = (DESK.local.overlays || (await state()).overlays || []).filter((o) => o.id !== id);
      return json({ overlays: DESK.local.overlays });
    }],
    ["GET", /^\/api\/overlay-setups$/, async () => json({ setups: DESK.local.setups || (await state()).setups || [] })],
    ["POST", /^\/api\/overlay-setups$/, async (m, q, init) => {
      const item = await bodyJson(init);
      const list0 = DESK.local.setups || (await state()).setups || [];
      const old = list0.find((s) => (s.name || "").toLowerCase() === (item.name || "").toLowerCase());
      item.id = item.id || old?.id || `st${Date.now().toString(16)}`;
      await request({ type: "setup", op: "save", item });
      const list = list0.filter((s) => s.id !== item.id);
      list.push({ id: item.id, name: item.name, items: item.items || [] });
      DESK.local.setups = list;
      return json({ setups: list, id: item.id });
    }],
    ["POST", /^\/api\/overlay-setups\/delete$/, async (m, q, init) => {
      const { id } = await bodyJson(init);
      await request({ type: "setup", op: "delete", id });
      DESK.local.setups = (DESK.local.setups || (await state()).setups || []).filter((s) => s.id !== id);
      return json({ setups: DESK.local.setups });
    }],
    ["GET", /^\/api\/watermark$/, async () => {
      const w = (await state()).watermark || {};
      return json({ exists: !!w.exists, aspect: w.aspect || 4, path: "Aaron's watermark" });
    }],
    ["GET", /^\/api\/watermark\/image$/, async (m, q, init) => fileAt(`${REMOTE}/watermark.png`, init)],
    ["GET", /^\/api\/posting\/presets$/, async () => json((await state()).hashtags || { presets: [], last: null, yt_title_max: 100 })],

    // ---- images dropped on the video tracks ----
    ["POST", /^\/api\/images$/, async (m, q, init) => {
      const buf = init.body instanceof Blob ? await init.body.arrayBuffer() : init.body instanceof ArrayBuffer ? init.body : await new Response(init.body).arrayBuffer();
      const bytes = new Uint8Array(buf);
      if (bytes.length > 64 * 1024 * 1024) throw new HttpError(422, "that image is over 64 MB");
      const ext = imageExt(bytes);
      if (!ext) throw new HttpError(422, "that isn't a PNG, JPG, WebP or BMP image");
      const name = (await sha1Name(buf)) + ext;
      const bmp = await createImageBitmap(new Blob([buf]));
      await dbx.upload(`${REMOTE}/images/${name}`, new Blob([buf]));
      return json({ img: name, iw: bmp.width, ih: bmp.height });
    }],
    ["GET", /^\/api\/images\/([^/]+)$/, async (m, q, init) => fileAt(`${REMOTE}/images/${decodeURIComponent(m[1])}`, init)],

    // ---- music and sound effects (copied to Dropbox by the PC) ----
    ["GET", /^\/api\/music$/, async (m, q) => {
      const lib = await library();
      const kind = q.get("lib") === "sfx" ? "sfx" : "music";
      return json({ exists: true, folders: [], tags: [], ...(lib[kind] || {}), songs: (lib[kind] || {}).songs || [] });
    }],
    ["GET", /^\/api\/music\/file$/, async (m, q, init) => {
      const rel = q.get("rel");
      const lib = await library();
      const s = [...(lib.music?.songs || []), ...(lib.sfx?.songs || [])].find((x) => x.rel === rel);
      if (!s) throw new HttpError(404, "That song isn't on the desk yet (Aaron's PC is still copying the library)");
      return fileAt(s.remote, init);
    }],
    ["GET", /^\/api\/music\/loudness$/, async (m, q) => {
      const lib = await library();
      const s = [...(lib.music?.songs || []), ...(lib.sfx?.songs || [])].find((x) => x.rel === q.get("rel"));
      return json({ lufs: s && s.lufs != null ? s.lufs : null });
    }],
    ["POST", /^\/api\/music\/tags$/, async (m, q, init) => {
      const b = await bodyJson(init);
      await request({ type: "tags", rel: b.rel, tags: b.tags });
      const tags = Array.isArray(b.tags) ? b.tags : String(b.tags || "").split(/[;,]/).map((t) => t.trim()).filter(Boolean);
      return json({ rel: b.rel, tags });
    }],

    // ---- Uploads: his finished shorts, posted by Aaron's PC (desk_edit.py) ----
    ["GET", /^\/api\/posting\/uploads$/, async () => json(uploadsDoc(await state()))],
    ["POST", /^\/api\/posting\/retry$/, async (m, q, init) => {
      await request({ type: "post-retry", post: (await bodyJson(init)).id });
      return json({ ok: true });
    }],
    ["POST", /^\/api\/posting\/incoming\/(retry|hide)$/, async (m, q, init) => {
      await request({ type: `post-${m[1]}`, upload: (await bodyJson(init)).id });   // not "id": that names the inbox file
      return json({ ok: true });
    }],

    // ---- read at startup by pages the desk doesn't show (Recordings, markers) ----
    ["GET", /^\/api\/marks\/prefs$/, async () => json({})],
    ["GET", /^\/api\/(catcher\/home|marks\/clips|editor-clips)$/, async () => { throw new HttpError(404, "Not on the desk page"); }],

    // ---- things only Aaron's PC does ----
    ["POST", /^\/api\/export-queue/, notHere],
    ["POST", /^\/api\/export\/queue$/, notHere],
    ["POST", /^\/api\/live\/open-folder$/, notHere],
    ["POST", /^\/api\/clip\/rename$/, notHere],
    ["POST", /^\/api\/live\/join$/, notHere],
  ];

  // The Uploads page's view: what the PC published, plus uploads sent from
  // this page that the PC hasn't read yet.
  function uploadsDoc(s) {
    const h = s.hashtags || {};
    const doc = s.uploads || { connected: false, slots: [], posts: [], incoming: [], calendar_error: null };
    const read = new Set(s.requests || []);
    DESK.local.uploads = DESK.local.uploads.filter((u) => !read.has(u.id) && Date.now() - u.at < 6 * 3600 * 1000);
    const listed = new Set((doc.incoming || []).map((x) => x.id));
    return {
      presets: h.presets || [], last: h.last ?? null, campaigns: h.campaigns || [], yt_title_max: h.yt_title_max || 100,
      ...doc,
      incoming: [...DESK.local.uploads.filter((u) => !listed.has(u.id)).map((u) => ({ ...u, status: "sent" })), ...(doc.incoming || [])],
    };
  }

  // The Uploads page's send (uploads.js calls this instead of the PC's upload
  // route): the file into Dropbox, then a request for Aaron's PC to fetch it
  // into TikTok Finals and post it.
  window.ACC_UPLOAD_SHORT = async (file, caption, onProgress) => {
    const id = newId("p");
    const name = String(file.name || "short.mp4").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 120);
    const remote = `${REMOTE}/posts/${id}/${name}`;
    await dbx.uploadBig(remote, file, onProgress);
    await request({ type: "post-upload", id, name, remote, size: file.size, caption });
    DESK.local.uploads.push({ id, name, size: file.size, campaign: caption.campaign || null, at: Date.now() });
    DESK.stateAt = 0;
  };

  async function route(url, init = {}) {
    const method = String(init.method || "GET").toUpperCase();
    for (const [m, re, fn] of ROUTES) {
      if (m !== method) continue;
      const hit = url.pathname.match(re);
      if (hit) return fn(hit, url.searchParams, init);
    }
    if (method === "GET") {
      console.warn("[desk] no route for", url.pathname);
      throw new HttpError(404, "Not on the desk page");
    }
    console.warn("[desk] no route for", method, url.pathname);
    throw new HttpError(501, "That's only on Aaron's PC, not on the desk page.");
  }

  function isOurs(input) {
    const raw = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    let u;
    try { u = new URL(raw, location.href); } catch { return null; }
    if (u.origin !== location.origin) return null;
    // Absolute paths ("/api/...") land at the site root; the app lives one folder down.
    const p = u.pathname.replace(/^.*?(\/(?:api|sessions)\/)/, "$1");
    if (!/^\/(api|sessions)\//.test(p)) return null;
    return new URL(p + u.search, location.origin);
  }

  window.fetch = async (input, init) => {
    const url = isOurs(input);
    if (!url) return realFetch(input, init);
    try {
      return await route(url, init || {});
    } catch (e) {
      if (e instanceof AuthError) {
        DESK_HOST.onAuth?.();
        return json({ detail: "Dropbox needs you to sign in again (on the Streams page)" }, 401);
      }
      const status = e instanceof HttpError ? e.status : 502;
      return json({ detail: e.message || String(e) }, status);
    }
  };

  /* ---------- <video src> and <img src> pointing at the server ---------- */

  async function resolveMedia(url) {
    const p = url.pathname;
    if (p === "/api/media") return dbx.link((await clipOf(url.searchParams.get("path"))).video);
    if (p === "/api/watermark/image") return dbx.link(`${REMOTE}/watermark.png`);
    let m = p.match(/^\/api\/images\/([^/]+)$/);
    if (m) return dbx.link(`${REMOTE}/images/${decodeURIComponent(m[1])}`);
    m = p.match(/^\/sessions\/([^/]+)\/track(\d+)\.m4a$/);
    if (m) return dbx.link(`${(await clipOf(m[1])).remote_dir}/track${m[2]}.m4a`);
    return "";                                   // the horizontal intro and the like: not on the desk
  }

  for (const proto of [HTMLMediaElement.prototype, HTMLImageElement.prototype]) {
    const d = Object.getOwnPropertyDescriptor(proto, "src");
    Object.defineProperty(proto, "src", {
      configurable: true, enumerable: d.enumerable,
      get() { return d.get.call(this); },
      set(v) {
        const url = isOurs(v);
        if (!url) return d.set.call(this, v);
        const el = this;
        el.dataset.deskSrc = String(v);
        resolveMedia(url).then((real) => {
          if (el.dataset.deskSrc === String(v)) d.set.call(el, real);
        }).catch((e) => {
          console.warn("[desk] couldn't load", v, e);
          if (el.dataset.deskSrc === String(v)) d.set.call(el, "data:,");   // fires the element's error
        });
      },
    });
  }

  window.DESK_HOST = { dbx, auth, state, library, request, pcOn, store, REMOTE, newId, AuthError, onAuth: null, DESK };
})();
