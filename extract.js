// Text out of a PDF and metadata out of a JPEG, with no dependencies. Both are
// best-effort by nature: a scanned PDF has no text layer, and a photo stripped
// by a social app has no EXIF left. Callers say so in plain words.

function unescapePdf(raw) {
  return raw
    .replace(/\\([nrtbf()\\])/g, (all, ch) => ({ n: "\n", r: "\r", t: "\t", b: "", f: "", "(": "(", ")": ")", "\\": "\\" }[ch]))
    .replace(/\\([0-7]{1,3})/g, (all, oct) => String.fromCharCode(parseInt(oct, 8)));
}

// Byte-for-byte string. TextDecoder("latin1") is really windows-1252, which
// rewrites bytes 0x80-0x9F and corrupts a compressed stream on the way back.
function latin1String(bytes) {
  let out = "";
  const step = 8192;
  for (let i = 0; i < bytes.length; i += step) out += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  return out;
}

function latin1Bytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function trimTail(bytes) {
  let end = bytes.length;
  while (end > 0) {
    const b = bytes[end - 1];
    if (b === 10 || b === 13 || b === 9 || b === 0 || b === 32) end--;
    else break;
  }
  return bytes.subarray(0, end);
}

async function inflateWith(bytes, format) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

// A PDF stream carries whatever padding the writer left before "endstream",
// and a strict inflater refuses the whole stream over it. A stream may end with
// a byte that is also a newline, so peel back one byte at a time and take the
// first length that inflates.
async function inflatePdf(bytes) {
  let last = null;
  for (let cut = 0; cut < 5 && cut < bytes.length; cut++) {
    const data = cut ? bytes.subarray(0, bytes.length - cut) : bytes;
    try {
      return await inflateWith(data, "deflate");
    } catch (err) {
      last = err;
    }
  }
  try {
    return await inflateWith(trimTail(bytes), "deflate-raw");
  } catch (err) {
    last = err;
  }
  throw last || new Error("inflate failed");
}

// Subset fonts in a PDF map glyph ids to real characters through a ToUnicode
// CMap. Without it a page's text is just hex glyph numbers, so every map found
// in the file is merged into one table and used for both hex and literal runs.
function parseCMap(text, map) {
  const chars = /beginbfchar([\s\S]*?)endbfchar/g;
  let block;
  while ((block = chars.exec(text))) {
    const pairs = block[1].match(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g) || [];
    for (const pair of pairs) {
      const m = pair.match(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/);
      if (!m) continue;
      map.set(m[1].toUpperCase(), hexToText(m[2]));
    }
  }
  const ranges = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((block = ranges.exec(text))) {
    const lines = block[1].split(/[\r\n]+/);
    for (const line of lines) {
      const m = line.match(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]*)\])/);
      if (!m) continue;
      const from = parseInt(m[1], 16);
      const to = parseInt(m[2], 16);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 4000) continue;
      const width = m[1].length;
      if (m[3]) {
        const base = parseInt(m[3], 16);
        for (let code = from; code <= to; code++) {
          map.set(code.toString(16).toUpperCase().padStart(width, "0"), String.fromCodePoint(base + (code - from)));
        }
      } else if (m[4]) {
        const items = m[4].match(/<([0-9a-fA-F]+)>/g) || [];
        items.forEach((item, i) => {
          const code = from + i;
          map.set(code.toString(16).toUpperCase().padStart(width, "0"), hexToText(item.slice(1, -1)));
        });
      }
    }
  }
}

function hexToText(hex) {
  let out = "";
  for (let i = 0; i + 4 <= hex.length; i += 4) {
    out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  }
  if (!out && hex.length) out = String.fromCharCode(parseInt(hex, 16));
  return out;
}

function decodeHexRun(hex, map, wide) {
  let out = "";
  const step = wide ? 4 : 2;
  for (let i = 0; i + step <= hex.length; i += step) {
    const key = hex.slice(i, i + step).toUpperCase();
    const hit = map.get(key);
    if (hit !== undefined) out += hit;
    else out += String.fromCharCode(parseInt(key, 16) || 32);
  }
  return out;
}

function pdfTextChunk(text, map) {
  const wide = [...map.keys()].some((key) => key.length > 2);
  const parts = [];
  const re = /(\[(?:[^\[\]\\]|\\.)*\]|\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]+>)\s*(Tj|TJ|'|")/g;
  let m;
  while ((m = re.exec(text))) {
    const token = m[1];
    const literals = token.match(/\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]+>/g) || [];
    for (const piece of literals) {
      if (piece.startsWith("<")) parts.push(decodeHexRun(piece.slice(1, -1).replace(/\s+/g, ""), map, wide));
      else parts.push(unescapePdf(piece.slice(1, -1)));
    }
  }
  return parts.join("");
}

async function collectCMap(raw, objects) {
  const map = new Map();
  const fontRefs = [...raw.matchAll(/\/ToUnicode\s+(\d+)\s+0\s+R/g)].map((m) => m[1]);
  const wanted = new Set(fontRefs);
  for (const [num, body] of objects) {
    if (!wanted.has(num)) continue;
    const at = body.indexOf("stream");
    if (at < 0) continue;
    let from = at + 6;
    if (body[from] === "\r") from++;
    if (body[from] === "\n") from++;
    const stop = body.indexOf("endstream", from);
    if (stop < 0) continue;
    const bytes = latin1Bytes(body.slice(from, stop));
    let text = "";
    try {
      text = latin1String(await inflatePdf(bytes));
    } catch {
      text = body.slice(from, stop);
    }
    parseCMap(text, map);
  }
  return map;
}

