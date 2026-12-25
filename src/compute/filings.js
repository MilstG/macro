"use strict";
module.exports = function init({ fomcIso, fomcText }) {
const out = {};
// ===== CONGRESS phase 2: PTR document parsing =====================================================
// Turning a filed PDF into transaction rows. Three layers, kept separate so each can be tested and
// can fail honestly on its own: pdfTextRuns (bytes -> positioned text), ptrRows (positioned text ->
// table rows), parsePtr (table rows -> transactions).
//
// On the zero-dependency choice: the decision gate said hand-roll first, fall back to pdfjs-dist if
// the fixtures could not be made green. E-filed House PTRs are machine-generated with a stable
// layout, which is the favorable case for a hand-rolled reader — no OCR, no exotic layout. What is
// NOT handled, deliberately and detectably: scanned/handwritten filings (no text operators at all —
// they come back with zero runs and the caller marks them permanently unreadable rather than
// retrying forever), and encrypted PDFs. Both are conditions to COUNT, not to guess through.

// A PDF string: literal "( ... )" with backslash escapes, or hex "< ... >".
function pdfString(src, i) {
  const out = [];
  if (src[i] === "<") {
    let j = i + 1, hex = "";
    while (j < src.length && src[j] !== ">") { if (!/\s/.test(src[j])) hex += src[j]; j++; }
    if (hex.length % 2) hex += "0";
    for (let k = 0; k < hex.length; k += 2) out.push(parseInt(hex.slice(k, k + 2), 16));
    return { bytes: out, next: j + 1, hex: true };
  }
  let j = i + 1, depth = 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      const n = src[j + 1];
      const esc = { n: 10, r: 13, t: 9, b: 8, f: 12, "(": 40, ")": 41, "\\": 92 };
      if (n >= "0" && n <= "7") {                       // octal escape, up to three digits
        let oct = "";
        let k = j + 1;
        while (k < src.length && oct.length < 3 && src[k] >= "0" && src[k] <= "7") { oct += src[k]; k++; }
        out.push(parseInt(oct, 8)); j = k; continue;
      }
      if (esc[n] != null) { out.push(esc[n]); j += 2; continue; }
      if (n === "\n") { j += 2; continue; }             // line continuation
      out.push(n.charCodeAt(0)); j += 2; continue;
    }
    if (c === "(") depth++;
    if (c === ")") { depth--; if (!depth) return { bytes: out, next: j + 1, hex: false }; }
    out.push(c.charCodeAt(0)); j++;
  }
  return { bytes: out, next: j, hex: false };
}

// /ToUnicode CMap: bfchar and bfrange give the code -> unicode mapping a subset font needs. Without
// one, a subset font's bytes are meaningless glyph indices — so a font that HAS a CMap is decoded
// through it, and one that does not is read as Latin-1, which is right for the standard 14 fonts.
// (-131) The map also carries the CODE WIDTH (`w`, from the codespacerange): a Type0 font with
// /Identity-H — every e-filed House PTR since 2026 (EO.Pdf, Georgia as CIDFontType2) — shows
// two-byte codes, and reading them a byte at a time mapped every glyph through the wrong key.
// bfrange's array form (<lo> <hi> [<u1> <u2> …]) and multi-unit destinations (ligatures, surrogate
// pairs) are read too; a destination of U+0000 (glyphs the generator left unmapped) decodes to "".
function pdfCMap(text) {
  const map = new Map();
  const uni = (h) => { const s = String(h).replace(/\s+/g, "");
    let out = "";
    for (let i = 0; i + 3 < s.length + 1; i += 4) { const cp = parseInt(s.slice(i, i + 4), 16);
      if (Number.isFinite(cp) && cp) out += String.fromCharCode(cp); }
    return out; };
  let w = 0;
  for (const blk of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g))
    for (const m of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) w = Math.max(w, Math.ceil(m[1].length / 2));
  for (const blk of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
    for (const m of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g))
      map.set(parseInt(m[1], 16), uni(m[2]));
  for (const blk of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g)) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
      if (m[4] != null) {                               // array form: one destination per code
        const dsts = [...m[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => uni(x[1]));
        for (let c = lo; c <= hi && c - lo < dsts.length && c - lo < 512; c++) map.set(c, dsts[c - lo]);
        continue;
      }
      const d0 = uni(m[3]);                             // the LAST unit increments across the range
      if (!d0) { for (let c = lo; c <= hi && c - lo < 512; c++) map.set(c, ""); continue; }
      const head = d0.slice(0, -1), last = d0.charCodeAt(d0.length - 1);
      for (let c = lo; c <= hi && c - lo < 512; c++) map.set(c, head + String.fromCharCode(last + (c - lo)));
    }
  }
  if (w >= 1 && w <= 4) map.w = w;
  return map;
}

// ---- PDF standard security handler ------------------------------------------------------------
// House PTRs ship ENCRYPTED. Not password-protected in any meaningful sense: they use an empty USER
// password with owner restrictions (no copying, no printing), so every viewer opens them silently
// and they look like ordinary PDFs — which is exactly why the first cut of this parser reported
// them as "no text" rather than as a document it could not open. Streams must be decrypted BEFORE
// inflation; skip that and zlib is handed noise.
//
// Implemented: V1/V2 (RC4 40/128) and V4 (/AESV2, AES-128-CBC), which covers PDF 1.4-1.6 and every
// filing observed. V5/R6 (AES-256) is DETECTED AND REPORTED, never silently mishandled — if it
// turns up, the count says so and this is where the work goes.
const PDF_PAD = Buffer.from([0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41, 0x64, 0x00, 0x4E, 0x56,
  0xFF, 0xFA, 0x01, 0x08, 0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80, 0x2F, 0x0C, 0xA9, 0xFE,
  0x64, 0x53, 0x69, 0x7A]);
