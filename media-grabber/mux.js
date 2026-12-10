// Minimal fragmented-MP4 muxer: combines a video-only and an audio-only fMP4
// (as served by DASH-style CDNs) into one fMP4 with both tracks. No re-encoding.
function muxFragmented(vU8, aU8) {
  const type4 = (u8, p) => String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
  const dvOf = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  function readBoxes(u8, start, end) {
    const dv = dvOf(u8), out = [];
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p), hdr = 8;
      if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hdr = 16; }
      else if (size === 0) size = end - p;
      if (size < hdr || p + size > end) throw new Error("Bad MP4 box");
      out.push({ type: type4(u8, p), start: p, size, hdr, end: p + size });
      p += size;
    }
    return out;
  }
  const kids = (u8, b) => readBoxes(u8, b.start + b.hdr, b.end);
  const find = (u8, b, t) => kids(u8, b).find((k) => k.type === t);

  function parse(u8) {
    const dv = dvOf(u8);
    const top = readBoxes(u8, 0, u8.length);
    const ftyp = top.find((b) => b.type === "ftyp");
    const moov = top.find((b) => b.type === "moov");
    if (!ftyp || !moov) throw new Error("Not an MP4 with moov");
    const mvex = find(u8, moov, "mvex");
    if (!mvex) throw new Error("Not a fragmented MP4");
    const trak = find(u8, moov, "trak");
    const tkhd = find(u8, trak, "tkhd");
    const trackId = dv.getUint32(tkhd.start + (u8[tkhd.start + 8] === 1 ? 28 : 20));
    const mdhd = find(u8, find(u8, trak, "mdia"), "mdhd");
    const timescale = dv.getUint32(mdhd.start + (u8[mdhd.start + 8] === 1 ? 28 : 20));
    const frags = [];
    for (let i = 0; i < top.length; i++) {
      if (top[i].type !== "moof") continue;
      let j = i + 1;
      while (j < top.length && top[j].type !== "mdat" && top[j].type !== "moof") j++;
      if (j >= top.length || top[j].type !== "mdat") throw new Error("moof without mdat");
      const traf = find(u8, top[i], "traf");
      const tfhd = find(u8, traf, "tfhd");
      const tfdt = find(u8, traf, "tfdt");
      if (!tfdt) throw new Error("No tfdt");
      const t = u8[tfdt.start + 8] === 1 ? Number(dv.getBigUint64(tfdt.start + 12)) : dv.getUint32(tfdt.start + 12);
      frags.push({ start: top[i].start, end: top[j].end, time: t / timescale });
    }
    if (!frags.length) throw new Error("No fragments");
    return { u8, dv, ftyp, moov, mvex, trackId, frags };
  }

  const V = parse(vU8), A = parse(aU8);
  const bytes = (P, b) => P.u8.slice(b.start, b.end);
  const makeBox = (type, parts) => {
    const len = parts.reduce((n, p) => n + p.length, 8);
    const out = new Uint8Array(len);
    new DataView(out.buffer).setUint32(0, len);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let p = 8;
    parts.forEach((x) => { out.set(x, p); p += x.length; });
    return out;
  };

  // New id for the audio track.
  let maxId = 0;
  kids(V.u8, V.moov).filter((k) => k.type === "trak").forEach((t) => {
    const tk = find(V.u8, t, "tkhd");
    maxId = Math.max(maxId, V.dv.getUint32(tk.start + (V.u8[tk.start + 8] === 1 ? 28 : 20)));
  });
  const newId = maxId + 1;

  // Audio trak copy with new track id.
  const aTrakBox = find(A.u8, A.moov, "trak");
  const aTrak = bytes(A, aTrakBox);
  {
    const tk = find(aTrak, { start: 0, hdr: 8, end: aTrak.length }, "tkhd");
    new DataView(aTrak.buffer).setUint32(tk.start + (aTrak[tk.start + 8] === 1 ? 28 : 20), newId);
  }
  // Audio trex copy with new track id.
  const aTrexBox = kids(A.u8, A.mvex).find((k) => k.type === "trex" && A.dv.getUint32(k.start + 12) === A.trackId);
  if (!aTrexBox) throw new Error("No trex for audio");
  const aTrex = bytes(A, aTrexBox);
  new DataView(aTrex.buffer).setUint32(12, newId);

  // Rebuild moov: video moov + audio trak + audio trex.
  const vKids = kids(V.u8, V.moov);
  const lastTrak = vKids.map((k) => k.type).lastIndexOf("trak");
  const parts = [];
  vKids.forEach((k, i) => {
    if (k.type === "mvex") {
      parts.push(makeBox("mvex", [...kids(V.u8, k).map((c) => bytes(V, c)), aTrex]));
    } else {
      const b = bytes(V, k);
      if (k.type === "mvhd") {
        const off = V.u8[k.start + 8] === 1 ? 116 : 104;
        new DataView(b.buffer).setUint32(off, newId + 1);
      }
      parts.push(b);
    }
    if (i === lastTrak) parts.push(aTrak);
  });
  const moov = makeBox("moov", parts);

  // Interleave fragments by decode time; renumber; retarget audio track id.
  const all = [
    ...V.frags.map((f) => ({ ...f, P: V, audio: false })),
    ...A.frags.map((f) => ({ ...f, P: A, audio: true })),
  ].sort((x, y) => x.time - y.time || (x.audio ? 1 : 0) - (y.audio ? 1 : 0));

  const out = [bytes(V, V.ftyp), moov];
  let pos = out[0].length + moov.length;
  all.forEach((f, idx) => {
    const frag = f.P.u8.slice(f.start, f.end);
    const dv = new DataView(frag.buffer);
    const moof = readBoxes(frag, 0, frag.length)[0];
    const mfhd = find(frag, moof, "mfhd");
    dv.setUint32(mfhd.start + 12, idx + 1);
    kids(frag, moof).filter((k) => k.type === "traf").forEach((traf) => {
      const tfhd = find(frag, traf, "tfhd");
      if (f.audio && dv.getUint32(tfhd.start + 12) === A.trackId) dv.setUint32(tfhd.start + 12, newId);
      // Absolute base_data_offset: point it at the fragment's new position.
      if (dv.getUint32(tfhd.start + 8) & 1) {
        const old = Number(dv.getBigUint64(tfhd.start + 16));
        dv.setBigUint64(tfhd.start + 16, BigInt(pos + (old - f.start)));
      }
    });
    pos += frag.length;
    out.push(frag);
  });
  return out;
}
if (typeof module !== "undefined") module.exports = { muxFragmented };
