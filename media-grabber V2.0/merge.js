const msg = document.getElementById("msg");
const cmdEl = document.getElementById("cmd");
const closeMe = () => chrome.tabs.getCurrent((t) => t && chrome.tabs.remove(t.id));

// Progress is mirrored to storage so the popup can show it while this tab stays hidden.
let jobId = null, jobLabel = "", lastReport = 0, folder = "MediaGrabber";
function report(text, state = "run") {
  const now = Date.now();
  if (state === "run" && now - lastReport < 250) return;
  lastReport = now;
  if (jobId) chrome.storage.session.set({ ["prog" + jobId]: { text, state, ts: now, label: jobLabel } }).catch(() => {});
}
const setMsg = (t) => { msg.textContent = t; report(t); };

async function getBuf(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("HTTP " + r.status);
  return new Uint8Array(await r.arrayBuffer());
}
async function getText(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.text();
}
const cat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let p = 0;
  parts.forEach((x) => { out.set(x, p); p += x.length; });
  return out;
};

// Download many URLs, a few at a time. A failed piece becomes null.
async function fetchAll(urls, label) {
  const res = new Array(urls.length);
  let next = 0, done = 0;
  const worker = async () => {
    while (next < urls.length) {
      const i = next++;
      try { res[i] = await getBuf(urls[i]); } catch { res[i] = null; }
      setMsg(`${label}: ${++done}/${urls.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, urls.length) }, worker));
  return res;
}

const isTS = (b) => b.length > 188 && b[0] === 0x47 && b[188] === 0x47;
const isEbml = (b) => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
const isCluster = (b) => b[0] === 0x1f && b[1] === 0x43 && b[2] === 0xb6 && b[3] === 0x75;
const boxType = (b) => String.fromCharCode(b[4], b[5], b[6], b[7]);

// bufs: downloaded pieces in order (null = missing). Returns the joined pieces.
async function buildTrack(bufs, initUrl) {
  const parts = bufs.filter(Boolean);
  const missing = bufs.length - parts.length;
  if (!parts.length) throw new Error("no pieces could be downloaded");
  const first = parts[0];
  if (isTS(first)) return { kind: "ts", parts, missing };
  let kind, needsInit;
  if (isEbml(first) || isCluster(first)) { kind = "webm"; needsInit = isCluster(first); }
  else if (["ftyp", "styp", "moof", "moov", "sidx", "free"].includes(boxType(first))) {
    kind = "fmp4"; needsInit = !["ftyp", "moov"].includes(boxType(first));
  } else throw new Error("unrecognised video format");
  if (needsInit) {
    if (!initUrl) throw new Error("the init segment was not captured; reload the page and play from the start");
    parts.unshift(await getBuf(initUrl));
  }
  return { kind, parts, missing };
}

// Decide the final container, merging separate audio when both are fragmented MP4.
function joinTracks(v, a, audioOnly) {
  if (v.kind === "ts") {
    if (a) throw new Error("separate audio with .ts pieces isn't supported");
    return { parts: v.parts, ext: "ts", mime: "video/mp2t" };
  }
  if (v.kind === "webm") {
    if (a) throw new Error("separate audio and video WebM files can't be merged here");
    return { parts: v.parts, ext: "webm", mime: audioOnly ? "audio/webm" : "video/webm" };
  }
  if (a) {
    if (a.kind !== "fmp4") throw new Error("unsupported audio format");
    return { parts: muxFragmented(cat(v.parts), cat(a.parts)), ext: "mp4", mime: "video/mp4" };
  }
  return { parts: v.parts, ext: audioOnly ? "m4a" : "mp4", mime: audioOnly ? "audio/mp4" : "video/mp4" };
}

// Saves a Blob through the downloads API; resolves when the download finishes.
function saveBlob(parts, filename, mime) {
  return new Promise(async (resolve, reject) => {
    try {
      const url = URL.createObjectURL(new Blob(parts, { type: mime }));
      const id = await chrome.downloads.download({ url, filename: `${folder}/${filename}`, conflictAction: "uniquify" });
      setMsg("Saving…");
      chrome.downloads.onChanged.addListener(function onChange(d) {
        if (d.id !== id || !d.state || d.state.current === "in_progress") return;
        chrome.downloads.onChanged.removeListener(onChange);
        URL.revokeObjectURL(url);
        d.state.current === "complete" ? resolve() : reject(new Error("download was interrupted"));
      });
    } catch (e) { reject(e); }
  });
}
async function finish(res, job, missing) {
  if (missing) setMsg(`Warning: ${missing} piece(s) could not be downloaded and were skipped.`);
  await saveBlob(res.parts, `${job.name}.${res.ext}`, res.mime);
}

// ---- Facebook-style: one video file + one audio file ----
async function runPair(job) {
  setMsg("Downloading video and audio…");
  const [v, a] = await Promise.all([getBuf(job.video), getBuf(job.audio)]);
  setMsg("Merging…");
  await saveBlob(muxFragmented(v, a), `${job.name}.mp4`, "video/mp4");
}

// ---- Numbered pieces captured from the network ----
const tplUrl = (t, i) => t.pre + (t.pad ? String(i).padStart(t.width, "0") : String(i)) + t.suf;

async function fetchTrack(t, label) {
  const known = new Map(t.parts);
  const lo = t.parts[0][0], hi = t.parts[t.parts.length - 1][0];
  const urls = [];
  for (let i = lo; i <= hi; i++) urls.push(known.get(i) || tplUrl(t.tpl, i)); // fill gaps
  return buildTrack(await fetchAll(urls, label), t.init);
}
async function runSegments(job) {
  const v = await fetchTrack(job.video, "Downloading pieces");
  let a = null;
  if (job.audio && v.kind === "fmp4") a = await fetchTrack(job.audio, "Downloading audio pieces");
  setMsg("Joining…");
  await finish(joinTracks(v, a, job.audioOnly), job, v.missing + (a ? a.missing : 0));
}

// ---- HLS playlists (.m3u8) ----
function parseM3U8(text, base) {
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const abs = (u) => new URL(u, base).href;
  const attr = (l, k) => {
    const m = l.match(new RegExp("(?:^|[,:])" + k + '=("([^"]*)"|[^,]*)'));
    return m ? (m[2] !== undefined ? m[2] : m[1]) : null;
  };
  if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) {
    const variants = [], audio = {};
    lines.forEach((l, i) => {
      if (l.startsWith("#EXT-X-STREAM-INF")) {
        const uri = lines.slice(i + 1).find((x) => !x.startsWith("#"));
        if (uri) variants.push({ bw: +attr(l, "BANDWIDTH") || 0, audio: attr(l, "AUDIO"), uri: abs(uri) });
      } else if (l.startsWith("#EXT-X-MEDIA") && attr(l, "TYPE") === "AUDIO" && attr(l, "URI")) {
        (audio[attr(l, "GROUP-ID")] = audio[attr(l, "GROUP-ID")] || []).push({ uri: abs(attr(l, "URI")), def: attr(l, "DEFAULT") === "YES" });
      }
    });
    return { master: true, variants, audio };
  }
  const segs = []; let init = null, enc = false, range = false, end = false;
  lines.forEach((l) => {
    if (l.startsWith("#EXT-X-KEY")) { const m = attr(l, "METHOD"); if (m && m !== "NONE") enc = true; }
    else if (l.startsWith("#EXT-X-MAP")) { init = abs(attr(l, "URI")); if (attr(l, "BYTERANGE")) range = true; }
    else if (l.startsWith("#EXT-X-BYTERANGE")) range = true;
    else if (l === "#EXT-X-ENDLIST") end = true;
    else if (!l.startsWith("#")) segs.push(abs(l));
  });
  return { master: false, segs, init, enc, range, end };
}
function checkMedia(pl) {
  if (pl.enc) throw new Error("this stream is encrypted");
  if (pl.range) throw new Error("byte-range playlists aren't supported");
  if (!pl.end) throw new Error("live streams aren't supported");
  if (!pl.segs.length) throw new Error("playlist has no pieces");
}
async function runHls(job) {
  setMsg("Reading playlist…");
  let pl = parseM3U8(await getText(job.url), job.url);
  let audioUrl = null;
  if (pl.master) {
    const v = pl.variants.sort((x, y) => y.bw - x.bw)[0];
    if (!v) throw new Error("no video variants in playlist");
    const group = v.audio && pl.audio[v.audio];
    if (group) audioUrl = (group.find((x) => x.def) || group[0]).uri;
    pl = parseM3U8(await getText(v.uri), v.uri);
  }
  checkMedia(pl);
  const v = await buildTrack(await fetchAll(pl.segs, "Downloading pieces"), pl.init);
  let a = null;
  if (audioUrl) {
    const apl = parseM3U8(await getText(audioUrl), audioUrl);
    checkMedia(apl);
    a = await buildTrack(await fetchAll(apl.segs, "Downloading audio"), apl.init);
  }
  setMsg("Joining…");
  await finish(joinTracks(v, a), job, v.missing + (a ? a.missing : 0));
}

// ---- DASH manifests (.mpd) ----
const decodeEntities = (s) =>
  s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e.toLowerCase()];
  });
// Tiny XML reader (elements, attributes, text); namespace prefixes are dropped.
function parseXML(text) {
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s=\/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[3]) {
      const name = m[3].replace(/^.*:/, "");
      if (m[2]) { if (stack.length > 1) stack.pop(); continue; }
      const attrs = {};
      for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1].replace(/^.*:/, "")] = decodeEntities(a[2] !== undefined ? a[2] : a[3]);
      const node = { name, attrs, children: [], text: "" };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] !== undefined) top.text += decodeEntities(m[6]).trim();
  }
  return root;
}
const kids = (n, name) => (n ? n.children.filter((c) => c.name === name) : []);
const kid = (n, name) => kids(n, name)[0];
const isoSeconds = (s) => {
  const m = (s || "").match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/);
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
};
const mpdTemplate = (s, vars) =>
  s.replace(/\$(RepresentationID|Bandwidth|Number|Time)(?:%0(\d+)d)?\$|\$\$/g, (m, k, w) =>
    m === "$$" ? "$" : w ? String(vars[k]).padStart(+w, "0") : String(vars[k]));

// The pieces (and init file) that make up one Representation.
function mpdSegments(mpdUrl, mpd, period, aset, rep, periodDur) {
  let base = mpdUrl;
  [mpd, period, aset, rep].forEach((n) => { const b = kid(n, "BaseURL"); if (b && b.text) base = new URL(b.text, base).href; });
  const R = (u) => new URL(u, base).href;
  const tplA = kid(aset, "SegmentTemplate"), tplR = kid(rep, "SegmentTemplate");
  if (tplA || tplR) {
    const t = { ...(tplA ? tplA.attrs : {}), ...(tplR ? tplR.attrs : {}) };
    const tl = kid(tplR, "SegmentTimeline") || kid(tplA, "SegmentTimeline");
    const vars = { RepresentationID: rep.attrs.id, Bandwidth: rep.attrs.bandwidth };
    const timescale = +t.timescale || 1;
    const start = t.startNumber !== undefined ? +t.startNumber : 1;
    const urls = [];
    if (tl) {
      let time = 0, num = start;
      kids(tl, "S").forEach((s) => {
        if (s.attrs.t !== undefined) time = +s.attrs.t;
        const d = +s.attrs.d;
        let r = +(s.attrs.r || 0);
        if (r < 0) {
          if (!periodDur) throw new Error("can't tell how long the video is");
          r = Math.ceil((periodDur * timescale - time) / d) - 1;
        }
        for (let k = 0; k <= r; k++) {
          urls.push(R(mpdTemplate(t.media, { ...vars, Number: num++, Time: time })));
          time += d;
        }
      });
    } else {
      if (!t.duration || !periodDur) throw new Error("can't tell how many pieces there are");
      const count = Math.ceil((periodDur * timescale) / +t.duration);
      for (let k = 0; k < count; k++) urls.push(R(mpdTemplate(t.media, { ...vars, Number: start + k, Time: k * +t.duration })));
    }
    return { urls, init: t.initialization ? R(mpdTemplate(t.initialization, vars)) : null };
  }
  const sl = kid(rep, "SegmentList") || kid(aset, "SegmentList");
  if (sl) {
    const ini = kid(sl, "Initialization");
    return { urls: kids(sl, "SegmentURL").map((s) => R(s.attrs.media)), init: ini ? R(ini.attrs.sourceURL) : null };
  }
  throw new Error("single-file DASH layouts aren't supported");
}

async function runMpd(job) {
  setMsg("Reading manifest…");
  const doc = parseXML(await getText(job.url));
  const mpd = kid(doc, "MPD");
  if (!mpd) throw new Error("not a DASH manifest");
  if (mpd.attrs.type === "dynamic") throw new Error("live streams aren't supported");
  const periods = kids(mpd, "Period");
  if (periods.length !== 1) throw new Error("multi-period manifests aren't supported");
  const period = periods[0];
  const periodDur = isoSeconds(period.attrs.duration) || isoSeconds(mpd.attrs.mediaPresentationDuration);

  const best = { video: null, audio: null };
  kids(period, "AdaptationSet").forEach((aset) => kids(aset, "Representation").forEach((rep) => {
    const mime = rep.attrs.mimeType || aset.attrs.mimeType || "";
    const type = (aset.attrs.contentType || mime.split("/")[0] || "").toLowerCase();
    if (type !== "video" && type !== "audio") return;
    if (kid(aset, "ContentProtection") || kid(rep, "ContentProtection")) throw new Error("this stream is protected");
    const bw = +rep.attrs.bandwidth || 0;
    if (!best[type] || bw > best[type].bw) best[type] = { aset, rep, bw };
  }));
  if (!best.video && !best.audio) throw new Error("no video or audio found in manifest");

  const track = async (sel, label) => {
    const s = mpdSegments(job.url, mpd, period, sel.aset, sel.rep, periodDur);
    return buildTrack(await fetchAll(s.urls, label), s.init);
  };
  const v = best.video ? await track(best.video, "Downloading video pieces") : null;
  const a = best.audio ? await track(best.audio, "Downloading audio pieces") : null;
  setMsg("Joining…");
  const missing = (v ? v.missing : 0) + (a ? a.missing : 0);
  await finish(v ? joinTracks(v, a) : joinTracks(a, null, true), job, missing);
}

// ---- Image conversion ----
async function runConvert(job) {
  const mime = job.fmt === "jpeg" ? "image/jpeg" : "image/png";
  const ext = job.fmt === "jpeg" ? "jpg" : "png";
  let n = 0;
  for (const f of job.files) {
    setMsg(`Converting ${++n}/${job.files.length}…`);
    try {
      const bmp = await createImageBitmap(await (await fetch(f.url)).blob());
      const canvas = new OffscreenCanvas(bmp.width, bmp.height);
      const g = canvas.getContext("2d");
      if (mime === "image/jpeg") { g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height); }
      g.drawImage(bmp, 0, 0);
      const out = await canvas.convertToBlob({ type: mime, quality: 0.92 });
      await saveBlob([out], f.name.replace(/\.[A-Za-z0-9]+$/, "") + "." + ext, mime);
    } catch {
      // Couldn't convert this one: save it unchanged.
      await chrome.downloads.download({ url: f.url, filename: `${folder}/${f.name}`, conflictAction: "uniquify" });
    }
  }
}

(async () => {
  const id = location.hash.slice(1);
  const key = "job" + id;
  const job = (await chrome.storage.session.get(key))[key];
  await chrome.storage.session.remove(key);
  if (!job) { msg.textContent = "Job not found."; return; }
  jobId = id; jobLabel = job.label || ""; folder = job.folder || "MediaGrabber";
  try {
    if (job.kind === "hls") await runHls(job);
    else if (job.kind === "mpd") await runMpd(job);
    else if (job.kind === "segments") await runSegments(job);
    else if (job.kind === "convert") await runConvert(job);
    else await runPair(job);
    report("Saved", "done");
    closeMe();
  } catch (e) {
    let cmd = "";
    if (job.kind === "pair") {
      chrome.downloads.download({ url: job.video, filename: `${folder}/${job.name}_video.mp4`, conflictAction: "uniquify" });
      chrome.downloads.download({ url: job.audio, filename: `${folder}/${job.name}_audio.m4a`, conflictAction: "uniquify" });
      msg.textContent = `Couldn't merge automatically (${e.message}). Both files were saved separately. To join them, run this in the ${folder} folder:`;
      cmd = `ffmpeg -i "${job.name}_video.mp4" -i "${job.name}_audio.m4a" -c copy "${job.name}.mp4"`;
    } else if (job.kind === "hls" || job.kind === "mpd") {
      msg.textContent = `Couldn't join this stream automatically (${e.message}). If you have ffmpeg, this command can do it:`;
      cmd = `ffmpeg -i "${job.url}" -c copy "${job.name}.mp4"`;
    } else {
      msg.textContent = `Couldn't finish (${e.message}).`;
    }
    if (cmd) { cmdEl.textContent = cmd; cmdEl.hidden = false; }
    report(msg.textContent.split(". ")[0].slice(0, 140), "error");
    chrome.tabs.getCurrent((t) => t && chrome.tabs.update(t.id, { active: true }));
  }
})();
