const msg = document.getElementById("msg");
const cmdEl = document.getElementById("cmd");
const closeMe = () => chrome.tabs.getCurrent((t) => t && chrome.tabs.remove(t.id));
const setMsg = (t) => { msg.textContent = t; };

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
const boxType = (b) => String.fromCharCode(b[4], b[5], b[6], b[7]);

// bufs: downloaded pieces in order (null = missing). Returns the joined pieces.
async function buildTrack(bufs, initUrl) {
  const parts = bufs.filter(Boolean);
  const missing = bufs.length - parts.length;
  if (!parts.length) throw new Error("no pieces could be downloaded");
  const first = parts[0];
  if (isTS(first)) return { kind: "ts", parts, missing };
  if (!["ftyp", "styp", "moof", "moov", "sidx", "free"].includes(boxType(first)))
    throw new Error("unrecognised video format");
  if (!["ftyp", "moov"].includes(boxType(first))) {
    if (!initUrl) throw new Error("the init segment was not captured; reload the page and play from the start");
    parts.unshift(await getBuf(initUrl));
  }
  return { kind: "fmp4", parts, missing };
}

async function saveBlob(blobParts, name, ext, mime) {
  const url = URL.createObjectURL(new Blob(blobParts, { type: mime }));
  const id = await chrome.downloads.download({ url, filename: `MediaGrabber/${name}.${ext}`, conflictAction: "uniquify" });
  setMsg("Saving…");
  chrome.downloads.onChanged.addListener((d) => {
    if (d.id === id && d.state && d.state.current !== "in_progress") { URL.revokeObjectURL(url); closeMe(); }
  });
}

// ---- Facebook-style: one video file + one audio file ----
async function runPair(job) {
  setMsg("Downloading video and audio…");
  const [v, a] = await Promise.all([getBuf(job.video), getBuf(job.audio)]);
  setMsg("Merging…");
  await saveBlob(muxFragmented(v, a), job.name, "mp4", "video/mp4");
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
  const missing = v.missing + (a ? a.missing : 0);
  setMsg("Joining…");
  if (v.kind === "ts") return finishTrack(v, job, "ts", "video/mp2t", missing);
  if (a && a.kind === "fmp4") return finishTrack({ parts: muxFragmented(cat(v.parts), cat(a.parts)) }, job, "mp4", "video/mp4", missing);
  return finishTrack(v, job, "mp4", "video/mp4", missing);
}
async function finishTrack(t, job, ext, mime, missing) {
  if (missing) setMsg(`Warning: ${missing} piece(s) could not be downloaded and were skipped.`);
  await saveBlob(t.parts, job.name, ext, mime);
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
  const missing = v.missing + (a ? a.missing : 0);
  if (v.kind === "ts") {
    if (a) throw new Error("separate audio track with .ts pieces isn't supported");
    return finishTrack(v, job, "ts", "video/mp2t", missing);
  }
  if (a) {
    if (a.kind !== "fmp4") throw new Error("unsupported audio format");
    return finishTrack({ parts: muxFragmented(cat(v.parts), cat(a.parts)) }, job, "mp4", "video/mp4", missing);
  }
  return finishTrack(v, job, "mp4", "video/mp4", missing);
}

(async () => {
  const id = location.hash.slice(1);
  const key = "job" + id;
  const job = (await chrome.storage.session.get(key))[key];
  await chrome.storage.session.remove(key);
  if (!job) { setMsg("Job not found."); return; }
  try {
    if (job.kind === "hls") await runHls(job);
    else if (job.kind === "segments") await runSegments(job);
    else await runPair(job);
  } catch (e) {
    if (job.kind === "pair") {
      chrome.downloads.download({ url: job.video, filename: `MediaGrabber/${job.name}_video.mp4`, conflictAction: "uniquify" });
      chrome.downloads.download({ url: job.audio, filename: `MediaGrabber/${job.name}_audio.m4a`, conflictAction: "uniquify" });
      setMsg(`Couldn't merge automatically (${e.message}). Both files were saved separately. To join them, run this in the MediaGrabber folder:`);
      cmdEl.textContent = `ffmpeg -i "${job.name}_video.mp4" -i "${job.name}_audio.m4a" -c copy "${job.name}.mp4"`;
      cmdEl.hidden = false;
    } else if (job.kind === "hls") {
      setMsg(`Couldn't join this stream automatically (${e.message}). If you have ffmpeg, this command can do it:`);
      cmdEl.textContent = `ffmpeg -i "${job.url}" -c copy "${job.name}.mp4"`;
      cmdEl.hidden = false;
    } else {
      setMsg(`Couldn't join the pieces (${e.message}).`);
    }
    chrome.tabs.getCurrent((t) => t && chrome.tabs.update(t.id, { active: true }));
  }
})();
