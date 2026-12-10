// Watches network responses and remembers video/audio files per tab.
// Pages like Facebook load video via the network (and show it through blob: URLs),
// so the DOM alone never reveals the real file URL.
const MEDIA_EXT = /\.(mp4|webm|m4v|mov|mkv|m4a|mp3|ogg|aac|m3u8|mpd|ts|m4s|cmfv|cmfa|m4f)(\?|$)/i;
const SKIP_HOSTS = /(^|\.)(googlevideo\.com|youtube\.com|youtube-nocookie\.com)$/i;

let queue = Promise.resolve();
const enqueue = (fn) => (queue = queue.then(fn).catch(() => {}));

function header(d, name) {
  const h = (d.responseHeaders || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : "";
}

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    if (d.tabId < 0) return;
    let u;
    try { u = new URL(d.url); } catch { return; }
    if (SKIP_HOSTS.test(u.hostname)) return;

    const ct = header(d, "content-type");
    const isStream = /mpegurl|dash\+xml/i.test(ct) || /\.(m3u8|mpd)(\?|$)/i.test(u.pathname + u.search);
    const isVideo = /^video\//i.test(ct);
    const isAudio = /^audio\//i.test(ct);
    if (!(isStream || isVideo || isAudio || d.type === "media" || MEDIA_EXT.test(u.pathname))) return;

    // Facebook/Instagram CDN serve the file in byte-range pieces; dropping the range
    // params asks for the whole file.
    if (/(fbcdn\.net|cdninstagram\.com)$/i.test(u.hostname)) {
      u.searchParams.delete("bytestart");
      u.searchParams.delete("byteend");
    }

    const range = header(d, "content-range");
    const total = range.match(/\/(\d+)$/);
    const size = total ? +total[1] : +header(d, "content-length") || 0;
    // Facebook labels each DASH stream inside the "efg" URL parameter
    // (e.g. "..._audio" vs "..._720p"), which is how we tell audio from video.
    let kind = "", split = false;
    const efg = u.searchParams.get("efg");
    if (efg) {
      try {
        const j = JSON.parse(atob(efg.replace(/-/g, "+").replace(/_/g, "/")));
        const tag = String(j.vencode_tag || "");
        split = /dash/i.test(tag);
        kind = /audio/i.test(tag) ? "audio" : "video";
      } catch {}
    }
    const type = isStream ? "stream" : kind || (isAudio ? "audio" : "video");
    const hls = isStream && (/mpegurl/i.test(ct) || /\.m3u8/i.test(u.pathname));
    const entry = { url: u.href, type, size, sniffed: true, split, hls, seq: Date.now() };
    const key = "tab" + d.tabId;

    enqueue(async () => {
      const cur = (await chrome.storage.session.get(key))[key] || [];
      const i = cur.findIndex((e) => e.url === entry.url);
      if (i >= 0) cur[i].size = Math.max(cur[i].size || 0, size);
      else cur.push(entry);
      await chrome.storage.session.set({ [key]: cur });
    });
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// Forget a tab's list when it navigates (including single-page navigations) or closes.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) enqueue(() => chrome.storage.session.remove("tab" + tabId));
});
chrome.tabs.onRemoved.addListener((tabId) => enqueue(() => chrome.storage.session.remove("tab" + tabId)));
