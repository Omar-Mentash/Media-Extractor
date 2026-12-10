// Runs inside the page (all frames). Must be self-contained.
function collectMedia() {
  const found = new Map();
  const add = (raw, type) => {
    if (!raw) return;
    let url;
    try { url = new URL(raw, document.baseURI).href; } catch { return; }
    if (!/^(https?:|data:)/.test(url)) return; // blob: and others are skipped
    if (!found.has(url)) found.set(url, { url, type });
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

  document.querySelectorAll("img").forEach((i) => {
    add(bestFromSrcset(i.srcset) || i.currentSrc || i.src, "image");
    add(i.currentSrc || i.src, "image");
  });
  document.querySelectorAll("picture source").forEach((s) => add(bestFromSrcset(s.srcset), "image"));
  document.querySelectorAll("video").forEach((v) => {
    add(v.currentSrc || v.src, "video");
    add(v.poster, "image");
    v.querySelectorAll("source").forEach((s) => add(s.src, "video"));
  });
  document.querySelectorAll("audio").forEach((a) => {
    add(a.currentSrc || a.src, "audio");
    a.querySelectorAll("source").forEach((s) => add(s.src, "audio"));
  });
  document.querySelectorAll("*").forEach((el) => {
    const bg = getComputedStyle(el).backgroundImage;
    if (bg && bg !== "none") {
      for (const m of bg.matchAll(/url\(["']?(.*?)["']?\)/g)) add(m[1], "image");
    }
  });
  document.querySelectorAll('meta[property="og:image"], meta[property="og:video"]').forEach((m) =>
    add(m.content, m.getAttribute("property") === "og:video" ? "video" : "image"));
  return [...found.values()];
}

const grid = document.getElementById("grid");
const statusEl = document.getElementById("status");
const emptyEl = document.getElementById("empty");
const dlBtn = document.getElementById("dl");
const filterEl = document.getElementById("filter");
let items = [];
const selected = new Set();

async function scan() {
  statusEl.textContent = "Scanning…";
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: collectMedia,
    });
    const map = new Map();
    results.forEach((r) => (r.result || []).forEach((it) => map.set(it.url, it)));
    items = [...map.values()];
  } catch (e) {
    items = [];
    statusEl.textContent = "Can't scan this page";
  }
  // Add video/audio seen in network traffic (what the DOM scan can't see).
  try {
    const key = "tab" + tab.id;
    const stored = (await chrome.storage.session.get(key))[key] || [];
    const merged = new Map(items.map((i) => [i.url, i]));
    stored.forEach((s) => merged.set(s.url, s));
    items = buildGroups([...merged.values()]);
  } catch {}
  selected.clear();
  render();
}

function fileName(it, i) {
  try {
    const u = new URL(it.url);
    let name = decodeURIComponent(u.pathname.split("/").pop() || "");
    if (name && /\.[a-z0-9]{2,5}$/i.test(name)) return name.replace(/[\\/:*?"<>|]/g, "_");
    if (name && it.type === "video") return name.replace(/[\\/:*?"<>|]/g, "_") + ".mp4";
  } catch {}
  const ext = { image: "jpg", video: "mp4", audio: "mp3", stream: "m3u8" }[it.type];
  return `${it.type}-${i + 1}.${ext}`;
}

// Many sites load a video as dozens of numbered pieces (seg-1.ts, seg-2.ts ...).
// Collapse those into one entry so they can be downloaded as a single video.
function buildGroups(list) {
  const buckets = new Map();
  list.filter((it) => it.sniffed && !it.split && (it.type === "video" || it.type === "audio")).forEach((it) => {
    let u; try { u = new URL(it.url); } catch { return; }
    const ext = (u.pathname.match(/\.[A-Za-z0-9]+$/) || [""])[0];
    const base = ext ? u.pathname.slice(0, -ext.length) : u.pathname;
    const m = base.match(/^(.*\D|)(\d+)(\D*)$/);
    if (!m || m[3].includes("/")) return;
    const key = it.type + "|" + u.origin + m[1] + "{n}" + m[3] + ext;
    let b = buckets.get(key);
    if (!b) buckets.set(key, (b = { key, type: it.type, pre: u.origin + m[1], suf: m[3] + ext + u.search,
      width: m[2].length, pad: m[2].length > 1 && m[2][0] === "0", ext, parts: new Map(), seq: it.seq || 0 }));
    b.parts.set(parseInt(m[2], 10), it);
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
      group: { count: idx.length, gaps: idx[idx.length - 1] - idx[0] + 1 - idx.length, parts,
        tpl: { pre: b.pre, suf: b.suf, width: b.width, pad: b.pad }, init: init && init.url, ts: /\.ts$/i.test(b.ext) },
    });
  });
  return [...list.filter((it) => !taken.has(it.url)), ...groups];
}

function fmtSize(n) {
  return n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.round(n / 1024) + " KB";
}

function render() {
  const f = filterEl.value;
  const visible = items.filter((it) => f === "all" || it.type === f);
  grid.innerHTML = "";
  emptyEl.hidden = visible.length > 0;
  visible.forEach((it) => {
    const card = document.createElement("div");
    card.className = "card" + (selected.has(it.url) ? " sel" : "");
    const thumb = document.createElement("div");
    thumb.className = "thumb";
    if (it.group) {
      thumb.textContent = "🎞️";
    } else if (it.type === "image") {
      const img = document.createElement("img"); img.src = it.url; img.loading = "lazy"; thumb.append(img);
    } else if (it.type === "video") {
      const v = document.createElement("video"); v.src = it.url; v.preload = "metadata"; v.muted = true; thumb.append(v);
    } else thumb.textContent = it.type === "stream" ? "📡" : "🎵";
    const badge = document.createElement("span"); badge.className = "badge"; badge.textContent = it.group ? `${it.type} · ${it.group.count} parts` : it.type;
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = selected.has(it.url);
    const meta = document.createElement("div"); meta.className = "meta"; meta.textContent = it.group
      ? `Segmented ${it.type}${it.group.gaps ? " · ⚠ " + it.group.gaps + " missing" : ""}${it.size ? " · " + fmtSize(it.size) : ""}`
      : fileName(it, 0) + (it.size ? " · " + fmtSize(it.size) : ""); meta.title = it.url;
    card.append(thumb, badge, cb, meta);
    card.onclick = () => {
      selected.has(it.url) ? selected.delete(it.url) : selected.add(it.url);
      card.classList.toggle("sel"); cb.checked = selected.has(it.url); updateCount();
    };
    grid.append(card);
  });
  updateCount(visible.length);
}

function updateCount(total) {
  dlBtn.disabled = selected.size === 0;
  dlBtn.textContent = selected.size ? `Download (${selected.size})` : "Download";
  if (total !== undefined) statusEl.textContent = `${total} found`;
}

function visibleItems() {
  const f = filterEl.value;
  return items.filter((it) => f === "all" || it.type === f);
}

document.getElementById("scan").onclick = scan;
filterEl.onchange = render;
document.getElementById("all").onclick = () => { visibleItems().forEach((it) => selected.add(it.url)); render(); };
document.getElementById("none").onclick = () => { selected.clear(); render(); };
dlBtn.onclick = async () => {
  const chosen = items.filter((it) => selected.has(it.url));
  const used = new Set();
  let merged = 0, singles = 0, skipped = 0;
  const start = (url, name) =>
    chrome.downloads.download({ url, filename: `MediaGrabber/${name}`, conflictAction: "uniquify" });
  const launch = async (job) => {
    const id = Date.now().toString(36) + merged++;
    await chrome.storage.session.set({ ["job" + id]: { ...job, name: "video-" + id } });
    chrome.tabs.create({ url: chrome.runtime.getURL("merge.html") + "#" + id, active: false });
  };
  const nearest = (list, ref) =>
    list.filter((x) => !used.has(x.url)).sort((x, y) => Math.abs(x.seq - ref.seq) - Math.abs(y.seq - ref.seq))[0];
  const asTrack = (g) => ({ parts: g.group.parts, tpl: g.group.tpl, init: g.group.init });

  // 1) HLS playlists (.m3u8): fetch every piece and join them.
  for (const it of chosen.filter((x) => x.type === "stream")) {
    used.add(it.url);
    if (it.hls) await launch({ kind: "hls", url: it.url }); else skipped++;
  }
  // 2) Segmented videos found on the network.
  const audioGroups = items.filter((x) => x.group && x.type === "audio");
  for (const g of chosen.filter((x) => x.group && x.type === "video")) {
    used.add(g.url);
    let audio = null;
    if (!g.group.ts) { audio = nearest(audioGroups, g); if (audio) used.add(audio.url); }
    await launch({ kind: "segments", video: asTrack(g), audio: audio && asTrack(audio) });
  }
  for (const g of chosen.filter((x) => x.group && x.type === "audio" && !used.has(x.url))) {
    used.add(g.url);
    await launch({ kind: "segments", video: asTrack(g) });
  }
  // 3) Facebook-style separate video + audio files.
  const audios = items.filter((it) => it.sniffed && it.split && it.type === "audio");
  for (const v of chosen.filter((x) => x.sniffed && x.split && x.type === "video")) {
    const a = nearest(audios, v);
    if (!a) continue;
    used.add(v.url); used.add(a.url);
    await launch({ kind: "pair", video: v.url, audio: a.url });
  }
  // 4) Everything else is a plain file.
  chosen.forEach((it, i) => {
    if (used.has(it.url)) return;
    start(it.url, fileName(it, i));
    singles++;
  });

  statusEl.textContent = [merged && `Merging ${merged} video(s)…`, singles && `${singles} file(s) started`,
    skipped && `${skipped} stream(s) unsupported (use Copy URLs)`].filter(Boolean).join(" · ");
};

document.getElementById("copy").onclick = async () => {
  const urls = items.filter((it) => selected.has(it.url)).map((it) => it.url);
  await navigator.clipboard.writeText(urls.join("\n"));
  statusEl.textContent = `Copied ${urls.length} URL(s)`;
};

scan();
