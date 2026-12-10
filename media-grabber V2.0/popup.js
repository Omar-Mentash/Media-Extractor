// ---------- Runs inside the page (all frames). Must be self-contained. ----------
function collectMedia() {
  const EXT = {
    image: ["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "svg", "ico", "tif", "tiff", "apng", "jfif"],
    video: ["mp4", "webm", "mov", "mkv", "m4v", "avi", "ogv", "flv", "3gp", "wmv", "mpg", "mpeg"],
    audio: ["mp3", "wav", "flac", "ogg", "oga", "opus", "m4a", "aac", "wma"],
    subtitle: ["vtt", "srt", "ass", "ssa"],
  };
  const found = new Map();
  const add = (raw, type) => {
    if (!raw || typeof raw !== "string") return;
    let url;
    try { url = raw.startsWith("data:") ? raw : new URL(raw, document.baseURI).href; } catch { return; }
    if (!/^(https?:|data:)/.test(url) || url.length > 12e6) return;
    if (url.startsWith("data:") && url.length < 120) return; // tiny placeholders
    if (!found.has(url)) found.set(url, { url, type });
  };
  const addByExt = (raw) => {
    try {
      const m = new URL(raw, document.baseURI).pathname.match(/\.([A-Za-z0-9]{1,5})$/);
      const ext = m && m[1].toLowerCase();
      for (const t in EXT) if (EXT[t].includes(ext)) return add(raw, t);
    } catch {}
  };
  const bestFromSrcset = (srcset) => {
    if (!srcset) return null;
    let best = null, bestScore = -1;
    srcset.split(",").forEach((part) => {
      const [u, d] = part.trim().split(/\s+/);
      const score = d ? parseFloat(d) : 1;
      if (u && score > bestScore) { best = u; bestScore = score; }
    });
    return best;
  };

  // Every element, including those inside open shadow roots.
  const all = [];
  const walk = (root) => root.querySelectorAll("*").forEach((el) => {
    all.push(el);
    if (el.shadowRoot) walk(el.shadowRoot);
  });
  walk(document);

  const cssProps = ["backgroundImage", "listStyleImage", "borderImageSource", "maskImage", "webkitMaskImage"];
  all.forEach((el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === "img") {
      add(bestFromSrcset(el.srcset) || el.currentSrc || el.src, "image");
      add(el.currentSrc || el.src, "image");
      ["data-src", "data-lazy-src", "data-original", "data-full", "data-url"].forEach((a) => el.hasAttribute(a) && addByExt(el.getAttribute(a)));
      ["data-srcset", "data-lazy-srcset"].forEach((a) => add(bestFromSrcset(el.getAttribute(a)), "image"));
    } else if (tag === "source") {
      const p = el.parentElement && el.parentElement.tagName.toLowerCase();
      if (p === "picture") add(bestFromSrcset(el.srcset), "image");
      else if (p === "video") add(el.src, "video");
      else if (p === "audio") add(el.src, "audio");
    } else if (tag === "video") {
      add(el.currentSrc || el.src, "video");
      add(el.poster, "image");
    } else if (tag === "audio") {
      add(el.currentSrc || el.src, "audio");
    } else if (tag === "track") {
      add(el.src, "subtitle");
    } else if (tag === "a") {
      if (el.href) addByExt(el.href);
    } else if (tag === "link") {
      const rel = (el.getAttribute("rel") || "").toLowerCase();
      if (/icon|image_src/.test(rel)) add(el.href, "image");
    } else if (tag === "meta") {
      const k = (el.getAttribute("property") || el.getAttribute("name") || el.getAttribute("itemprop") || "").toLowerCase();
      const c = el.content;
      if (/^(og:image(:url|:secure_url)?|twitter:image(:src)?|image)$/.test(k)) add(c, "image");
      else if (/^og:video(:url|:secure_url)?$/.test(k)) add(c, "video");
      else if (k === "og:audio") add(c, "audio");
    } else if (tag === "embed" || tag === "object") {
      addByExt(el.src || el.data || "");
    } else if (tag === "svg" && !(el.parentNode && el.parentNode.nodeName.toLowerCase() === "svg")) {
      try {
        const r = el.getBoundingClientRect();
        if ((r.width >= 64 || r.height >= 64) && !el.querySelector("use")) {
          let xml = new XMLSerializer().serializeToString(el);
          if (xml.length < 2e6) add("data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml), "image");
        }
      } catch {}
    } else if (tag === "canvas") {
      try {
        if (el.width >= 64 && el.height >= 64) add(el.toDataURL("image/png"), "image");
      } catch {} // cross-origin canvases can't be read
    }
    try {
      const cs = getComputedStyle(el);
      cssProps.forEach((p) => {
        const v = cs[p];
        if (!v || v === "none") return;
        for (const m of v.matchAll(/url\(\s*["']?(.*?)["']?\s*\)/g)) add(m[1], "image");
        for (const set of v.matchAll(/image-set\(([^)]*)\)/g))
          for (const s of set[1].matchAll(/"([^"]+)"|'([^']+)'/g)) add(s[1] || s[2], "image");
      });
    } catch {}
  });
  return [...found.values()];
}

// ---------- Popup ----------
const $ = (s) => document.querySelector(s);
const els = {
  grid: $("#grid"), empty: $("#empty"), chips: $("#chips"), search: $("#search"), sort: $("#sort"),
  min: $("#minsize"), dl: $("#dl"), selinfo: $("#selinfo"), tasks: $("#tasks"), toast: $("#toast"),
  settings: $("#settings"), folder: $("#folder"), convert: $("#convert"), host: $("#host"),
  preview: $("#preview"), previewBody: $("#previewbody"),
};
const LABELS = { all: "All", image: "Images", video: "Videos", audio: "Audio", stream: "Streams", subtitle: "Subtitles" };
const ICONS = { video: "🎞️", audio: "🎵", stream: "📡", subtitle: "💬", image: "🖼️" };

const cfg = { folder: "MediaGrabber", convert: "none", density: "m", sort: "order", filter: "all", min: "0" };
const saveCfg = (patch) => { Object.assign(cfg, patch); chrome.storage.local.set(patch); };

let tab, key, domItems = [], sniffed = [], items = [], visible = [], scanFailed = false, lastIdx = null;
const selected = new Set();
const dims = new Map();   // url -> {w, h, dur}
const cards = new Map();  // url -> card state (DOM is reused between refreshes)
const tasks = new Map();  // job id -> progress

// --- helpers ---
const cleanFolder = (s) =>
  (s || "").replace(/\\/g, "/").split("/").map((p) => p.replace(/[:*?"<>|]/g, "").trim()).filter((p) => p && p !== "." && p !== "..").join("/") || "MediaGrabber";
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };
const fmtSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
const fmtDur = (s) => { s = Math.round(s); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };

function fileName(it, i) {
  if (it.url.startsWith("data:")) {
    const mime = (it.url.match(/^data:([^;,]+)/) || [])[1] || "";
    const ext = { "image/svg+xml": "svg", "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[mime] || "bin";
    return `${it.type}-${i + 1}.${ext}`;
  }
  try {
    const u = new URL(it.url);
    const name = decodeURIComponent(u.pathname.split("/").pop() || "").replace(/[\\/:*?"<>|]/g, "_");
    if (name && /\.[a-z0-9]{2,5}$/i.test(name)) return name;
    if (name) return name + "." + ({ video: "mp4", image: "jpg", audio: "mp3", subtitle: "vtt" }[it.type] || "bin");
  } catch {}
  return `${it.type}-${i + 1}.${{ image: "jpg", video: "mp4", audio: "mp3", subtitle: "vtt" }[it.type] || "bin"}`;
}
function formatOf(it) {
  if (it.group) return (it.group.ext || (it.group.ts ? ".ts" : "")).replace(".", "").toUpperCase();
  if (it.type === "stream") return it.hls ? "HLS" : it.mpd ? "DASH" : "STREAM";
  if (it.url.startsWith("data:")) return ((it.url.match(/^data:[^/]+\/([^;,+]+)/) || [])[1] || "").toUpperCase();
  return extOf(it.url).toUpperCase();
}
function toast(text, ms = 3200) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (els.toast.hidden = true), ms);
}

// --- scanning ---
async function scanDom() {
  scanFailed = false;
  els.host.textContent = "Scanning…";
  try {
    const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: collectMedia });
    const m = new Map();
    results.forEach((r) => (r.result || []).forEach((it) => m.set(it.url, it)));
    domItems = [...m.values()];
  } catch {
    domItems = [];
    scanFailed = true;
  }
  els.host.textContent = hostOf(tab.url) || "This page";
}
async function loadSniffed() {
  sniffed = (await chrome.storage.session.get(key))[key] || [];
}

// Many sites load a video as dozens of numbered pieces (seg-1.ts, seg-2.ts ...).
// Collapse those into one entry so they can be downloaded as a single video.
function buildGroups(list) {
  const buckets = new Map();
  list.filter((it) => it.sniffed && !it.split && (it.type === "video" || it.type === "audio")).forEach((it) => {
    const s = seriesKey(it.url, it.type);
    if (!s) return;
    let b = buckets.get(s.key);
    if (!b) buckets.set(s.key, (b = { ...s, type: it.type, parts: new Map(), seq: it.seq || 0 }));
    b.parts.set(s.idx, it);
    b.seq = Math.min(b.seq, it.seq || b.seq);
  });
  const taken = new Set(), groups = [];
  buckets.forEach((b) => {
    if (b.parts.size < 3) return;
    const idx = [...b.parts.keys()].sort((x, y) => x - y);
    const parts = idx.map((i) => [i, b.parts.get(i).url]);
    parts.forEach(([, url]) => taken.add(url));
    const origin = new URL(parts[0][1]).origin;
    // For fragmented MP4 pieces, the "init" file holds the headers; find it.
    const init = list
      .filter((it) => it.sniffed && !it.split && it.type === b.type && !taken.has(it.url) &&
        it.url.startsWith(origin) && /init|header|hdr/i.test(new URL(it.url).pathname))
      .sort((x, y) => Math.abs(x.seq - b.seq) - Math.abs(y.seq - b.seq))[0];
    if (init) taken.add(init.url);
    groups.push({
      url: "group:" + b.key, type: b.type, sniffed: true, seq: b.seq,
      size: [...b.parts.values()].reduce((n, it) => n + (it.size || 0), 0),
      group: { count: idx.length, gaps: idx[idx.length - 1] - idx[0] + 1 - idx.length, parts, ext: b.ext,
        tpl: { pre: b.pre, suf: b.suf, width: b.width, pad: b.pad }, init: init && init.url, ts: /\.ts$/i.test(b.ext) },
    });
  });
  return [...list.filter((it) => !taken.has(it.url)), ...groups];
}

function refresh() {
  const merged = new Map(domItems.map((i) => [i.url, i]));
  sniffed.forEach((s) => merged.set(s.url, s));
  items = buildGroups([...merged.values()]);
  const urls = new Set(items.map((i) => i.url));
  [...selected].forEach((u) => !urls.has(u) && selected.delete(u));
  [...cards.keys()].forEach((u) => { if (!urls.has(u)) cards.delete(u); });
  render();
}

// --- cards ---
const io = new IntersectionObserver((entries) => entries.forEach((e) => {
  if (!e.isIntersecting) return;
  io.unobserve(e.target);
  const c = e.target._card;
  if (c && c.media && c.media.dataset.src) { c.media.src = c.media.dataset.src; delete c.media.dataset.src; }
}), { root: els.grid, rootMargin: "300px" });

let rerenderTimer;
const rerenderSoon = () => { clearTimeout(rerenderTimer); rerenderTimer = setTimeout(render, 200); };

function makeCard(it) {
  const el = document.createElement("div");
  el.className = "card";
  el.tabIndex = 0;
  el.innerHTML = `<div class="thumb"></div><span class="badge"></span><span class="check"></span>
    <span class="dim" hidden></span><span class="fmt" hidden></span><div class="name"></div>
    <div class="actions"><button class="open" title="Open in new tab">↗</button><button class="cp" title="Copy URL">⧉</button><button class="sv" title="Download this one">⬇</button></div>`;
  const c = { el, it, thumb: el.querySelector(".thumb"), media: null };
  el._card = c;
  const thumb = c.thumb, url = it.url;

  if (it.group || it.type === "stream" || it.type === "audio" || it.type === "subtitle") {
    thumb.innerHTML = `<div class="ph"><b>${it.group ? ICONS.video : ICONS[it.type]}</b></div>`;
  } else if (it.type === "image") {
    const img = document.createElement("img");
    img.dataset.src = url; img.alt = ""; img.draggable = false;
    img.onload = () => { dims.set(url, { w: img.naturalWidth, h: img.naturalHeight }); updateCard(c); if (+cfg.min || cfg.sort === "size") rerenderSoon(); };
    img.onerror = () => { thumb.innerHTML = `<div class="ph"><b>⚠️</b>no preview</div>`; };
    thumb.append(img); c.media = img;
  } else {
    const v = document.createElement("video");
    v.dataset.src = url; v.muted = true; v.preload = "metadata"; v.playsInline = true;
    v.onloadedmetadata = () => { dims.set(url, { w: v.videoWidth, h: v.videoHeight, dur: v.duration }); updateCard(c); };
    v.onerror = () => { thumb.innerHTML = `<div class="ph"><b>${ICONS.video}</b>no preview</div>`; };
    thumb.append(v); c.media = v;
  }
  io.observe(el);

  el.querySelector(".open").onclick = (e) => { e.stopPropagation(); chrome.tabs.create({ url, active: false }); };
  el.querySelector(".cp").onclick = (e) => { e.stopPropagation(); navigator.clipboard.writeText(url).then(() => toast("URL copied")); };
  el.querySelector(".sv").onclick = (e) => { e.stopPropagation(); startDownload([c.it]); };
  el.onclick = (e) => pick(c, e.shiftKey);
  el.ondblclick = () => openPreview(c.it);
  el.onkeydown = (e) => {
    if (e.key === " " || e.key === "Enter") { e.preventDefault(); pick(c, e.shiftKey); }
    else if (e.key === "p") openPreview(c.it);
  };
  return c;
}

function updateCard(c) {
  const it = c.it, d = dims.get(it.url) || {};
  c.el.classList.toggle("sel", selected.has(it.url));
  c.el.querySelector(".badge").textContent = it.group ? `${it.type} · ${it.group.count} parts` : it.type;
  const fmt = formatOf(it), fe = c.el.querySelector(".fmt");
  fe.hidden = !fmt; fe.textContent = fmt;
  const de = c.el.querySelector(".dim");
  const dimText = d.dur ? fmtDur(d.dur) + (d.w ? ` · ${d.w}×${d.h}` : "") : d.w ? `${d.w}×${d.h}` : "";
  de.hidden = !dimText; de.textContent = dimText;
  const nm = c.el.querySelector(".name");
  const size = it.size ? fmtSize(it.size) : "";
  if (it.group) {
    nm.innerHTML = `Segmented ${it.type} ${size ? `<small>· ${size}</small>` : ""}${it.group.gaps ? ` <span class="warn">· ${it.group.gaps} missing</span>` : ""}`;
  } else {
    nm.textContent = fileName(it, 0);
    if (size) { const s = document.createElement("small"); s.textContent = " · " + size; nm.append(s); }
  }
  nm.title = it.group ? it.group.parts[0][1] : it.url.startsWith("data:") ? "Embedded image" : it.url;
  const a = c.el.querySelector(".actions");
  a.querySelector(".open").hidden = !!it.group || it.type === "stream";
  a.querySelector(".cp").hidden = !!it.group;
}

function getCard(it) {
  let c = cards.get(it.url);
  if (!c) { c = makeCard(it); cards.set(it.url, c); }
  c.it = it;
  updateCard(c);
  return c;
}

function pick(c, shift) {
  const url = c.it.url;
  const idx = visible.indexOf(c.it);
  if (shift && lastIdx !== null && visible[lastIdx]) {
    const [a, b] = [Math.min(idx, lastIdx), Math.max(idx, lastIdx)];
    visible.slice(a, b + 1).forEach((it) => selected.add(it.url));
    visible.slice(a, b + 1).forEach((it) => cards.get(it.url) && updateCard(cards.get(it.url)));
  } else {
    selected.has(url) ? selected.delete(url) : selected.add(url);
    updateCard(c);
  }
  lastIdx = idx;
  updateFooter();
}

// --- filtering / rendering ---
function visibleItems() {
  const q = els.search.value.trim().toLowerCase(), min = +cfg.min;
  let list = items.filter((it) => {
    if (cfg.filter !== "all" && it.type !== cfg.filter) return false;
    if (q && !(fileName(it, 0).toLowerCase().includes(q) || formatOf(it).toLowerCase().includes(q) || it.url.toLowerCase().includes(q))) return false;
    if (min && it.type === "image") {
      const d = dims.get(it.url);
      if (d && Math.max(d.w, d.h) < min) return false;
    }
    return true;
  });
  const score = (it) => it.size || (dims.get(it.url) ? dims.get(it.url).w * dims.get(it.url).h * 3 : 0);
  if (cfg.sort === "size") list = [...list].sort((a, b) => score(b) - score(a));
  else if (cfg.sort === "type") list = [...list].sort((a, b) => a.type.localeCompare(b.type) || fileName(a, 0).localeCompare(fileName(b, 0)));
  else if (cfg.sort === "name") list = [...list].sort((a, b) => fileName(a, 0).localeCompare(fileName(b, 0)));
  return list;
}

function buildChips() {
  const counts = { all: items.length };
  items.forEach((i) => (counts[i.type] = (counts[i.type] || 0) + 1));
  els.chips.replaceChildren(...Object.keys(LABELS).filter((k) => k === "all" || counts[k]).map((k) => {
    const b = document.createElement("button");
    b.className = "chip" + (cfg.filter === k ? " on" : "");
    b.innerHTML = `${LABELS[k]}<span class="n">${counts[k] || 0}</span>`;
    b.onclick = () => { saveCfg({ filter: k }); render(); };
    return b;
  }));
  if (cfg.filter !== "all" && !counts[cfg.filter]) { cfg.filter = "all"; }
}

function render() {
  buildChips();
  visible = visibleItems();
  els.grid.replaceChildren(...visible.map((it) => getCard(it).el));
  const none = visible.length === 0;
  els.empty.hidden = !none;
  if (none) {
    const filtered = items.length > 0;
    els.empty.innerHTML = scanFailed
      ? `<b>This page can't be scanned</b>Browser pages and the Chrome Web Store are off-limits to extensions.`
      : filtered
        ? `<b>Nothing matches your filters</b><button id="clearf">Clear filters</button>`
        : `<b>No media found yet</b>If a video is still loading, play it for a few seconds. New videos show up here automatically.`;
    const cf = $("#clearf");
    if (cf) cf.onclick = () => { els.search.value = ""; saveCfg({ filter: "all", min: "0" }); els.min.value = "0"; render(); };
  }
  updateFooter();
}

function updateFooter() {
  const sel = items.filter((i) => selected.has(i.url));
  const known = sel.reduce((n, i) => n + (i.size || 0), 0);
  const unknown = sel.some((i) => !i.size);
  els.selinfo.textContent = sel.length
    ? `${sel.length} selected${known ? " · " + fmtSize(known) + (unknown ? "+" : "") : ""}`
    : `${visible.length} shown`;
  els.dl.disabled = !sel.length;
  els.dl.textContent = sel.length ? `Download (${sel.length})` : "Download";
}

// --- preview ---
function openPreview(it) {
  if (it.group || it.type === "stream" || it.type === "subtitle") return;
  const m = document.createElement(it.type === "image" ? "img" : it.type === "video" ? "video" : "audio");
  m.src = it.url;
  if (it.type !== "image") { m.controls = true; m.autoplay = true; }
  els.previewBody.replaceChildren(m);
  els.preview.hidden = false;
}
function closePreview() {
  els.preview.hidden = true;
  els.previewBody.replaceChildren();
}

// --- tasks (progress of background merge tabs) ---
function renderTasks() {
  const now = Date.now();
  [...tasks].forEach(([id, t]) => { if (t.state === "done" && now - t.ts > 6000 || now - t.ts > 10 * 60000) tasks.delete(id); });
  els.tasks.hidden = tasks.size === 0;
  els.tasks.replaceChildren(...[...tasks.values()].map((t) => {
    const row = document.createElement("div");
    row.className = "task " + t.state;
    row.innerHTML = `<span class="spin"></span><span class="lbl"></span><span class="txt"></span>`;
    row.querySelector(".lbl").textContent = t.label || "Task";
    row.querySelector(".txt").textContent = t.text;
    row.querySelector(".txt").title = t.text;
    return row;
  }));
}
function onStorage(changes, area) {
  if (area !== "session") return;
  if (changes[key]) { sniffed = changes[key].newValue || []; refresh(); }
  let touched = false;
  Object.keys(changes).forEach((k) => {
    if (!k.startsWith("prog")) return;
    touched = true;
    if (changes[k].newValue) tasks.set(k, changes[k].newValue);
    if (changes[k].newValue && changes[k].newValue.state === "done") setTimeout(renderTasks, 6200);
  });
  if (touched) renderTasks();
}

// --- downloading ---
async function startDownload(chosen) {
  if (!chosen.length) return;
  const used = new Set();
  let merged = 0, singles = 0, skipped = 0;
  const folder = cleanFolder(cfg.folder);
  const dl = (url, name) => chrome.downloads.download({ url, filename: `${folder}/${name}`, conflictAction: "uniquify" });
  const launch = async (job, label) => {
    const id = Date.now().toString(36) + merged++;
    await chrome.storage.session.set({ ["job" + id]: { ...job, folder, name: "video-" + id, label: label || "Video" } });
    chrome.tabs.create({ url: chrome.runtime.getURL("merge.html") + "#" + id, active: false });
  };
  const nearest = (list, ref) =>
    list.filter((x) => !used.has(x.url)).sort((x, y) => Math.abs(x.seq - ref.seq) - Math.abs(y.seq - ref.seq))[0];
  const asTrack = (g) => ({ parts: g.group.parts, tpl: g.group.tpl, init: g.group.init });

  // 1) HLS (.m3u8) and DASH (.mpd) manifests: fetch every piece and join them.
  for (const it of chosen.filter((x) => x.type === "stream")) {
    used.add(it.url);
    if (it.hls) await launch({ kind: "hls", url: it.url }, hostOf(it.url));
    else if (it.mpd) await launch({ kind: "mpd", url: it.url }, hostOf(it.url));
    else skipped++;
  }
  // 2) Segmented videos found on the network.
  const audioGroups = items.filter((x) => x.group && x.type === "audio");
  for (const g of chosen.filter((x) => x.group && x.type === "video")) {
    used.add(g.url);
    let audio = null;
    if (!g.group.ts) { audio = nearest(audioGroups, g); if (audio) used.add(audio.url); }
    await launch({ kind: "segments", video: asTrack(g), audio: audio && asTrack(audio) }, hostOf(g.group.parts[0][1]));
  }
  for (const g of chosen.filter((x) => x.group && x.type === "audio" && !used.has(x.url))) {
    used.add(g.url);
    await launch({ kind: "segments", video: asTrack(g), audioOnly: true }, hostOf(g.group.parts[0][1]));
  }
  // 3) Facebook-style separate video + audio files.
  const audios = items.filter((it) => it.sniffed && it.split && it.type === "audio");
  for (const v of chosen.filter((x) => x.sniffed && x.split && x.type === "video")) {
    const a = nearest(audios, v);
    if (!a) continue;
    used.add(v.url); used.add(a.url);
    await launch({ kind: "pair", video: v.url, audio: a.url }, hostOf(v.url));
  }
  // 4) Images converted to PNG/JPG (animated GIFs and SVGs stay as they are).
  if (cfg.convert !== "none") {
    const files = [];
    chosen.forEach((it, i) => {
      if (used.has(it.url) || it.type !== "image") return;
      const name = fileName(it, i);
      if (/\.(gif|svg)$/i.test(name)) return;
      used.add(it.url);
      files.push({ url: it.url, name });
    });
    if (files.length) await launch({ kind: "convert", files, fmt: cfg.convert }, `${files.length} image(s)`);
  }
  // 5) Everything else is a plain file.
  chosen.forEach((it, i) => {
    if (used.has(it.url)) return;
    dl(it.url, fileName(it, i));
    singles++;
  });

  toast([merged && `Working on ${merged} item(s) in the background…`, singles && `${singles} download(s) started`,
    skipped && `${skipped} stream(s) unsupported (use Copy URLs)`].filter(Boolean).join(" · "));
}

// --- wiring ---
function bindUI() {
  els.search.oninput = render;
  els.sort.onchange = () => { saveCfg({ sort: els.sort.value }); render(); };
  els.min.onchange = () => { saveCfg({ min: els.min.value }); render(); };
  document.querySelectorAll("#density button").forEach((b) => (b.onclick = () => { saveCfg({ density: b.dataset.d }); applyDensity(); }));
  $("#gear").onclick = () => (els.settings.hidden = !els.settings.hidden);
  $("#rescan").onclick = async () => { await scanDom(); await loadSniffed(); refresh(); toast("Rescanned"); };
  els.folder.onchange = () => { els.folder.value = cleanFolder(els.folder.value); saveCfg({ folder: els.folder.value }); };
  els.convert.onchange = () => saveCfg({ convert: els.convert.value });
  $("#openfolder").onclick = () => chrome.downloads.showDefaultFolder();
  $("#all").onclick = () => { visible.forEach((it) => selected.add(it.url)); visible.forEach((it) => cards.get(it.url) && updateCard(cards.get(it.url))); updateFooter(); };
  $("#none").onclick = () => { selected.clear(); cards.forEach(updateCard); updateFooter(); };
  $("#copy").onclick = async () => {
    const urls = items.filter((it) => selected.has(it.url)).flatMap((it) => (it.group ? [it.group.parts[0][1]] : [it.url]))
      .filter((u) => !u.startsWith("data:"));
    if (!urls.length) return toast("Select something with a web address first");
    await navigator.clipboard.writeText(urls.join("\n"));
    toast(`Copied ${urls.length} URL(s)`);
  };
  els.dl.onclick = () => startDownload(items.filter((it) => selected.has(it.url)));
  $("#closepreview").onclick = closePreview;
  els.preview.onclick = (e) => { if (e.target === els.preview) closePreview(); };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { if (!els.preview.hidden) closePreview(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && document.activeElement !== els.search && document.activeElement !== els.folder) {
      e.preventDefault(); $("#all").click();
    }
  });
}
function applyDensity() {
  els.grid.className = "grid d-" + cfg.density;
  document.querySelectorAll("#density button").forEach((b) => b.classList.toggle("on", b.dataset.d === cfg.density));
}

(async function init() {
  Object.assign(cfg, await chrome.storage.local.get(Object.keys(cfg)));
  els.folder.value = cfg.folder; els.convert.value = cfg.convert; els.sort.value = cfg.sort; els.min.value = cfg.min;
  applyDensity();
  bindUI();
  // ?tabId=N lets this page be opened in a normal tab for testing.
  const forced = new URLSearchParams(location.search).get("tabId");
  tab = forced ? await chrome.tabs.get(+forced) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  key = "tab" + tab.id;
  chrome.storage.onChanged.addListener(onStorage);
  const all = await chrome.storage.session.get(null);
  Object.keys(all).filter((k) => k.startsWith("prog")).forEach((k) => tasks.set(k, all[k]));
  renderTasks();
  render();
  await scanDom();
  await loadSniffed();
  refresh();
})();