function rc4(key, data) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) { j = (j + S[i] + key[i % key.length]) & 255; const t = S[i]; S[i] = S[j]; S[j] = t; }
  const out = Buffer.alloc(data.length);
  let i = 0; j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 255; j = (j + S[i]) & 255;
    const t = S[i]; S[i] = S[j]; S[j] = t;
    out[k] = data[k] ^ S[(S[i] + S[j]) & 255];
  }
  return out;
}
// A PDF string in a DICTIONARY: "( ... )" with escapes, or "< ... >" hex. Same shapes pdfString
// reads inside a content stream, but here it is reached by key name.
function pdfDictString(dict, key) {
  const at = dict.indexOf(key);
  if (at < 0) return null;
  let i = at + key.length;
  while (i < dict.length && /\s/.test(dict[i])) i++;
  if (dict[i] !== "(" && dict[i] !== "<") return null;
  const r = pdfString(dict, i);
  return Buffer.from(r.bytes);
}
function pdfNum(dict, key, dflt) {
  const m = dict.match(new RegExp("\\" + key + "\\s+(-?\\d+)"));
  return m ? +m[1] : dflt;
}
// Returns { decrypt(objNum, gen, data) } or { unsupported: "..." } or null when the file is plain.
function pdfDecryptor(src, objs) {
  const em = src.match(/\/Encrypt\s+(\d+)\s+(\d+)\s+R/);
  if (!em) return null;
  const eObj = objs.get(+em[1]);
  if (!eObj) return { unsupported: "encrypt dictionary not found" };
  const d = eObj.dict;
  const V = pdfNum(d, "V", 0), R = pdfNum(d, "R", 0);
  if (V >= 5 || R >= 5) return { unsupported: "AES-256 (V" + V + "/R" + R + ") not implemented" };
  if (!/\/Standard/.test(d)) return { unsupported: "non-standard security handler" };
  const O = pdfDictString(d, "/O"), U = pdfDictString(d, "/U");
  if (!O || !U) return { unsupported: "encrypt dictionary missing /O or /U" };
  const P = pdfNum(d, "P", -1);
  const len = pdfNum(d, "Length", 40);
  // V4 names its crypt filter; AESV2 means AES-128-CBC with the IV in the first 16 bytes.
  let aes = false;
  if (V === 4) {
    if (/\/AESV2/.test(d)) aes = true;
    else if (!/\/V2\b/.test(d) && !/\/RC4/.test(d)) return { unsupported: "unknown crypt filter method" };
  }
  const idm = src.match(/\/ID\s*\[\s*<([0-9A-Fa-f]*)>/);
  const id0 = Buffer.from(idm ? idm[1] : "", "hex");
  const crypto2 = require("crypto");
  const md5 = (b) => crypto2.createHash("md5").update(b).digest();
  const pBuf = Buffer.alloc(4); pBuf.writeInt32LE(P | 0, 0);
  // Algorithm 2, with the EMPTY user password — which is what these filings use.
  let h = Buffer.concat([PDF_PAD, O.subarray(0, 32), pBuf, id0]);
  const encMeta = !/\/EncryptMetadata\s+false/.test(d);
  if (R >= 4 && !encMeta) h = Buffer.concat([h, Buffer.from([255, 255, 255, 255])]);
  let key = md5(h);
  const n = R === 2 ? 5 : Math.max(5, Math.min(16, Math.floor(len / 8)));
  if (R >= 3) for (let i = 0; i < 50; i++) key = md5(key.subarray(0, n));
  key = key.subarray(0, n);
  const objKey = (num, gen) => {
    const ext = Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255]);
    let x = Buffer.concat([key, ext]);
    if (aes) x = Buffer.concat([x, Buffer.from([0x73, 0x41, 0x6C, 0x54])]);   // "sAlT"
    return md5(x).subarray(0, Math.min(key.length + 5, 16));
  };
  return { aes, R, V,
    decrypt(num, gen, data) {
      if (!data || !data.length) return data;
      const k = objKey(num, gen);
      if (!aes) return rc4(k, data);
      try {
        const iv = data.subarray(0, 16);
        const dec = crypto2.createDecipheriv("aes-128-cbc", k, iv);
        dec.setAutoPadding(false);
        const out = Buffer.concat([dec.update(data.subarray(16)), dec.final()]);
        const pad = out.length ? out[out.length - 1] : 0;   // strip PKCS#7 by hand: setAutoPadding
        return pad > 0 && pad <= 16 && pad <= out.length ? out.subarray(0, out.length - pad) : out;
      } catch (_) { return data; }
    } };
}
// FlateDecode under the -116 cap. (-131) windowBits is passed EXPLICITLY: given an options object,
// Node's inflate takes the window size from the zlib header, and EO.Pdf (the House's e-filing
// generator) writes a header claiming an 8 KB window while referencing 32 KB back — so every one of
// its content streams failed with "invalid distance too far back" and the filing read as text-less.
// pdftotext (zlib's default 32 KB window) reads the same bytes fine. Then the raw-deflate fallbacks,
// and last a SYNC_FLUSH pass that keeps what decoded before a truncated tail — still under the cap.
function pdfInflate(zlib, raw, max) {
  const opt = { maxOutputLength: max, windowBits: 15 };
  try { return zlib.inflateSync(raw, opt); } catch (_) {}
  try { return zlib.inflateRawSync(raw.subarray(2), opt); } catch (_) {}
  try { return zlib.inflateRawSync(raw, opt); } catch (_) {}
  try { const out = zlib.inflateSync(raw, Object.assign({ finishFlush: zlib.constants.Z_SYNC_FLUSH }, opt)); return out && out.length ? out : null; } catch (_) {}
  return null;
}
// Pull every object's stream out of the file, inflating FlateDecode. Objects are found by scan
// rather than through the xref table: a torn or incrementally-updated PDF still yields its objects,
// and the xref adds a failure mode with nothing in return for this use.
function pdfObjects(buf) {
  const zlib = require("zlib");
  const src = buf.toString("latin1");
  const objs = new Map();
  // Two passes: collect raw objects, then — if the file is encrypted — decrypt every stream with a
  // key derived from the object's own number, which is why decryption cannot happen inline above.
  for (const m of src.matchAll(/(\d+)\s+(\d+)\s+obj\b/g)) {
    const num = +m[1], gen = +m[2], start = m.index + m[0].length;
    const endTok = src.indexOf("endobj", start);
    const body = src.slice(start, endTok < 0 ? src.length : endTok);
    const sIdx = body.indexOf("stream");
    let dict = body, data = null;
    if (sIdx >= 0) {
      dict = body.slice(0, sIdx);
      let p = sIdx + 6;
      if (body[p] === "\r") p++;
      if (body[p] === "\n") p++;
      // Stream length: /Length when it is a direct integer, because the EOL that precedes
      // "endstream" is a delimiter and NOT part of the data. Including that one byte is harmless
      // to a stream cipher — zlib ignores a trailing byte — but it makes the ciphertext length
      // indivisible by 16, so AES-CBC refuses it and the document silently reads as unparseable.
      const lm = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
      const eIdx = body.indexOf("endstream", p);
      let rawStr;
      if (lm && p + +lm[1] <= body.length) rawStr = body.slice(p, p + +lm[1]);
      else {
        rawStr = body.slice(p, eIdx < 0 ? body.length : eIdx);
        rawStr = rawStr.replace(/\r\n$|[\r\n]$/, "");     // drop the delimiter EOL, exactly one
      }
      data = { raw: Buffer.from(rawStr, "latin1"), gen, flate: /\/FlateDecode/.test(dict) };
    }
    // An IMAGE is not a content stream. A 475KB scan contains the two bytes "BT" by chance, which
    // was the entire test for "this stream has text in it" — so image data got parsed as PostScript,
    // emitted garbage runs at the origin, and the caller saw runs.length > 0 and concluded the
    // document had text it could not lay out. It had no text at all.
    const img = /\/Subtype\s*\/Image/.test(dict) || /\/BitsPerComponent/.test(dict)
      || /\/(DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode)/.test(dict);
    objs.set(num, { dict, data, gen, img });
  }
  const dec = pdfDecryptor(src, objs);
  // (build 2026.09.25-116) Filed PDFs are third-party bytes: every stream inflates under a cap, and
  // the document under a total budget — a deflate bomb stops being decoded, it never fills memory.
  const PDF_STREAM_MAX = 32 * 1024 * 1024;
  let pdfBudget = 128 * 1024 * 1024;
  for (const [num, o] of objs) {
    if (!o.data) { o.data = null; continue; }
    let raw = o.data.raw;
    const flate = o.data.flate, gen = o.data.gen;
    if (dec && dec.decrypt) raw = dec.decrypt(num, gen, raw);
    if (flate) {
      if (pdfBudget <= 0) raw = null;
      else raw = pdfInflate(zlib, raw, Math.max(1, Math.min(PDF_STREAM_MAX, pdfBudget)));
      if (raw) pdfBudget -= raw.length;
    }
    o.data = raw;
  }
  // (-131) Compressed object streams (PDF 1.5+): the dictionaries of pages, fonts and resources can
  // live INSIDE an /ObjStm rather than as top-level "N 0 obj" text, where a scan never sees them.
  // Unpacked after decryption + inflation (objects inside one are not encrypted on their own); an
  // object the file also defines at top level keeps that definition. Bounded: 20,000 entries a file.
  let osLeft = 20000;
  for (const [, o] of [...objs]) {
    if (!o.data || !/\/Type\s*\/ObjStm\b/.test(o.dict)) continue;
    const n = pdfNum(o.dict, "N", 0), first = pdfNum(o.dict, "First", -1);
    if (!(n > 0) || !(first >= 0) || first > o.data.length) continue;
    const body = o.data.toString("latin1");
    const hdr = body.slice(0, first).trim().split(/\s+/).map(Number);
    for (let k = 0; k + 1 < hdr.length && k / 2 < n && osLeft > 0; k += 2, osLeft--) {
      const num = hdr[k], off = hdr[k + 1], next = k + 3 < hdr.length ? hdr[k + 3] : body.length - first;
      if (!Number.isInteger(num) || !(off >= 0) || objs.has(num)) continue;
      objs.set(num, { dict: body.slice(first + off, first + Math.max(off, next)), data: null, gen: 0, img: false, inObjStm: true });
    }
  }
  // the document catalog: the LAST /Root (an incremental update appends a new trailer)
  { let rm = null; for (const m of src.matchAll(/\/Root\s+(\d+)\s+\d+\s+R/g)) rm = m; objs.root = rm ? +rm[1] : null; }
  objs.encryption = dec ? (dec.unsupported ? { unsupported: dec.unsupported } : { V: dec.V, R: dec.R, aes: dec.aes }) : null;
  return objs;
}

