/* Download: paste a YouTube link, get an MP4 or an MP3.

   The server runs yt-dlp (ytdl.py) and saves into downloads_dir. A download is
   a job: it keeps going if this page is closed, and shows up here again when
   it's reopened. The Downloaded list is just that folder, newest first. */

const DL = {
  timer: null,
  info: null,          // the previewed video {url, title, channel, duration, thumbnail, max_height}
  infoFor: "",         // the link that preview belongs to
  seq: 0,              // newest preview request, so a slow old one can't win
  dismissed: new Set(JSON.parse(localStorage.getItem("dl.dismissed") || "[]")),
  musicFolders: [],    // "" = the music library itself, then its subfolders
  // Where MP3s go: "music" (the library's top folder, the default) or
  // "downloads". Remembered. The library's subfolders (Chill, Memes, ...) are
  // on their way out in favour of tags, so they aren't offered; the server
  // still takes "music/<subfolder>". New key: the old one defaulted to Downloads.
  mp3Dest: localStorage.getItem("dl.mp3dest2") || "music",
  knownTags: [],       // every tag already in the music library, for suggestions
  editing: null,       // path of the Downloaded row whose tags are being edited
};

// "TikTok, memes" -> ["TikTok", "memes"] (a tag can have spaces: "Traditional
// Jazz"); the server tidies spelling. Tags are saved in the song's Genre.
const dlTagList = (s) => String(s || "").split(/[,;]+/).map((t) => t.trim().replace(/^#/, "")).filter(Boolean);
const dlTagPills = (tags) => (tags || []).map((t) => `<span class="dl-tag">#${dlEsc(t)}</span>`).join("");
function dlTagSuggest() {
  return DL.knownTags.length ? `<span class="dim dl-tag-known">Used: ${DL.knownTags.slice(0, 12).map((t) =>
    `<button type="button" class="dl-tag dl-tag-pick" data-tag="${dlEsc(t)}">#${dlEsc(t)}</button>`).join("")}</span>` : "";
}

const dlEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function dlMsg(id, text) {
  $(id).textContent = text || "";
  $(id).hidden = !text;
}

/* ---------- the preview ---------- */
async function dlLookUp() {
  const url = $("dlUrl").value.trim();
  if (!url) { DL.info = null; DL.infoFor = ""; $("dlPreview").hidden = true; dlMsg("dlError"); return; }
  if (url === DL.infoFor) return;
  const mine = ++DL.seq;
  DL.info = null;
  DL.infoFor = url;
  dlMsg("dlError");
  dlMsg("dlOk");
  $("dlPreview").hidden = false;
  $("dlPreview").innerHTML = `<div class="dl-looking dim">Looking it up&hellip;</div>`;
  try {
    const info = await post("/api/yt/info", { url });
    if (mine !== DL.seq) return;
    DL.info = info;
    dlRenderPreview();
  } catch (e) {
    if (mine !== DL.seq) return;
    DL.infoFor = "";
    $("dlPreview").hidden = true;
    dlMsg("dlError", e.message);
  }
}

function dlQualities(maxH) {
  // H.264 tops out at 1080p on YouTube, which is what Premiere opens.
  const opts = [];
  for (const h of [1080, 720, 480]) if (!maxH || maxH >= h) opts.push([String(h), `${h}p`]);
  // An old low-res video: "480" still picks the best it has.
  if (!opts.length) opts.push(["480", `${maxH}p`]);
  if (maxH > 1080) opts.unshift(["best", `${maxH >= 2160 ? "4K" : maxH + "p"} (VP9/AV1, Premiere can't open it)`]);
  return opts;
}

function dlRenderPreview() {
  const i = DL.info;
  const quals = dlQualities(i.max_height);
  const pick = quals.find(([v]) => v !== "best")?.[0] || quals[0][0];
  $("dlPreview").innerHTML = `
    ${i.thumbnail ? `<img class="dl-thumb" src="${dlEsc(i.thumbnail)}" alt="" referrerpolicy="no-referrer">` : ""}
    <div class="dl-meta">
      <div class="dl-title">${dlEsc(i.title)}</div>
      <div class="dim">${dlEsc(i.channel)}${i.duration ? ` &middot; ${fmtTime(i.duration)}` : ""}${i.is_live ? " &middot; live now" : ""}</div>
      <div class="dl-actions">
        <label class="dim dl-q">Quality
          <select id="dlQuality">${quals.map(([v, t]) =>
            `<option value="${v}"${v === pick ? " selected" : ""}>${dlEsc(t)}</option>`).join("")}</select>
        </label>
        <button class="btn primary" id="dlMp4">Download MP4</button>
      </div>
      <div class="dl-actions">
        <label class="dim dl-q">Save to
          <select id="dlDest">${dlDestOptions()}</select>
        </label>
        <button class="btn primary" id="dlMp3">Download MP3</button>
      </div>
      <div class="dl-actions dl-tags-row" id="dlTagsRow">
        <label class="dim dl-q">Tags
          <input type="text" id="dlTags" placeholder="TikTok, Memes" autocomplete="off" spellcheck="false">
        </label>
        ${dlTagSuggest()}
      </div>
    </div>`;
  const syncTagsRow = () => { $("dlTagsRow").hidden = !$("dlDest").value.startsWith("music"); };
  syncTagsRow();
  $("dlDest").addEventListener("change", syncTagsRow);
  $("dlTags").addEventListener("keydown", (e) => { if (e.key === "Enter") dlStart("mp3"); });
  $("dlMp4").addEventListener("click", () => dlStart("mp4"));
  $("dlMp3").addEventListener("click", () => dlStart("mp3"));
  $("dlDest").addEventListener("change", (e) => {
    DL.mp3Dest = e.target.value;
    localStorage.setItem("dl.mp3dest2", DL.mp3Dest);
  });
}

// MP3 destinations: the music library's top folder (tags sort it), or Downloads.
function dlDestOptions() {
  const opts = [["music", "Music library"], ["downloads", "Downloads folder"]];
  const pick = opts.some(([v]) => v === DL.mp3Dest) ? DL.mp3Dest : "music";
  return opts.map(([v, t]) => `<option value="${dlEsc(v)}"${v === pick ? " selected" : ""}>${dlEsc(t)}</option>`).join("");
}

async function dlStart(kind) {
  const i = DL.info;
  if (!i) return;
  dlMsg("dlError");
  try {
    await post("/api/yt/download", {
      url: i.url, kind, quality: $("dlQuality")?.value || "1080", title: i.title,
      dest: kind === "mp3" ? ($("dlDest")?.value || "downloads") : "downloads",
      tags: kind === "mp3" ? dlTagList($("dlTags")?.value) : [],
    });
    // Ready for the next link.
    $("dlUrl").value = "";
    DL.info = null; DL.infoFor = "";
    $("dlPreview").hidden = true;
    $("dlUrl").focus();
    loadDownloads();
  } catch (e) {
    dlMsg("dlError", e.message);
  }
}

/* ---------- running downloads + the folder ---------- */
async function loadDownloads() {
  clearTimeout(DL.timer);
  let d;
  try {
    d = await api("/api/yt/downloads");
  } catch (e) {
    dlMsg("dlError", e.message);
    return;
  }
  if ($("screen-download").hidden) return;
  $("dlFolder").textContent = d.folder;
  DL.musicFolders = d.music_folders || [];
  DL.knownTags = d.known_tags || [];
  if ($("dlDest")) { const v = $("dlDest").value; $("dlDest").innerHTML = dlDestOptions(); $("dlDest").value = v; }

  const shown = d.jobs.filter((j) => j.status === "running" ||
    (j.status === "error" && !DL.dismissed.has(j.id)));
  $("dlJobs").innerHTML = shown.map((j) => `
    <div class="dl-job${j.status === "error" ? " failed" : ""}">
      <span class="dl-kind ${j.yt_kind}">${j.yt_kind.toUpperCase()}</span>
      <div class="dl-job-main">
        <div class="dl-job-title">${dlEsc(j.title || j.url)}${j.where ? ` <span class="dl-where">&rarr; ${dlEsc(j.where)}</span>` : ""}</div>
        ${j.status === "error"
          ? `<div class="dl-job-err">${dlEsc(j.error)}</div>`
          : `<div class="dl-bar"><div style="width:${(j.progress * 100).toFixed(1)}%"></div></div>
             <div class="dim dl-job-msg">${dlEsc(j.message || "Starting")} &middot; ${Math.round(j.progress * 100)}%</div>`}
      </div>
      ${j.status === "error" ? `<button class="btn ghost small" data-dismiss="${j.id}">Dismiss</button>` : ""}
    </div>`).join("");

  $("dlList").innerHTML = d.files.length ? d.files.map((f) => `
    <div class="dl-file">
      <span class="dl-kind ${f.kind}">${dlEsc(f.kind.toUpperCase())}</span>
      ${DL.editing === f.path
        ? `<span class="dl-name dl-retag"><span class="dl-retag-title">${dlEsc(f.title)}</span>
             <input type="text" class="dl-retag-input" data-rel="${dlEsc(f.rel)}" value="${dlEsc((f.tags || []).join(", "))}"
               placeholder="TikTok, Memes" spellcheck="false">
             <button class="btn primary small" data-retag-save>Save</button>
             <button class="btn ghost small" data-retag-cancel>Cancel</button></span>`
        : `<span class="dl-name" title="${dlEsc(f.path)}">${dlEsc(f.where ? f.title : f.name)}${f.where ? ` ${dlTagPills(f.tags)} <span class="dl-where">${dlEsc(f.where)}</span>` : ""}</span>`}
      <span class="dim dl-size">${fmtSize(f.size)}</span>
      <span class="dim dl-when">${new Date(f.mtime * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
      ${f.where && DL.editing !== f.path ? `<button class="btn ghost small" data-retag="${dlEsc(f.path)}" title="Tags are saved in the song's Genre (Explorer: Properties > Details)">Tags</button>` : ""}
      <button class="btn ghost small" data-reveal="${dlEsc(f.path)}">Show in folder</button>
    </div>`).join("")
    : `<div class="dim dl-empty">Nothing downloaded yet.</div>`;

  const running = d.jobs.filter((j) => j.status === "running").length;
  setNavMeta("navDlMeta", running ? `${running} working` : "", "busy");
  if (DL.editing) $("dlList").querySelector(".dl-retag-input")?.focus();
  // Don't redraw under someone typing tags.
  if (running && !DL.editing) DL.timer = setTimeout(loadDownloads, 700);
}

/* ---------- wiring ---------- */
$("dlUrl").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { DL.infoFor = ""; dlLookUp(); }
});
// A paste looks it up straight away; typing waits until you stop.
let dlTypeTimer = null;
$("dlUrl").addEventListener("input", () => {
  clearTimeout(dlTypeTimer);
  dlTypeTimer = setTimeout(dlLookUp, 600);
});
$("dlUrl").addEventListener("paste", () => {
  clearTimeout(dlTypeTimer);
  setTimeout(dlLookUp, 0);
});
$("dlPaste").addEventListener("click", async () => {
  try {
    $("dlUrl").value = (await navigator.clipboard.readText()).trim();
    DL.infoFor = "";
    dlLookUp();
  } catch {
    $("dlUrl").focus();
    dlMsg("dlError", "The browser wouldn't share the clipboard. Click the box and press Ctrl+V.");
  }
});
$("dlOpenFolder").addEventListener("click", () => post("/api/yt/open-folder", {}).catch((e) => dlMsg("dlError", e.message)));
$("dlUpdate").addEventListener("click", async () => {
  const b = $("dlUpdate");
  b.disabled = true;
  b.textContent = "Updating…";
  dlMsg("dlError");
  dlMsg("dlOk");
  try {
    dlMsg("dlOk", (await post("/api/yt/update", {})).message);
  } catch (e) {
    dlMsg("dlError", e.message);
  } finally {
    b.disabled = false;
    b.textContent = "Update yt-dlp";
  }
});
$("screen-download").addEventListener("click", (e) => {
  const rev = e.target.closest("[data-reveal]");
  if (rev) post("/api/yt/reveal", { path: rev.dataset.reveal }).catch((err) => dlMsg("dlError", err.message));
  const pick = e.target.closest("[data-tag]");
  if (pick) {
    const box = $("dlTags");
    const have = dlTagList(box.value);
    if (!have.some((t) => t.toLowerCase() === pick.dataset.tag.toLowerCase())) box.value = [...have, pick.dataset.tag].join(", ");
    box.focus();
  }
  const rt = e.target.closest("[data-retag]");
  if (rt) { DL.editing = rt.dataset.retag; loadDownloads(); }
  if (e.target.closest("[data-retag-cancel]")) { DL.editing = null; loadDownloads(); }
  if (e.target.closest("[data-retag-save]")) dlRetagSave();
  const dis = e.target.closest("[data-dismiss]");
  if (dis) {
    DL.dismissed.add(dis.dataset.dismiss);
    localStorage.setItem("dl.dismissed", JSON.stringify([...DL.dismissed].slice(-50)));
    loadDownloads();
  }
});
// Opening the page puts the cursor in the link box, ready for Ctrl+V.
document.querySelector('.drawer-item[data-go="download"]').addEventListener("click", () =>
  setTimeout(() => $("dlUrl").focus(), 0));

async function dlRetagSave() {
  const box = $("dlList").querySelector(".dl-retag-input");
  if (!box) return;
  dlMsg("dlError");
  try {
    await post("/api/music/tags", { rel: box.dataset.rel, tags: dlTagList(box.value) });
    DL.editing = null;
    loadDownloads();
  } catch (e) {
    dlMsg("dlError", e.message);
  }
}
$("dlList").addEventListener("keydown", (e) => {
  if (!e.target.classList.contains("dl-retag-input")) return;
  if (e.key === "Enter") dlRetagSave();
  if (e.key === "Escape") { DL.editing = null; loadDownloads(); }
});
