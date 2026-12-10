// Watches network responses and remembers video/audio files per tab.
// Many sites load video through the network (and play it from blob: URLs), so the
// page's HTML never shows the real file address.
importScripts("shared.js");

const SNIFF_EXT = /\.(mp4|webm|m4v|mov|mkv|avi|flv|wmv|3gp|mpg|mpeg|ogv|m4a|mp3|ogg|oga|opus|wav|flac|aac|wma|m3u8|mpd|ts|m4s|cmfv|cmfa|m4f)(\?|$)/i;
const SKIP_HOSTS = /(^|\.)(googlevideo\.com|youtube\.com|youtube-nocookie\.com)$/i;

let queue = Promise.resolve();
const enqueue = (fn) => (queue = queue.then(fn).catch(() => {}));

const header = (d, name) => {
  const h = (d.responseHeaders || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : "";
};

// The toolbar badge counts distinct videos: numbered pieces of one video count once.
function badgeCount(list) {
  const series = new Map();
  let n = 0;
  list.filter((e) => e.type === "video" || e.type === "stream").forEach((e) => {
    const s = !e.split && seriesKey(e.url, e.type);
    if (!s) { n++; return; }
    if (!series.has(s.key)) series.set(s.key, new Set());
    series.get(s.key).add(s.idx);
  });
  series.forEach((set) => { n += set.size >= 3 ? 1 : set.size; });
  return n;
}
function setBadge(tabId, n) {
  chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : "" }).catch(() => {});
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
    if (!(isStream || isVideo || isAudio || d.type === "media" || SNIFF_EXT.test(u.pathname))) return;

    // Facebook/Instagram CDNs serve files in byte-range pieces; dropping the range
    // parameters asks for the whole file.
    if (/(fbcdn\.net|cdninstagram\.com)$/i.test(u.hostname)) {
      u.searchParams.delete("bytestart");
      u.searchParams.delete("byteend");
    }

    const range = header(d, "content-range");
    const total = range.match(/\/(\d+)$/);
    const size = total ? +total[1] : +header(d, "content-length") || 0;

    // Facebook labels each DASH stream inside the "efg" URL parameter
    // (e.g. "..._audio" vs "..._720p"), which tells audio from video.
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
    const mpd = isStream && !hls;
    const entry = { url: u.href, type, size, sniffed: true, split, hls, mpd, seq: Date.now() };
    const key = "tab" + d.tabId;

    enqueue(async () => {
      const cur = (await chrome.storage.session.get(key))[key] || [];
      const i = cur.findIndex((e) => e.url === entry.url);
      if (i >= 0) cur[i].size = Math.max(cur[i].size || 0, size);
      else cur.push(entry);
      await chrome.storage.session.set({ [key]: cur });
      setBadge(d.tabId, badgeCount(cur));
    });
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// Forget a tab's list when it navigates (including single-page navigations) or closes.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) {
    enqueue(() => chrome.storage.session.remove("tab" + tabId));
    setBadge(tabId, 0);
  }
});
chrome.tabs.onRemoved.addListener((tabId) => enqueue(() => chrome.storage.session.remove("tab" + tabId)));