// Text runs with page-space positions. Only the operators a generated table actually uses are
// implemented; anything else is skipped rather than approximated.
//
// (-131) The reader now walks the document the way a viewer does: catalog -> page tree (inherited
// /Resources) -> each page's /Contents, and into every Form XObject a page paints with `Do` (the
// e-filed House PTRs since 2026 draw their whole first page inside one form: the page's own content
// is "q /XOBJ0 Do Q"). Fonts are resolved through the resources in force, not by a global name, and
// each font's code width comes from its CMap (two-byte Identity-H codes). TJ arrays are one run, a
// large negative kern read as the word space it is. A file whose page tree cannot be walked (torn,
// no catalog) falls back to the old scan — every text-bearing stream in object order, one "page"
// each — so nothing that parsed before stops parsing. Bounds (third-party bytes, on top of the -116
// inflate caps): forms nest at most 8 deep and never recurse into themselves, at most 2,000 pages,
// 64 MB of content interpreted in all (a form painted 10,000 times is still a bounded walk) and
// 200,000 runs.
const PDF_FORM_DEPTH = 8, PDF_PAGE_MAX = 2000, PDF_CONTENT_BUDGET = 64 * 1024 * 1024, PDF_RUN_MAX = 200000;
// The end of the value that starts at t[i]: a dictionary, an array, a string, a name, a reference
// ("N G R") or a bare token. Strings are skipped whole, so a ">>" or "]" inside one never closes.
function pdfValueEnd(t, i) {
  const n = t.length;
  if (t.startsWith("<<", i) || t[i] === "[") {
    let j = i, depth = 0;
    while (j < n) {
      if (t.startsWith("<<", j)) { depth++; j += 2; continue; }
      if (t.startsWith(">>", j)) { depth--; j += 2; if (!depth) return j; continue; }
      const c = t[j];
      if (c === "[") { depth++; j++; continue; }
      if (c === "]") { depth--; j++; if (!depth) return j; continue; }
      if (c === "(") { j = pdfString(t, j).next; continue; }
      if (c === "<") { const e = t.indexOf(">", j); j = e < 0 ? n : e + 1; continue; }
      j++;
    }
    return n;
  }
  if (t[i] === "(") return pdfString(t, i).next;
  if (t[i] === "<") { const e = t.indexOf(">", i); return e < 0 ? n : e + 1; }
  if (t[i] === "/") { let j = i + 1; while (j < n && !/[\s/\[\]<>(){}%]/.test(t[j])) j++; return j; }
  const ref = /(\d+)\s+(\d+)\s+R(?![A-Za-z])/y; ref.lastIndex = i;
  if (ref.test(t)) return ref.lastIndex;
  let j = i; while (j < n && !/[\s/\[\]<>(){}%]/.test(t[j])) j++;
  return Math.max(j, i + 1);
}
// A dictionary's TOP-LEVEL entries: key -> the raw value text. A key inside a nested dictionary is
// not a key of this one (a page's /Group << /CS … >> never answers for the page).
function pdfDictEntries(t) {
  const out = new Map();
  const s = String(t || ""), at = s.indexOf("<<");
  if (at < 0) return out;
  let i = at + 2;
  const n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) i++;
    if (s.startsWith(">>", i) || i >= n) break;
    if (s[i] !== "/") { i = pdfValueEnd(s, i); continue; }   // malformed: skip a stray value
    const ke = pdfValueEnd(s, i), key = s.slice(i + 1, ke);
    i = ke;
    while (i < n && /\s/.test(s[i])) i++;
    if (s.startsWith(">>", i)) break;
    const ve = pdfValueEnd(s, i);
    out.set(key, s.slice(i, ve).trim());
    i = ve;
  }
  return out;
}
// (-131) Glyph advance widths (thousandths of an em): a CID font's /W (and /DW) from its descendant,
// a simple font's /FirstChar + /Widths. Returns code -> width, or null when the font carries none
// (the standard 14 — then a run's end is estimated as before). With real widths a run knows where it
// ENDS, which is what tells a word gap from a column gap (an e-filing's type code "S" sat 6pt after a
// long asset name and was glued onto it: "Common StockS"), and consecutive shows advance correctly.
function pdfFontWidths(e, type0, deref) {
  const nums = (t) => (String(t || "").match(/-?\d*\.?\d+/g) || []).map(Number);
  if (type0) {
    const dv = deref(e.get("DescendantFonts"));
    const r = /(\d+)\s+\d+\s+R/.exec(String(dv || ""));
    const dd = r ? deref(r[0]) : (/<</.test(String(dv || "")) ? String(dv).slice(String(dv).indexOf("<<")) : null);
    if (!dd) return null;
    const de = pdfDictEntries(dd);
    const dw = de.has("DW") ? +nums(de.get("DW"))[0] : 1000;
    const W = deref(de.get("W"));
    const map = new Map();
    if (W) {
      // [c [w1 w2 …]  c1 c2 w  …] — tokenised as numbers and bracketed lists
      const toks = [...String(W).replace(/^\s*\[/, "").replace(/\]\s*$/, "").matchAll(/\[([^\]]*)\]|(-?\d*\.?\d+)/g)];
      for (let i = 0; i < toks.length && map.size < 65536;) {
        const c = +toks[i][2];
        if (!Number.isFinite(c)) { i++; continue; }
        const nx = toks[i + 1];
        if (nx && nx[1] != null) { nums(nx[1]).forEach((w, k) => map.set(c + k, w)); i += 2; continue; }
        const c2 = nx ? +nx[2] : NaN, w = toks[i + 2] ? +toks[i + 2][2] : NaN;
        if (Number.isFinite(c2) && Number.isFinite(w) && c2 >= c && c2 - c < 65536) { for (let k = c; k <= c2; k++) map.set(k, w); i += 3; continue; }
        i++;
      }
    }
    return { map, dflt: Number.isFinite(dw) ? dw : 1000 };
  }
  const fc = e.has("FirstChar") ? +nums(e.get("FirstChar"))[0] : NaN;
  const ws = nums(deref(e.get("Widths")));
  if (!Number.isFinite(fc) || !ws.length) return null;
  const map = new Map();
  ws.slice(0, 256).forEach((w, k) => map.set(fc + k, w));
  return { map, dflt: 0 };
}
function pdfTextRuns(buf) {
  const objs = pdfObjects(buf);
  const refOf = (v) => { const m = /^(\d+)\s+\d+\s+R$/.exec(String(v || "").trim()); return m ? +m[1] : null; };
  // a value, through one level of indirection: "12 0 R" -> object 12's dictionary text
  const deref = (v) => { const r = refOf(v); if (r == null) return v == null ? null : String(v); const o = objs.get(r); return o ? o.dict.trim() : null; };
  const refsIn = (v) => [...String(v || "").matchAll(/(\d+)\s+(\d+)\s+R/g)].map((m) => +m[1]);
  // Font resolution, cached per font object: its ToUnicode map and its code width.
  const fontCache = new Map();
  const fontInfo = (num) => {
    if (num == null) return null;
    if (fontCache.has(num)) return fontCache.get(num);
    const o = objs.get(num); let info = null;
    if (o && o.dict) {
      const e = pdfDictEntries(o.dict), tu = refOf(e.get("ToUnicode")), tuo = tu != null ? objs.get(tu) : null;
      const cm = tuo && tuo.data ? pdfCMap(tuo.data.toString("latin1")) : null;
      const type0 = /\/Type0\b/.test(e.get("Subtype") || "");
      info = { cm: cm && cm.size ? cm : null, w: cm && cm.w ? cm.w : (type0 ? 2 : 1), type0, adv: null };
      try { info.adv = pdfFontWidths(e, type0, deref); } catch (_) { info.adv = null; }
    }
    fontCache.set(num, info);
    return info;
  };
  // The old, global name -> font map: the fallback for content whose resources do not resolve.
  let globalFonts = null;
  const globalFont = (name) => {
    if (!globalFonts) {
      globalFonts = new Map();
      for (const [, o] of objs) {
        for (const m of o.dict.matchAll(/\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+0\s+R/g)) {
          if (globalFonts.has(m[1])) continue;
          const ref = objs.get(+m[2]);
          if (ref && ref.dict && /\/ToUnicode/.test(ref.dict)) globalFonts.set(m[1], +m[2]);
        }
      }
    }
    return fontInfo(globalFonts.get(name));
  };
  // A resource category (/Font, /XObject) of a resources dictionary -> name -> object number.
  const resMap = (res, cat) => {
    const out = new Map();
    if (!res) return out;
    const sub = deref(pdfDictEntries(res).get(cat));
    if (!sub) return out;
    for (const [k, v] of pdfDictEntries(sub)) { const r = refOf(v); if (r != null) out.set(k, r); }
    return out;
  };
  const runs = [];
  let page = 0, budget = PDF_CONTENT_BUDGET;
  const mul = (a, b) => [
    a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
  // Belt and braces on top of skipping images: a run that is mostly unprintable is not text that
  // failed to lay out, it is bytes being read as characters. Dropping it keeps a stray misparse
  // from ever again looking like "a document with text this parser could not understand".
  const printable = (t) => {
    let ok = 0;
    for (let k = 0; k < t.length; k++) { const c = t.charCodeAt(k);
      if (c === 9 || c === 10 || c === 13 || (c >= 32 && c <= 126) || (c >= 160 && c <= 255) || (c >= 0x2000 && c <= 0x206f)) ok++; }
    return ok / t.length;
  };
  const DELIM = /[\s/\[\]<>(){}%]/;
  // One content stream (a page's, or a form's) under a starting CTM and a resources dictionary
  // (null = resolve fonts by the global name map). `stack` = the forms currently being painted.
  function runContent(s, res, ctm0, depth, stack) {
    if (budget <= 0 || runs.length >= PDF_RUN_MAX) return;
    budget -= s.length;
    const fonts = res ? resMap(res, "Font") : null, xobjs = res ? resMap(res, "XObject") : null;
    let tm = [1, 0, 0, 1, 0, 0], tlm = tm.slice(), leading = 0, font = null;
    // The CTM is not decoration. These filings draw through a flip (cm with a negative d), which is
    // why the page title extracts at y=46 and the letterhead below it at y=97: in RAW text space y
    // was growing DOWNWARD. Reading tm[5] as a page position therefore ordered every row bottom to
    // top, which put a transaction's continuation line ABOVE the trade it belongs to.
    let ctm = ctm0.slice();
    const ctmStack = [];
    // `adv` accumulates the decoded glyphs' advance (thousandths of an em) when the font has widths
    let adv = 0, fsz = 0;
    const gw = (code) => { const A = font && font.adv; if (!A) return NaN; const w = A.map.get(code); return w != null ? w : A.dflt; };
    const decode = (bytes, hex) => {
      // no resolvable font at all: the pre-131 reading — hex as two-byte codes, literal as Latin-1
      if (!font && hex) { adv = NaN; let out = ""; for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]); return out; }
      const cm = font && font.cm;
      let out = "";
      if (font && font.w === 2) {
        for (let i = 0; i + 1 < bytes.length; i += 2) { const code = (bytes[i] << 8) | bytes[i + 1];
          adv += gw(code);
          out += cm ? (cm.get(code) || "") : (code ? String.fromCharCode(code) : ""); }
        return out;
      }
      for (const b of bytes) { adv += gw(b); out += cm ? (cm.has(b) ? cm.get(b) : "") : String.fromCharCode(b); }
      return out;
    };
    // the text-space advance of a show, as a page-space width, and the text matrix moved past it
    const advance = () => {
      if (!Number.isFinite(adv) || !(fsz > 0)) return null;
      const tx = (adv / 1000) * fsz;
      const vx = tx * tm[0], vy = tx * tm[1];
      const w = vx * ctm[0] + vy * ctm[2];
      tm = [tm[0], tm[1], tm[2], tm[3], tm[4] + vx, tm[5] + vy];
      return Math.abs(w);
    };
    const emit = (txt) => {
      if (!txt || runs.length >= PDF_RUN_MAX) { advance(); return; }
      txt = txt.replace(/\u0000/g, "");
      const m2 = mul(tm, ctm);
      const w = advance();
      if (!txt) return;
      if (txt.length > 2 && printable(txt) < 0.75) return;
      const run = { page, x: m2[4], y: m2[5], text: txt };
      if (w != null && w > 0) run.w = w;
      runs.push(run);
    };
    const ops = [];                                   // the operand stack since the last operator
    const arrStack = [];
    const push = (v) => { if (arrStack.length) arrStack[arrStack.length - 1].push(v); else ops.push(v); };
    const num = (k) => { const v = ops[ops.length - k]; return typeof v === "number" ? v : NaN; };
    const n = s.length;
    for (let i = 0; i < n;) {
      const c = s[i];
      if (c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\f" || c === "\0") { i++; continue; }
      if (c === "%") { while (i < n && s[i] !== "\n" && s[i] !== "\r") i++; continue; }
      if (c === "(" || (c === "<" && s[i + 1] !== "<")) { const r = pdfString(s, i); push({ str: r.bytes, hex: r.hex }); i = r.next; continue; }
      if (c === "<" || c === ">") { i += (s[i + 1] === c) ? 2 : 1; continue; }   // inline dictionary delimiters (marked content)
      if (c === "[") { arrStack.push([]); i++; continue; }
      if (c === "]") { const a = arrStack.pop(); i++; if (a) push({ arr: a }); continue; }
      if (c === "/") { let j = i + 1; while (j < n && !DELIM.test(s[j])) j++; push({ name: s.slice(i + 1, j) }); i = j; continue; }
      if (c === "{" || c === "}" || c === ")") { i++; continue; }
      let j = i; while (j < n && !DELIM.test(s[j])) j++;
      if (j === i) { i++; continue; }                 // any other delimiter byte (\v, \xa0 …): skip it, never stall
      const tok = s.slice(i, j); i = j;
      if (/^[-+]?(\d+\.?\d*|\.\d+)$/.test(tok)) { push(+tok); continue; }
      const k = tok;
      if (k === "BI") {                               // an inline image: its bytes are not operators
        const id = s.indexOf("ID", i), ei = id < 0 ? -1 : s.slice(id + 2).search(/\sEI(?=[\s]|$)/);
        i = ei < 0 ? n : id + 2 + ei + 3; ops.length = 0; continue;
      }
      if (k === "q") ctmStack.push(ctm.slice());
      else if (k === "Q") { if (ctmStack.length) ctm = ctmStack.pop(); }
      else if (k === "cm" && ops.length >= 6) { const m6 = [num(6), num(5), num(4), num(3), num(2), num(1)]; if (m6.every(Number.isFinite)) ctm = mul(m6, ctm); }
      else if (k === "BT") { tm = [1, 0, 0, 1, 0, 0]; tlm = tm.slice(); }
      else if (k === "Tm" && ops.length >= 6) { const m6 = [num(6), num(5), num(4), num(3), num(2), num(1)]; if (m6.every(Number.isFinite)) { tm = m6; tlm = tm.slice(); } }
      else if ((k === "Td" || k === "TD") && ops.length >= 2) {
        const tx = num(2), ty = num(1);
        if (Number.isFinite(tx) && Number.isFinite(ty)) {
          if (k === "TD") leading = -ty;
          // Td translates in TEXT space: the offset goes through the line matrix's own scale
          tlm = [tlm[0], tlm[1], tlm[2], tlm[3], tlm[4] + tx * tlm[0] + ty * tlm[2], tlm[5] + tx * tlm[1] + ty * tlm[3]];
          tm = tlm.slice();
        }
      } else if (k === "T*" || k === "'" || k === "\"") {
        tlm = [tlm[0], tlm[1], tlm[2], tlm[3], tlm[4] - leading * tlm[2], tlm[5] - leading * tlm[3]]; tm = tlm.slice();
        if (k !== "T*") { const v = ops[ops.length - 1]; if (v && v.str) { adv = 0; emit(decode(v.str, v.hex)); } }
      }
      else if (k === "TL" && ops.length) { const v = num(1); if (Number.isFinite(v)) leading = v; }
      else if (k === "Tf" && ops.length >= 2) {
        const nm = ops[ops.length - 2] && ops[ops.length - 2].name;
        if (nm != null) font = (fonts && fonts.has(nm)) ? fontInfo(fonts.get(nm)) : globalFont(nm);
        const sz = num(1); if (Number.isFinite(sz)) fsz = Math.abs(sz);
      }
      else if (k === "Tj") { const v = ops[ops.length - 1]; if (v && v.str) { adv = 0; emit(decode(v.str, v.hex)); } }
      else if (k === "TJ") {
        const v = ops[ops.length - 1];
        if (v && v.arr) {
          let txt = "";
          adv = 0;
          for (const el of v.arr) {
            if (el && el.str) txt += decode(el.str, el.hex);
            else if (typeof el === "number") {
              adv -= el;                                   // a TJ number moves the next glyph LEFT by n/1000 em
              if (el < -250 && txt && !/\s$/.test(txt)) txt += " ";   // a kern this wide is a word gap
            }
          }
          emit(txt);
        }
      }
      else if (k === "Do" && xobjs && depth < PDF_FORM_DEPTH) {
        const nm = ops[ops.length - 1] && ops[ops.length - 1].name;
        const r = nm != null ? xobjs.get(nm) : null, fo = r != null ? objs.get(r) : null;
        if (fo && fo.data && !fo.img && /\/Subtype\s*\/Form\b/.test(fo.dict) && !stack.includes(r)) {
          const fe = pdfDictEntries(fo.dict);
          const mm = (fe.get("Matrix") || "").match(/-?\d*\.?\d+/g);
          const fm = mm && mm.length === 6 ? mm.map(Number) : [1, 0, 0, 1, 0, 0];
          const fres = deref(fe.get("Resources")) || res;   // a form without its own resources uses the painter's
          runContent(fo.data.toString("latin1"), fres, mul(fm, ctm), depth + 1, stack.concat([r]));
        }
      }
      ops.length = 0;
    }
  }
  // ---- the page walk ----
  const pages = [];
  const seen = new Set();
  const walk = (num, inhRes, d) => {
    if (num == null || seen.has(num) || d > 32 || pages.length >= PDF_PAGE_MAX) return;
    seen.add(num);
    const o = objs.get(num); if (!o) return;
    const e = pdfDictEntries(o.dict);
    const res = e.has("Resources") ? deref(e.get("Resources")) : inhRes;
    if (e.has("Kids")) { const kids = deref(e.get("Kids")); for (const k of refsIn(kids)) walk(k, res, d + 1); return; }
    if (/\/Page\b/.test(e.get("Type") || "") || e.has("Contents")) pages.push({ e, res });
  };
  try {
    const cat = objs.root != null ? objs.get(objs.root) : null;
    if (cat) walk(refOf(pdfDictEntries(cat.dict).get("Pages")), null, 0);
  } catch (_) { pages.length = 0; }
  let walked = false;
  for (const pg of pages) {
    const cv = pg.e.get("Contents");
    if (!cv) continue;
    let refs = refsIn(cv);
    // /Contents may name an indirect ARRAY of streams rather than one stream
    if (refs.length === 1) { const o1 = objs.get(refs[0]); if (o1 && !o1.data && /^\s*\[/.test(o1.dict)) refs = refsIn(o1.dict); }
    const parts = [];
    for (const r of refs) { const o2 = objs.get(r); if (o2 && o2.data && !o2.img) parts.push(o2.data.toString("latin1")); }
    if (!parts.length) continue;
    page++; walked = true;
    runContent(parts.join("\n"), pg.res, [1, 0, 0, 1, 0, 0], 0, []);
  }
  if (walked) return runs;
  // Fallback: no walkable page tree — the pre-131 scan, every text-bearing stream as its own page.
  for (const [, o] of objs) {
    if (!o.data || o.img) continue;                      // image data is never text
    const s = o.data.toString("latin1");
    if (!/\bBT\b/.test(s)) continue;                     // not a content stream
    page++;
    runContent(s, null, [1, 0, 0, 1, 0, 0], PDF_FORM_DEPTH, []);
  }
  return runs;
}

// Embedded images, for the OCR lane. A scanned filing IS an image: there is nothing to rasterise,
// the page is a photograph sitting in a stream. What matters is the FILTER, because that decides
// whether the bytes are already a file an OCR engine can open (DCTDecode is a JPEG, JPXDecode a
// JPEG 2000) or a raw bitmap that would have to be re-encoded first (CCITTFaxDecode, JBIG2Decode,
// or a plain Flate bitmap). Reporting the filter is the point: building a decoder for the wrong
// encoding is the mistake this whole lane has already made once.
function pdfImages(buf) {
  const objs = pdfObjects(buf);
  const out = [];
  for (const [num, o] of objs) {
    if (!o.img || !o.data) continue;
    const f = (o.dict.match(/\/Filter\s*\/?\[?\s*\/([A-Za-z0-9]+)/) || [])[1] || null;
    const gi = (k) => { const m = o.dict.match(new RegExp("\\/" + k + "\\s+(\\d+)")); return m ? +m[1] : null; };
    out.push({ num, filter: f, width: gi("Width"), height: gi("Height"), bpc: gi("BitsPerComponent"),
      bytes: o.data.length, data: o.data, dict: o.dict,
      // Only these arrive as a file an image decoder already understands.
      // "ready" means an engine can open these bytes as they stand. CCITT cannot be opened, but it
      // can be WRAPPED in a TIFF, which is the same thing one header away.
      ready: f === "DCTDecode" || f === "JPXDecode" || f === "CCITTFaxDecode" });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

// CCITT Group 3/4 is what the Clerk's scanner emits — 18 bilevel strips of 2200x1696 in the filing
// that prompted this. Those bytes are not a file any decoder opens, but CCITT is natively a TIFF
// compression scheme, so the strip can be WRAPPED rather than decoded: build a TIFF header around
// it and hand that to an engine whose libtiff already speaks G4. Writing a fax decoder to feed a
// library that contains one would be work done twice.
function ccittTiff(img) {
  if (!img || !img.data || img.filter !== "CCITTFaxDecode") return null;
  const parm = (k, dflt) => {
    const m = String(img.dict || "").match(new RegExp("\\/" + k + "\\s*(-?\\d+)"));
    return m ? +m[1] : dflt;
  };
  const K = parm("K", 0);
  const cols = parm("Columns", img.width || 1728);
  const rows = parm("Rows", img.height || 0) || img.height || 0;
  if (!cols || !rows) return null;
  // K < 0 is pure two-dimensional coding (Group 4). K >= 0 is Group 3.
  const comp = K < 0 ? 4 : 3;
  // Fax is white-is-zero unless the filing says otherwise; PDF's BlackIs1 inverts that sense.
  const blackIs1 = /\/BlackIs1\s+true/.test(String(img.dict || ""));
  const photometric = blackIs1 ? 1 : 0;
  const tags = [
    [256, 3, 1, cols],          // ImageWidth
    [257, 3, 1, rows],          // ImageLength
    [258, 3, 1, 1],             // BitsPerSample
    [259, 3, 1, comp],          // Compression: 3 = G3, 4 = G4
    [262, 3, 1, photometric],   // PhotometricInterpretation
    [273, 4, 1, 0],             // StripOffsets — patched to the data offset below
    [277, 3, 1, 1],             // SamplesPerPixel
    [278, 3, 1, rows],          // RowsPerStrip: one strip
    [279, 4, 1, img.data.length],
    [266, 3, 1, 1],             // FillOrder: most significant bit first
  ];
  if (comp === 4) tags.push([293, 4, 1, 0]);                 // T6Options
  else tags.push([292, 4, 1, K > 0 ? 1 : 0]);                // T4Options: bit 0 = 2D coding
  tags.sort((a, b) => a[0] - b[0]);
  const ifdOff = 8, dataOff = ifdOff + 2 + tags.length * 12 + 4;
  const head = Buffer.alloc(dataOff);
  head.write("II", 0, "latin1");
  head.writeUInt16LE(42, 2);
  head.writeUInt32LE(ifdOff, 4);
  head.writeUInt16LE(tags.length, ifdOff);
  let t = ifdOff + 2;
  for (const [id, ty, cnt, val] of tags) {
    head.writeUInt16LE(id, t); head.writeUInt16LE(ty, t + 2);
    head.writeUInt32LE(cnt, t + 4); head.writeUInt32LE(id === 273 ? dataOff : val, t + 8);
    t += 12;
  }
  head.writeUInt32LE(0, t);
  return Buffer.concat([head, img.data]);
}

// OCR text -> transactions, under a GATE rather than a cleanup. Measured on a rendered filing:
// amounts and tickers came through exactly, every trade date was right, but a transaction type read
// as "3" instead of "P" and two notification dates lost their slashes ("08/1472026"). A misread
// digit inside an amount would be indistinguishable from a real one, so nothing here is repaired or
// inferred — a field is either unambiguously well-formed or its row is dropped and counted.
//
// The bands are the strongest check available: eleven exact tiers exist, so "$16,001 - $50,000" is
// not a band at all and cannot be silently accepted as the tier next to it.
let PTR_TIER_SET = null;
const ptrTierSet = () => (PTR_TIER_SET
  || (PTR_TIER_SET = new Set(PTR_BANDS.map((b) => b[0] + ":" + b[1]).concat(["50000000:null"]))));
// The older paper PTR is a CHECKBOX form, and that is a wall rather than a difficulty. Its amount
// tiers are COLUMN HEADERS printed across the top — OCR of a real one returned
//   "Exceed. Partial $1001. | 515001 | $50,001 |$100,00- |S250001 | $500.001 | $1,000,001"
// — and the filer marks a box beneath the right one. The amount is never printed on the row, so no
// text recognition can recover it at any quality: the value IS the x-position of a pencil mark on a
// skewed bilevel scan. Reading that needs mark detection against column geometry, and getting it
// wrong means printing a number nobody wrote. Recognising the layout and saying so is the honest
// end of this road.
function ocrCheckboxForm(text) {
  const t = String(text || "");
  // Three or more tier boundaries on ONE line is the header band; no transaction row carries them.
  for (const line of t.split(/\r?\n/)) {
    const hits = (line.match(/[$S]\s?\d{1,3}[.,]?\d{3}/g) || []).length;
    if (hits >= 4) return true;
  }
  return false;
}
function ocrPtrRows(text, opt) {
  const o = opt || {};
  const rows = [], dropped = [];
  if (ocrCheckboxForm(text)) {
    return { rows, checkbox: true,
      dropped: [{ why: "checkbox form — the amount is a ticked box, not text on the row", line: "" }] };
  }
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const band = ptrBand(line);
    if (!band) continue;                                   // not a transaction line at all
    // 1. the band must be a REAL tier, exactly.
    if (!ptrTierSet().has(band.lo + ":" + (band.hi == null ? "null" : band.hi))) {
      dropped.push({ why: "amount is not one of the disclosed tiers", line: line.slice(0, 110) });
      continue;
    }
    // 2. a clean transaction date, and nothing salvaged from a mangled one.
    const dm = line.match(/\b(\d{2})\/(\d{2})\/(\d{2}|\d{4})\b/);
    if (!dm) { dropped.push({ why: "no clean transaction date", line: line.slice(0, 110) }); continue; }
    // These forms write 07/08/26. A two-digit year is unambiguous within this data set's range.
    const mo = +dm[1], dy = +dm[2], yr = dm[3].length === 2 ? 2000 + +dm[3] : +dm[3];
    if (!(mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31 && yr >= 2008 && yr <= 2100)) {
      dropped.push({ why: "date out of range", line: line.slice(0, 110) }); continue;
    }
    const txDate = yr + "-" + dm[1] + "-" + dm[2];
    // 3. a report cannot predate its own trade.
    if (o.filed && txDate > o.filed) { dropped.push({ why: "trade dated after the filing", line: line.slice(0, 110) }); continue; }
    // 4. the action must be exactly P, S or E standing alone. "3" is not a transaction type, and
    //    guessing which letter it was meant to be is how a sale becomes a purchase.
    const upto = line.slice(0, line.indexOf(dm[0]));
    const acts = [...upto.matchAll(/(?:^|\s)([PSEpse])(?:\s*\(partial\))?(?=\s|$)/g)];
    if (!acts.length) { dropped.push({ why: "no readable transaction type", line: line.slice(0, 110) }); continue; }
    const rawAct = acts[acts.length - 1][1].toUpperCase();
    let asset = upto.slice(0, acts[acts.length - 1].index).trim();
    let owner = "self";
    const om = asset.match(/^(SP|DC|JT)\b\s*/i);
    if (om) { owner = PTR_OWNER[om[1].toUpperCase()] || "self"; asset = asset.slice(om[0].length).trim(); }
    const atm = line.match(/\[([A-Z]{2})\]/);
    asset = asset.replace(/\s*\[[A-Z]{2}\]\s*/g, " ").replace(/\s+/g, " ").trim();
    if (asset.length < 3) { dropped.push({ why: "no asset name", line: line.slice(0, 110) }); continue; }
    // 5. a ticker is accepted only if the universe confirms it. OCR turns O into 0 and I into 1;
    //    an unverified three-letter guess is exactly the fabrication this lane refuses.
    const guess = ptrTicker(asset);
    const ticker = guess && (!o.known || o.known(guess)) ? guess : null;
    rows.push({ owner, asset, atype: atm ? atm[1] : null, ticker,
      act: PTR_ACT[rawAct] + (/\(partial\)/i.test(upto) ? "-partial" : ""),
      txDate, notified: null,                              // never trusted from OCR: see the note above
      loAmt: band.lo, hiAmt: band.hi, src: "ocr" });
  }
  return { rows, dropped };
}

// Positioned runs -> table rows. Runs sharing a baseline (within tolerance) are one row; the gaps
// between their x positions are the column boundaries. Cells keep their x so a caller can map
// columns by position rather than by counting, which survives an empty cell.
function ptrRows(runs, yTol) {
  const tol = yTol || 3;
  const byPage = new Map();
  for (const r of runs) { if (!byPage.has(r.page)) byPage.set(r.page, []); byPage.get(r.page).push(r); }
  const rows = [];
  for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
    const items = byPage.get(page).slice().sort((a, b) => b.y - a.y || a.x - b.x);
    let cur = null;
    for (const it of items) {
      if (!cur || Math.abs(cur.y - it.y) > tol) { cur = { page, y: it.y, cells: [] }; rows.push(cur); }
      const last = cur.cells[cur.cells.length - 1];
      // Runs that abut horizontally are one cell: generators split a word across runs for kerning.
      // (-131) With a run's real width (the font's glyph widths) its END is known: a gap under a
      // point is one word split for kerning, under 6pt a word gap inside the cell, and more is the
      // next column. Without widths the end is estimated as before (4.2pt a character).
      const end = last ? (last.end != null ? last.end : last.x + last.text.length * 4.2) : 0;
      if (last && it.x - end < (last.end != null ? 4 : 6)) {
        last.text += (last.end != null && it.x - end > 0.9 && !/\s$/.test(last.text) && !/^\s/.test(it.text)) ? " " + it.text : it.text;
        last.end = it.w != null && last.end != null ? it.x + it.w : null;
      } else cur.cells.push({ x: it.x, text: it.text, end: it.w != null ? it.x + it.w : null });
    }
  }
  for (const r of rows) for (const c of r.cells) { c.text = c.text.replace(/\s+/g, " ").trim(); delete c.end; }
  return rows.map((r) => ({ page: r.page, y: r.y, cells: r.cells.filter((c) => c.text) }))
    .filter((r) => r.cells.length);
}

// The disclosed amount bands. BOTH ends are kept; a midpoint is never computed anywhere in this
// lane, because a midpoint is a fabricated number that gets quoted back as if it were real.
const PTR_BANDS = [
  [1001, 15000], [15001, 50000], [50001, 100000], [100001, 250000], [250001, 500000],
  [500001, 1000000], [1000001, 5000000], [5000001, 25000000], [25000001, 50000000],
];
function ptrBand(s) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  const money = (v) => +String(v).replace(/[$,\s]/g, "");
  // BOTH ends must carry their own $. Filings split a band across two lines ("$250,001 -" then
  // "$500,000") and the merged text can carry a maturity date in between — "$250,001 - 08/01/30"
  // would otherwise parse as a band whose upper bound is 8.
  const pair = t.match(/\$\s?([\d,]{3,})\s*(?:-|–|—|to)\s*\$\s?([\d,]{3,})/);
  if (pair) {
    const lo = money(pair[1]), hi = money(pair[2]);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo) return { lo, hi };
    return null;
  }
  const over = t.match(/(?:over|above|\+)\s*\$?([\d,]+)|\$?([\d,]+)\s*\+/i);
  if (over) { const lo = money(over[1] || over[2]); if (Number.isFinite(lo)) return { lo, hi: null }; }
  return null;
}
// A ticker is taken ONLY from the parenthetical the form asks filers to provide. No fuzzy matching
// against company names: an asset that resolves to a plausible-but-wrong ticker is worse than one
// that stays unresolved, because only the second is visible as a gap.
function ptrTicker(asset) {
  const m = String(asset || "").match(/\(([A-Z][A-Z.]{0,5})\)/);
  if (!m) return null;
  const t = m[1].replace(/\.$/, "");
  if (!/^[A-Z]{1,5}(\.[A-Z]{1,2})?$/.test(t)) return null;
  if (["N", "A", "NA", "ST", "OP", "CS"].includes(t)) return null;   // asset-class codes, not tickers
  return t;
}
const PTR_ACT = { P: "buy", S: "sell", E: "exchange" };
// House asset-type codes that denote an exchange-listed instrument — the ones for which a missing
// ticker is a PARSER failure. Everything else (government securities, real property, farms, private
// equity, cash accounts, life insurance, collectibles) has no ticker in existence, so pairing one
// to it would be fabrication, and counting it as unresolved would be self-flagellation.
const PTR_TICKERABLE = new Set(["ST", "EF", "MF", "CS", "OP", "AB", "PS", "OT"]);
const PTR_NO_TICKER = { GS: "government security", RP: "real property", FA: "farm", PE: "private equity",
  BA: "bank account", IH: "insurance", CT: "collectible", TR: "trust", OL: "other asset",
  RE: "retirement account", VE: "venture", HN: "hedge fund" };