function readableShare(text) {
  if (!text) return 0;
  let good = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13) good++;
    else if (code >= 32 && code < 127) good++;
    else if (code >= 0x00a0 && code <= 0x024f) good++;
    else if (code >= 0x0370 && code <= 0x06ff) good++;
    else if (code >= 0x0900 && code <= 0x0dff) good++;
    else if (code >= 0x1e00 && code <= 0x20cf) good++;
    else if (code >= 0x3040 && code <= 0x9fff) good++;
  }
  return good / text.length;
}

// Image, font-program and object-stream blocks also sit between "stream" and
// "endstream". Reading them as text yields noise, so skip anything whose
// dictionary says it is not page content.
function isPageContent(dict) {
  return !/\/Subtype\s*\/Image|\/FontFile|\/Length1|\/Type\s*\/(ObjStm|XRef|Metadata|EmbeddedFile)/.test(dict);
}

export async function pdfToText(bytes) {
  const raw = latin1String(bytes);
  const objects = [...raw.matchAll(/(\d+)\s+0\s+obj([\s\S]*?)endobj/g)].map((m) => [m[1], m[2]]);
  const map = await collectCMap(raw, objects).catch(() => new Map());
  let text = "";
  let at = 0;
  let seen = 0;
  while (seen < 120) {
    const start = raw.indexOf("stream", at);
    if (start < 0) break;
    let from = start + 6;
    if (raw[from] === "\r") from++;
    if (raw[from] === "\n") from++;
    const stop = raw.indexOf("endstream", from);
    if (stop < 0) break;
    const dict = raw.slice(Math.max(0, start - 500), start);
    at = stop + 9;
    seen++;
    if (!isPageContent(dict)) continue;
    const chunk = bytes.subarray(from, stop);
    if (chunk.length < 20 || chunk.length > 600000) continue;
    try {
      const piece = pdfTextChunk(latin1String(await inflatePdf(chunk)), map);
      if (readableShare(piece) > 0.6) text += " " + piece;
    } catch {
      // not a flate stream; nothing readable in it
    }
  }
  return text.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim().slice(0, 24000);
}

function exifValue(view, tiffStart, entryOffset, little) {
  const type = view.getUint16(entryOffset + 2, little);
  const count = view.getUint32(entryOffset + 4, little);
  const sizes = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
  const size = (sizes[type] || 1) * count;
  let dataAt = entryOffset + 8;
  if (size > 4) dataAt = tiffStart + view.getUint32(entryOffset + 8, little);
  if (dataAt < 0 || dataAt + size > view.byteLength) return null;
  if (type === 2) {
    let s = "";
    for (let i = 0; i < count; i++) {
      const code = view.getUint8(dataAt + i);
      if (!code) break;
      s += String.fromCharCode(code);
    }
    return s.trim();
  }
  if (type === 3) return view.getUint16(dataAt, little);
  if (type === 4) return view.getUint32(dataAt, little);
  if (type === 5 || type === 10) {
    const values = [];
    const pairs = Math.max(1, count);
    for (let i = 0; i < pairs; i++) {
      const num = view.getUint32(dataAt + i * 8, little);
      const den = view.getUint32(dataAt + i * 8 + 4, little);
      values.push(den ? num / den : 0);
    }
    return count > 1 ? values : values[0];
  }
  return null;
}

export function readExif(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 < view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    const size = view.getUint16(offset + 2);
    if (marker === 0xe1) {
      const tag = offset + 4;
      const head = String.fromCharCode(view.getUint8(tag), view.getUint8(tag + 1), view.getUint8(tag + 2), view.getUint8(tag + 3));
      if (head === "Exif") {
        const tiff = tag + 6;
        const little = view.getUint16(tiff) === 0x4949;
        const ifd0 = tiff + view.getUint32(tiff + 4, little);
        const out = { gps: {} };
        const read = (dir, names, pointers) => {
          const count = view.getUint16(dir, little);
          for (let i = 0; i < count; i++) {
            const entry = dir + 2 + i * 12;
            if (entry + 12 > view.byteLength) break;
            const id = view.getUint16(entry, little);
            if (names[id]) out[names[id]] = exifValue(view, tiff, entry, little);
            if (pointers && pointers[id]) pointers[id](tiff + view.getUint32(entry + 8, little));
          }
        };
        read(ifd0, { 0x010f: "make", 0x0110: "model", 0x0131: "software", 0x0132: "date" }, {
          0x8769: (dir) => read(dir, { 0x9003: "taken", 0xa002: "w", 0xa003: "h" }),
          0x8825: (dir) => read(dir, { 0x0001: "latRef", 0x0002: "lat", 0x0003: "lonRef", 0x0004: "lon" }),
        });
        return out;
      }
    }
    if (size < 2) break;
    offset += 2 + size;
  }
  return null;
}

export function dmsToDeg(value, ref) {
  const parts = Array.isArray(value) ? value : [value];
  const deg = parts[0] || 0;
  const min = parts[1] || 0;
  const sec = parts[2] || 0;
  const sign = ref === "S" || ref === "W" ? -1 : 1;
  return (deg + min / 60 + sec / 3600) * sign;
}
