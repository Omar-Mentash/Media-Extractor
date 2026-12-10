// Helpers shared by the popup and the background worker.
const MEDIA_EXTS = {
  image: ["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "svg", "ico", "tif", "tiff", "apng", "jfif"],
  video: ["mp4", "webm", "mov", "mkv", "m4v", "avi", "ogv", "flv", "3gp", "wmv", "mpg", "mpeg"],
  audio: ["mp3", "wav", "flac", "ogg", "oga", "opus", "m4a", "aac", "wma"],
  subtitle: ["vtt", "srt", "ass", "ssa"],
};

function extOf(url) {
  try {
    const m = new URL(url).pathname.match(/\.([A-Za-z0-9]{1,5})$/);
    return m ? m[1].toLowerCase() : "";
  } catch { return ""; }
}

// Splits ".../seg-0012.ts?token" into a numbered "series" so pieces of one video
// can be recognised: returns null when the file name has no usable number.
function seriesKey(url, type) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const ext = (u.pathname.match(/\.[A-Za-z0-9]+$/) || [""])[0];
  const base = ext ? u.pathname.slice(0, -ext.length) : u.pathname;
  const m = base.match(/^(.*\D|)(\d+)(\D*)$/);
  if (!m || m[3].includes("/")) return null;
  return {
    key: type + "|" + u.origin + m[1] + "{n}" + m[3] + ext,
    idx: parseInt(m[2], 10),
    pre: u.origin + m[1],
    suf: m[3] + ext + u.search,
    width: m[2].length,
    pad: m[2].length > 1 && m[2][0] === "0",
    ext,
  };
}