const PTR_OWNER = { SP: "spouse", DC: "dependent", JT: "joint" };
// Table rows -> transactions. Everything that cannot be read is COUNTED, never dropped silently:
// the caller prints those counts, because a parser that quietly discards 8% of a filing looks
// exactly like a filing with 8% fewer trades.
// Table rows -> transactions.
//
// The shape a real filing actually has, which no amount of reasoning produced and one diag run
// showed immediately: a transaction is a GROUP of rows, not a row. The trade line carries the owner,
// asset, action and dates and then RUNS OUT OF WIDTH — so the amount band is split across two lines
// ("$250,001 -" on the trade line, "$500,000" beneath it) and the asset's tail (a maturity date, an
// asset-type code) continues underneath as well. Requiring a complete band on one row found nothing
// in a document that was parsing perfectly well.
//
// So: a row carrying a transaction date opens a group, following date-less rows join it, and cells
// are merged BY COLUMN — each continuation cell appends to whichever cell of the trade line sits
// nearest it horizontally. That keeps the band's two halves in the band, and the asset's tail in
// the asset, instead of flattening a group into one undifferentiated line.
const PTR_SUBFIELD = /^\s*[A-Z][A-Z]*(?:\s+[A-Z][A-Z]*){0,2}\s*:\s/;
function parsePtr(rows) {
  const tx = [], skipped = [];
  const dt = (s2) => { const m = String(s2 || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    return m ? m[3] + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0") : null; };
  // (-131) A trade line has a cell that IS a date (or carries the trade + notification pair). Any date
  // anywhere used to open a group, so a bond's maturity on the asset's continuation line ("2027;
  // 4.125%; Due 10/31/2027 [GS]") split every trade in two and neither half had a whole band.
  const DATE_CELL = /^\d{1,2}\/\d{1,2}\/\d{4}(?:\s+\d{1,2}\/\d{1,2}\/\d{4})?$/;
  const isPrimary = (r) => r.cells.some((c) => DATE_CELL.test(c.text)) || (r.cells.map((c) => c.text).join(" ").match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).length >= 2;
  const groups = [];
  for (let i = 0; i < rows.length; i++) {
    if (!isPrimary(rows[i])) continue;
    const g = { row: rows[i], cont: [] };
    for (let j = i + 1; j < rows.length; j++) {
      const r = rows[j];
      if (isPrimary(r)) break;                       // the next trade starts; this group is closed
      if (r.page !== rows[i].page) break;
      if (Math.abs(r.y - rows[i].y) > 34) break;     // too far below to belong to this trade
      // (-131) the form's labelled sub-fields under a trade — FILING STATUS: New, SUBHOLDING OF: …,
      // LOCATION: US, DESCRIPTION: …, COMMENTS: … (the 2026 e-filings map only each label word's
      // first glyph: "F S : New") — are not the asset's tail; merged in, "Nvidia Corp F S : New"
      // never resolved to a ticker
      if (PTR_SUBFIELD.test(r.cells.map((c) => c.text).join(" "))) continue;
      g.cont.push(r);
    }
    groups.push(g);
  }
  for (const g of groups) {
    // Merge continuation cells into the trade line's cells by nearest column.
    const cells = g.row.cells.map((c) => ({ x: c.x, text: c.text }));
    for (const r of g.cont) {
      for (const c of r.cells) {
        let best = null, bd = Infinity;
        for (const t of cells) { const d = Math.abs(t.x - c.x); if (d < bd) { bd = d; best = t; } }
        if (best && bd < 90) best.text += " " + c.text;
        else cells.push({ x: c.x, text: c.text });
      }
    }
    cells.sort((a, b) => a.x - b.x);
    const line = cells.map((c) => c.text).join(" ").replace(/\s+/g, " ").trim();
    const band = ptrBand(line);
    // (-131) the trade's dates are read from the date COLUMN — the first cell that starts with a date
    // — so a maturity inside the asset's text is neither the trade date nor the end of the asset
    const di = cells.findIndex((c, k) => k > 0 && /^\d{1,2}\/\d{1,2}\/\d{4}(?!\S)/.test(c.text));
    const tail = di > 0 ? cells.slice(di).map((c) => c.text).join(" ") : line;
    const dates = [...tail.matchAll(/\d{1,2}\/\d{1,2}\/\d{4}/g)].map((m) => m[0]);
    if (!band || !dates.length) {
      skipped.push({ why: !band ? "no amount band" : "no transaction date", line: line.slice(0, 140) });
      continue;
    }
    const upto = di > 0 ? cells.slice(0, di).map((c) => c.text).join(" ").replace(/\s+/g, " ").trim() + " " : line.slice(0, line.indexOf(dates[0]));
    const acts = [...upto.matchAll(/(?:^|\s)(P|S|E)(?:\s*\(partial\))?(?=\s|$)/gi)];
    const raw = acts.length ? acts[acts.length - 1][1].toUpperCase() : null;
    const partial = /\(partial\)/i.test(upto);
    let asset = acts.length ? upto.slice(0, acts[acts.length - 1].index).trim() : upto.trim();
    let owner = "self";
    const om = asset.match(/^(SP|DC|JT)\b\s*/i);
    if (om) { owner = PTR_OWNER[om[1].toUpperCase()] || "self"; asset = asset.slice(om[0].length).trim(); }
    // The asset-type code is not noise to be stripped — it is the form telling us whether a ticker
    // can exist at all. [ST] is a stock and must resolve; [GS] is a government security, [RP] real
    // property, [OL] "other" — none of those HAVE a ticker, and counting them as resolution
    // failures makes the coverage rate lie about the parser rather than describe the data.
    const atm = line.match(/\[([A-Z]{2})\]/g);
    const atype = atm && atm.length ? atm[atm.length - 1].slice(1, 3) : null;
    asset = asset.replace(/\s*\[[A-Z]{2}\]\s*/g, " ").replace(/\s+/g, " ").trim();
    if (!raw || !asset) { skipped.push({ why: !raw ? "no transaction type" : "no asset", line: line.slice(0, 140) }); continue; }
    tx.push({ owner, asset, atype, ticker: ptrTicker(asset),
      act: PTR_ACT[raw] + (partial ? "-partial" : ""),
      txDate: dt(dates[0]), notified: dates[1] ? dt(dates[1]) : null,
      loAmt: band.lo, hiAmt: band.hi });
  }
  return { tx, skipped };
}
out.pdfTextRuns = pdfTextRuns;
out.pdfDecryptor = pdfDecryptor;
out.pdfObjects = pdfObjects;
out.ptrRows = ptrRows;
out.ptrBand = ptrBand;
out.ptrTicker = ptrTicker;
out.parsePtr = parsePtr;
out.PTR_BANDS = PTR_BANDS;
out.PTR_TICKERABLE = PTR_TICKERABLE;
out.pdfImages = pdfImages;

// ===== CONGRESS: the Senate side (build 2026.10.16-131) ============================================
// The Senate's Electronic Financial Disclosure system (efdsearch.senate.gov) is a different animal
// from the House Clerk: no annual index file, a search API behind a one-click agreement, and the
// PTRs themselves are HTML pages (electronic filings) or a carousel of scanned images (paper). Both
// parsers below were written against pages fetched live on 2026-10-16 (fixtures in
// test/fixtures/b131/) and read fields by NAME, never by position — the rule every parser in this
// lane runs on.
//
// Search rows: [first, last, office, '<a href="/search/view/(ptr|paper)/<uuid>/">title</a>', "MM/DD/YYYY"].
// `office` carries the display name on an electronic row ("McConnell, A. Mitchell Jr. (Senator)")
// and only "Senator" on a paper one, whose first/last are UPPERCASE. One member string per person is
// what the watch list keys on, so both shapes normalize to "Last, First".
const EFD_BASE = "https://efdsearch.senate.gov";
function efdDate(s) {
  const m = String(s || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return null;
  return fomcIso(+m[3], +m[1], +m[2]);
}
const efdTitleCase = (s) => (/[a-z]/.test(s) ? s : s.toLowerCase().replace(/(^|[\s'(-])([a-z])/g, (_, a, b) => a + b.toUpperCase()).replace(/\bMc([a-z])/g, (_, c) => "Mc" + c.toUpperCase()));
function efdMember(first, last, office) {
  const off = fomcText(office).replace(/\s*\((?:Senator|Former Senator|Candidate)[^)]*\)\s*$/i, "").trim();
  if (off && off.includes(",") && !/^(?:senator|former senator|candidate)$/i.test(off)) return off.replace(/\s+/g, " ").replace(/\s+,/g, ",").slice(0, 80);
  const l = efdTitleCase(fomcText(last)), f = efdTitleCase(fomcText(first));
  return (l + (f ? ", " + f : "")).replace(/\s+/g, " ").slice(0, 80);
}
function parseEfdSearch(json) {
  const arr = json && Array.isArray(json.data) ? json.data : null;
  if (!arr) return { ok: false, error: "no data array", rows: [], total: 0 };
  const rows = [], bad = [];
  for (const r of arr) {
    if (!Array.isArray(r) || r.length < 5) { bad.push("shape"); continue; }
    const a = String(r[3] || "").match(/href="\/search\/view\/(ptr|paper)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/"/i);
    const filed = efdDate(r[4]);
    if (!a || !filed) { bad.push(a ? "date" : "link"); continue; }
    const kind = a[1].toLowerCase(), uuid = a[2].toLowerCase();
    const title = fomcText(r[3]).slice(0, 120);
    rows.push({ uuid, kind, member: efdMember(r[0], r[1], r[2]),
      lname: efdTitleCase(fomcText(r[1])).slice(0, 60), fname: efdTitleCase(fomcText(r[0])).slice(0, 60),
      filed, title, amend: /amend/i.test(title), url: EFD_BASE + "/search/view/" + kind + "/" + uuid + "/" });
  }
  const total = Number.isFinite(+json.recordsFiltered) ? +json.recordsFiltered : rows.length;
  return { ok: true, rows, total, bad };
}
// An electronic PTR page -> transactions in the SAME shape parsePtr produces for a House PDF, so the
// store, the feed, the ticker resolver and the alert read both chambers through one code path.
// The Senate's own asset-type words map onto the House codes where the meaning is the same; an
// unmapped type is kept as text in the asset and typed null (never guessed into a code).
const EFD_ATYPE = { "stock": "ST", "stock option": "OP", "corporate bond": "CS", "municipal security": "GS",
  "government security": "GS", "mutual fund": "MF", "exchange traded fund": "EF", "etf": "EF",
  "non-public stock": "PE", "other securities": "OT", "cryptocurrency": "OT", "commodities/futures contract": "OT" };
const EFD_OWNER = { self: "self", spouse: "spouse", joint: "joint", child: "dependent", "dependent child": "dependent" };
function efdCell(html) {
  return String(html || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/g, "&").replace(/&#39;|&#x27;/gi, "'").replace(/&quot;/g, "\"")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#35;/g, "#").replace(/\s+/g, " ").trim();
}
function parseEfdPtr(html) {
  const src = typeof html === "string" ? html.slice(0, 4 * 1024 * 1024) : "";
  // The agreement page or a paper carousel arriving where a PTR table was expected is a FETCH state,
  // not an empty filing — the caller re-agrees or files it as paper; it never records zero rows.
  if (/id="agreement_form"/.test(src)) return { ok: false, why: "agreement" };
  if (/class="[^"]*filingImage/.test(src) && !/<table/i.test(src)) return { ok: false, why: "paper" };
  const tables = [...src.matchAll(/<table[\s\S]*?<\/table>/gi)].map((m) => m[0]);
  const t = tables.find((x) => /Transaction\s+Date/i.test(x) && /Amount/i.test(x));
  if (!t) return { ok: false, why: "no-table" };
  const head = (t.match(/<thead[\s\S]*?<\/thead>/i) || [""])[0];
  const cols = [...head.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => efdCell(m[1]).toLowerCase());
  const at = (name) => cols.findIndex((c) => c === name);
  const ix = { date: at("transaction date"), owner: at("owner"), ticker: at("ticker"), asset: at("asset name"),
    atype: at("asset type"), type: at("type"), amount: at("amount"), comment: at("comment") };
  if (ix.date < 0 || ix.asset < 0 || ix.type < 0 || ix.amount < 0) return { ok: false, why: "columns:" + cols.join("|").slice(0, 80) };
  const body = (t.match(/<tbody[\s\S]*?<\/tbody>/i) || [""])[0];
  const tx = [], skipped = [];
  for (const tr of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
    if (!cells.length) continue;
    const txt = (i) => (i >= 0 && i < cells.length ? efdCell(cells[i]) : "");
    // The asset cell carries the name, then an optional muted block (coupon and maturity on a bond,
    // strike and expiry on an option). Both are kept — the detail is what tells two lots apart.
    const assetHtml = ix.asset >= 0 && ix.asset < cells.length ? cells[ix.asset] : "";
    const detail = efdCell((assetHtml.match(/<div[^>]*class="[^"]*text-muted[^"]*"[^>]*>([\s\S]*?)<\/div>/i) || ["", ""])[1]);
    const name = efdCell(assetHtml.replace(/<div[^>]*class="[^"]*text-muted[^"]*"[^>]*>[\s\S]*?<\/div>/gi, ""));
    const txDate = efdDate(txt(ix.date));
    const band = ptrBand(txt(ix.amount));
    const typ = txt(ix.type).toLowerCase();
    const act = /^purchase/.test(typ) ? "buy" : /^sale/.test(typ) ? (/partial/.test(typ) ? "sell-partial" : "sell") : /^exchange/.test(typ) ? "exchange" : null;
    const line = efdCell(tr[1]).slice(0, 140);
    if (!txDate || !band || !act || !name) {
      skipped.push({ why: !txDate ? "no transaction date" : !band ? "no amount band" : !act ? "type " + JSON.stringify(typ.slice(0, 30)) : "no asset", line });
      continue;
    }
    const tkRaw = txt(ix.ticker);
    const ticker = /^[A-Z][A-Z0-9.\-]{0,9}$/.test(tkRaw) ? tkRaw.replace("-", ".") : null;   // "--" = none written
    const atText = txt(ix.atype);
    const own = txt(ix.owner).toLowerCase();
    const cmt = txt(ix.comment);
    tx.push({ owner: EFD_OWNER[own] || (own ? own.slice(0, 20) : "self"),
      asset: (name + (detail ? " — " + detail : "")).slice(0, 160),
      atype: EFD_ATYPE[atText.toLowerCase()] || null, atypeText: atText.slice(0, 40) || null,
      ticker, act, txDate, notified: null, loAmt: band.lo, hiAmt: band.hi,
      cmt: cmt && cmt !== "--" ? cmt.slice(0, 200) : null });
  }
  const filedM = src.match(/Filed\s+(\d{1,2}\/\d{1,2}\/\d{4})/);
  return { ok: true, tx, skipped, filed: filedM ? efdDate(filedM[1]) : null, amend: /\(Amendment\s*\d*\)/i.test(src) };
}
// (build 2026.10.23-135) The Senate lane's FALLBACK feed: Financial Modeling Prep's /stable/senate-latest,
// read only while efdsearch.senate.gov refuses us (since 2026-10-23 its firewall answers the agreement
// POST from datacenter addresses with a 403). FMP transcribes the same eFD filings, one transaction per
// row, and links each row to its filing's own eFD page, so the filing id is the uuid in that link: the
// same "S:<uuid>" the primary path keys on. When eFD answers again it re-lists those filings and does
// not read them twice (the upsert keeps parse state). A row with no eFD link, filing date, band, type
// or asset is skipped and counted. Nothing is invented to fill a gap.
const EFD_UUID_RE = /efdsearch\.senate\.gov\/search\/view\/(ptr|paper)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?/i;
const isoDay = (s) => (/^\d{4}-\d{2}-\d{2}/.test(String(s || "")) ? String(s).slice(0, 10) : null);
function parseFmpSenate(arr) {
  if (!Array.isArray(arr)) {
    const msg = arr && typeof arr === "object" ? fomcText(arr["Error Message"] || arr.error || arr.message || "").slice(0, 120) : "";
    return { ok: false, error: msg || "not an array", filings: [], bad: [], rows: 0 };
  }
  const by = new Map(), bad = [];
  for (const r of arr) {
    if (!r || typeof r !== "object") { bad.push("shape"); continue; }
    const a = String(r.link || "").match(EFD_UUID_RE);
    const filed = isoDay(r.disclosureDate);
    if (!a || !filed) { bad.push(a ? "date" : "link"); continue; }
    const kind = a[1].toLowerCase(), uuid = a[2].toLowerCase();
    const txDate = isoDay(r.transactionDate);
    const band = ptrBand(r.amount);
    const typ = fomcText(r.type).toLowerCase();
    const act = /^purchase/.test(typ) ? "buy" : /^sale/.test(typ) ? (/partial/.test(typ) ? "sell-partial" : "sell") : /^exchange/.test(typ) ? "exchange" : null;
    const name = fomcText(r.assetDescription);
    let f = by.get(uuid);
    if (!f) {
      f = { uuid, kind, member: efdMember(r.firstName, r.lastName, r.office),
        lname: efdTitleCase(fomcText(r.lastName)).slice(0, 60), fname: efdTitleCase(fomcText(r.firstName)).slice(0, 60),
        filed, url: EFD_BASE + "/search/view/" + kind + "/" + uuid + "/", tx: [], skipped: 0 };
      by.set(uuid, f);
    }
    if (!txDate || !band || !act || !name) { bad.push(!txDate ? "tx date" : !band ? "band" : !act ? "type" : "asset"); f.skipped++; continue; }
    const sym = fomcText(r.symbol).toUpperCase();
    const ticker = /^[A-Z][A-Z0-9.\-]{0,9}$/.test(sym) ? sym.replace("-", ".") : null;
    const atText = fomcText(r.assetType).slice(0, 40), own = fomcText(r.owner).toLowerCase();
    const cmt = fomcText(r.comment);
    f.tx.push({ owner: EFD_OWNER[own] || (own ? own.slice(0, 20) : "self"), asset: name.slice(0, 160),
      atype: EFD_ATYPE[atText.toLowerCase()] || null, atypeText: atText || null,
      ticker, act, txDate, notified: null, loAmt: band.lo, hiAmt: band.hi,
      cmt: cmt && cmt !== "--" ? cmt.slice(0, 200) : null });
  }
  return { ok: true, filings: [...by.values()], bad, rows: arr.length };
}
out.parseFmpSenate = parseFmpSenate;
out.parseEfdSearch = parseEfdSearch;
out.parseEfdPtr = parseEfdPtr;
out.efdMember = efdMember;
out.EFD_BASE = EFD_BASE;
// ===== INSIDERS: SEC Form 3/4/5 ownership documents ===============================================
// Section 16 insiders — officers, directors and 10% holders — report their own trades on Form 4
// within two business days. Unlike the congressional PTR, which discloses an AMOUNT BAND and no
// price at all, a Form 4 carries the exact share count, the exact price per share and the exact
// date. Nothing here is derived, estimated or banded: every number in this lane is a number the
// filer typed on the form.
//
// What decides whether a row means anything is the TRANSACTION CODE, not the dollar figure:
//   P  open-market purchase       <- the rare one. Someone chose to buy with their own money.
//   S  open-market sale           <- a decision too, but often a scheduled one (see the plan flag)
//   A  grant / award              <- compensation. Not a view on the price.
//   M  exercise of a derivative   <- mechanical; usually paired with an S or an F the same day
//   F  shares withheld for taxes  <- the issuer taking shares back at vest. Not a sale.
//   D  disposition to the issuer  G  gift    C  conversion    X  in-the-money exercise
// A/M/F are the bulk of the volume, which is what "routine insider flow" in the alert doctrine
// refers to. They are parsed and stored like everything else — the FILTER is the reader's, not
// the parser's — but the tab opens on P and S because those are the two that carry a decision.
const F4_CODES = {
  P: "buy", S: "sell", A: "grant", M: "exercise", F: "tax", D: "to issuer", G: "gift",
  C: "conversion", X: "exercise", J: "other", K: "swap", L: "small acq", U: "tender", W: "will", Z: "trust",
};
// The codes that represent an open-market decision by the insider — the default view of the tab.
const F4_DECISION = new Set(["P", "S"]);
// One <tag><value>x</value></tag>, tolerating the footnote-only form the schema also allows:
// <transactionPricePerShare><footnoteId id="F1"/></transactionPricePerShare> carries NO value
// because the price is explained in a footnote (a range, a weighted average). That is a real,
// common case and it must read as "no price on the form", never as zero.
function f4Val(block, tag) {
  const m = block.match(new RegExp("<" + tag + "\\b[^>]*>([\\s\\S]*?)</" + tag + ">"));
  if (!m) return null;
  const v = m[1].match(/<value>([\s\S]*?)<\/value>/);
  const raw = (v ? v[1] : m[1]).replace(/<[^>]*>/g, "").trim();
  return raw === "" ? null : raw;
}
function f4Num(block, tag) {
  const s = f4Val(block, tag);
  if (s == null) return null;
  const n = +String(s).replace(/[$,\s]/g, "");
  return Number.isFinite(n) ? n : null;
}
const f4Flag = (s) => /^(1|true|y|yes)$/i.test(String(s == null ? "" : s).trim());
// Everything between <tag> and </tag>, repeated. Written out rather than done with a lazy global
// regex because these blocks nest one level (<transactionAmounts> inside the transaction) and a
// non-greedy match to the first closing tag would cut a transaction short.
function f4Blocks(xml, tag) {
  const out = [];
  const open = new RegExp("<" + tag + "\\b[^>]*>", "g");
  let m;
  while ((m = open.exec(xml))) {
    const end = xml.indexOf("</" + tag + ">", m.index);
    if (end < 0) break;
    out.push(xml.slice(m.index + m[0].length, end));
    open.lastIndex = end;
  }
  return out;
}
// The 10b5-1 checkbox, added to Form 4 by the 2022 amendments (effective 2023). It answers the
// question that decides what a SALE means: a sale under a pre-arranged plan was scheduled months
// ago and says nothing about today, while a discretionary sale is a decision taken now.
// THREE states, never two: checked, explicitly unchecked, and ABSENT — the box did not exist on
// filings before 2023 and a filer agent may still omit the element. Absent is null, "not marked",
// and must never be rendered as "not a plan".
//
// The element's position moved between schema versions, so a document-level occurrence is also
// honoured — but ONLY when the document is unambiguous: one flag, one transaction. The first cut
// fell back to the document for every row, which on a filing whose SALE carried the flag marked
// the same insider's open-market PURCHASE as plan-scheduled — inverting the one distinction this
// field exists to make. Where the mapping is ambiguous the answer is null, not a guess.
function f4Plan(block, docFlag) {
  const m = String(block || "").match(/<aff10b5One\b[^>]*>([\s\S]*?)<\/aff10b5One>/i);
  if (m) {
    const v = m[1].match(/<value>([\s\S]*?)<\/value>/);
    const raw = ((v ? v[1] : m[1]) || "").replace(/<[^>]*>/g, "").trim();
    if (raw !== "") return f4Flag(raw) ? 1 : 0;
  }
  return docFlag == null ? null : docFlag;
}
// The document-level flag, usable only where it cannot be misattributed: exactly one occurrence
// in the file and exactly one transaction for it to belong to.
function f4DocPlan(xml, nTx) {
  const all = String(xml || "").match(/<aff10b5One\b[^>]*>[\s\S]*?<\/aff10b5One>/gi) || [];
  if (all.length !== 1 || nTx !== 1) return null;
  const v = all[0].match(/<value>([\s\S]*?)<\/value>/);
  const raw = ((v ? v[1] : all[0].replace(/<\/?aff10b5One\b[^>]*>/gi, "")) || "").replace(/<[^>]*>/g, "").trim();
  return raw === "" ? null : (f4Flag(raw) ? 1 : 0);
}
// issuerTradingSymbol, or nothing. "NONE", "N/A" and their spelling variants are what a filer
// writes when the issuer has no trading symbol at all — a non-traded fund, a private issuer, stock
// that is registered but not listed. They are PLACEHOLDERS and they are not tickers, which is
// obvious right up until one is stored: the live tab filled with rows for a company called NONE
// (2026-08-27 — Blackstone entities filing as 10% owners of non-traded funds, discovered through a
// roster name's own submissions feed). Same doctrine as the earnings feed's epsActual:0: a
// placeholder that reaches storage becomes a fact nobody can tell from a real one.
const F4_NO_SYM = new Set(["NONE", "N/A", "NA", "N.A.", "N.A", "N/A.", "NULL", "NIL", "-", "--", "---",
  "NOT APPLICABLE", "NOT LISTED", "NONE.", "NA.", "N/ A", "NONE ", "(NONE)", "[NONE]"]);
function f4Symbol(v) {
  const t = String(v == null ? "" : v).toUpperCase().replace(/\s+/g, " ").trim();
  if (!t || F4_NO_SYM.has(t)) return null;
  // A real symbol is short and made of symbol characters. Anything else is prose the filer typed
  // into the wrong box, and prose is not a ticker either.
  return /^[A-Z0-9][A-Z0-9.\-]{0,9}$/.test(t) ? t : null;
}
// Form 4 XML -> transaction rows, from BOTH of the form's tables.
//
// Table I is share transactions; Table II is derivatives — options, RSUs, convertibles. They are
// separate tables on the form because their columns mean different things, and the first cut of
// this parser read Table I only for exactly that reason: a derivative row's exercise price sits in
// an identically-shaped field to a share row's transaction price, and one column holding both is a
// number that cannot be sorted or averaged without lying.
//
// That reasoning was right about the COLUMN and wrong about the DATA. The missing half is what
// separates a decision from a payday: "CEO sold 5,191 at $258.66" reads as conviction until Table
// II of the same filing shows those shares were created that morning by exercising options struck
// at $12.04. So both tables are parsed, and the quantities are kept APART instead of the rows
// being dropped — `kind` says which table a row came from, `strike` carries the exercise price and
// `price` stays what it has always been, the price of a share transaction. A derivative row's
// price and value are null: shares x strike is a number nobody paid and nobody received.
function parseForm4(xml) {
  const s = typeof xml === "string" ? xml : "";
  if (!s || !/<ownershipDocument/i.test(s)) return { ok: false, error: "not an ownership document", tx: [] };
  const docType = (f4Val(s, "documentType") || "").trim() || null;
  const issuerB = f4Blocks(s, "issuer")[0] || "";
  const issuer = {
    cik: f4Val(issuerB, "issuerCik"),
    name: f4Val(issuerB, "issuerName"),
    tk: f4Symbol(f4Val(issuerB, "issuerTradingSymbol")),
  };
  // A joint filing carries several <reportingOwner> blocks for ONE set of transactions. The first
  // is the row's owner and the rest are counted: attributing one trade to four people would
  // quadruple the flow, and dropping them silently would hide that the filing was joint.
  const owners = f4Blocks(s, "reportingOwner").map((b) => {
    const rel = f4Blocks(b, "reportingOwnerRelationship")[0] || "";
    const roles = [];
    if (f4Flag(f4Val(rel, "isDirector"))) roles.push("director");
    if (f4Flag(f4Val(rel, "isOfficer"))) roles.push("officer");
    if (f4Flag(f4Val(rel, "isTenPercentOwner"))) roles.push("10% owner");
    if (f4Flag(f4Val(rel, "isOther"))) roles.push("other");
    return { cik: f4Val(b, "rptOwnerCik"), name: (f4Val(b, "rptOwnerName") || "").trim() || null,
      role: roles.join(" · ") || null, title: (f4Val(rel, "officerTitle") || "").trim() || null };
  }).filter((o) => o.name);
  const own0 = owners[0] || { cik: null, name: null, role: null, title: null };
  const tx = [];
  let ln = 0;
  const nonDeriv = f4Blocks(s, "nonDerivativeTransaction");
  const nonDeriv2 = f4Blocks(s, "derivativeTransaction");
  const nDeriv = nonDeriv2.length;
  const docPlan = f4DocPlan(s, nonDeriv.length + nDeriv);
  for (const b of nonDeriv) {
    const code = (f4Val(b, "transactionCode") || "").trim().toUpperCase() || null;
    const shares = f4Num(b, "transactionShares");
    const price = f4Num(b, "transactionPricePerShare");
    const ad = (f4Val(b, "transactionAcquiredDisposedCode") || "").trim().toUpperCase() || null;
    const txDate = (f4Val(b, "transactionDate") || "").slice(0, 10) || null;
    tx.push({
      ln: ln++, kind: "S", sec: f4Val(b, "securityTitle"), code, act: code ? (F4_CODES[code] || "other") : null, ad,
      shares, price,
      // Dollar value only where a price exists. A grant prices at 0 and a footnoted price is
      // absent; both would compute a $0 "value" that reads as a fact rather than as an absence.
      value: shares != null && price != null && price > 0 ? +(shares * price).toFixed(2) : null,
      txDate,
      own: f4Num(b, "sharesOwnedFollowingTransaction"),
      dir: (f4Val(b, "directOrIndirectOwnership") || "").trim().toUpperCase() || null,
      plan: f4Plan(b, docPlan),
      strike: null, expiry: null, under: null,
    });
  }
  // Table II. Same shapes, same null-honesty: a footnoted strike is absent, never zero — and a
  // strike of zero is a real thing (an RSU converts one-for-one at no cost), which is precisely why
  // absent and zero must not collapse into each other here.
  for (const b of nonDeriv2) {
    const code = (f4Val(b, "transactionCode") || "").trim().toUpperCase() || null;
    tx.push({
      ln: ln++, kind: "D", sec: f4Val(b, "securityTitle"), code, act: code ? (F4_CODES[code] || "other") : null,
      ad: (f4Val(b, "transactionAcquiredDisposedCode") || "").trim().toUpperCase() || null,
      shares: f4Num(b, "transactionShares"),
      // A derivative row has NO share price and NO dollar value, by construction rather than by
      // omission. The form's own transactionPricePerShare here is what was paid for the derivative
      // itself — nearly always zero, because it was granted — and it is not a share price, so it
      // does not go in the share-price column.
      price: null, value: null,
      txDate: (f4Val(b, "transactionDate") || "").slice(0, 10) || null,
      own: f4Num(b, "sharesOwnedFollowingTransaction"),
      dir: (f4Val(b, "directOrIndirectOwnership") || "").trim().toUpperCase() || null,
      plan: f4Plan(b, docPlan),
      strike: f4Num(b, "conversionOrExercisePrice"),
      expiry: (f4Val(b, "expirationDate") || "").slice(0, 10) || null,
      // What the derivative turns into. Usually "Common Stock" one-for-one, but not always, and a
      // ratio that is not 1:1 is the difference between a small option position and a large one.
      under: (() => {
        const t = f4Val(b, "underlyingSecurityTitle");
        const n = f4Num(b, "underlyingSecurityShares");
        return t || n != null ? ((t || "?") + (n != null ? " \u00d7 " + n : "")) : null;
      })(),
    });
  }
  return { ok: true, docType, amended: /\/A$/.test(docType || ""),
    period: (f4Val(s, "periodOfReport") || "").slice(0, 10) || null,
    issuer, owner: own0, owners, nDeriv,
    nHold: f4Blocks(s, "nonDerivativeHolding").length,
    tx };
}
// The primary document inside an accession, from EDGAR's own directory listing. The rendered
// copy (xslF345X0*/...) is the SAME xml wrapped in a stylesheet path — taking it would work by
// accident today and break the day EDGAR changes the transform, so the raw one is chosen by name.
function form4DocName(indexJson) {
  const items = indexJson && indexJson.directory && Array.isArray(indexJson.directory.item)
    ? indexJson.directory.item : [];
  const xml = items.map((i) => String((i && i.name) || ""))
    .filter((n) => /\.xml$/i.test(n) && !/^xsl/i.test(n));
  // A Form 4 accession holds exactly one ownership document. Where a filer agent ships extra xml
  // (rare, and never the primary), prefer the one whose name says what it is.
  return xml.find((n) => /form|ownership|doc4|edgar/i.test(n)) || xml[0] || null;
}
out.parseForm4 = parseForm4;
out.f4Symbol = f4Symbol;
out.form4DocName = form4DocName;
out.F4_CODES = F4_CODES;
out.F4_DECISION = F4_DECISION;

out.ccittTiff = ccittTiff;
out.ocrPtrRows = ocrPtrRows;
out.ocrCheckboxForm = ocrCheckboxForm;
out.PTR_NO_TICKER = PTR_NO_TICKER;


return out;
};
