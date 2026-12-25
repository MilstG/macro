"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const {
  parse13FInfotable,
  whale13FScale,
  whaleBook,
  whaleDelta,
  whaleNameKey,
  whaleIssuerKey,
  whaleWindow,
  whaleQOfPeriod,
  whaleSeason,
} = require("../compute");
const { HOUR, DAY, cikPad, webBodyToFile } = require("../lib/http");

const WHALE_IN_WINDOW_MS = 30 * 60 * 1000;
const WHALE_OFF_WINDOW_MS = 24 * HOUR;
const WHALE_POS_CAP = 6000;
const WHALE_TOP_N = 15;
const WHALE_KEEP_Q = 8;
const WHALE_PULL_CD = 60 * 1000;

const T13F_TOP_CAP = 500;
const T13F_TOP_SHOW = 25;
const T13F_ZIP_MS = 5 * 60 * 1000;
const T13F_ZIP_MAX = 600 * 1024 * 1024;
const T13F_POST_GRACE = 3 * DAY;
const T13F_OVERDUE = 21 * DAY;
const T13F_LIST = "https://www.sec.gov/data-research/sec-markets-data/form-13f-data-sets";
const T13F_BASES = [
  "https://www.sec.gov/files/structureddata/data/form-13f-data-sets/",
  "https://www.sec.gov/files/dera/data/form-13f-data-sets/",
];
const T13F_MON = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const HOLDS_BASIS_RANK = { cusip: 4, ticker: 3, name: 2, substring: 1 };
const holdsBasisLabel = (b, tk) =>
  b === "ticker" ? 'ticker "' + tk + '" \u2192 filed name'
    : b === "cusip" ? "exact CUSIP"
    : b === "name" ? "normalized name"
    : "filed-name substring";

const whaleEnt = (s) =>
  String(s)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'");

function whaleMoney(v) {
  if (v == null || !Number.isFinite(v)) return "\u2014";
  const a = Math.abs(v);
  const s = v < 0 ? "-" : "";
  if (a >= 1e12) return s + "$" + (a / 1e12).toFixed(2) + "T";
  if (a >= 1e9) return s + "$" + (a / 1e9).toFixed(1) + "B";
  if (a >= 1e6) return s + "$" + (a / 1e6).toFixed(1) + "M";
  if (a >= 1e3) return s + "$" + (a / 1e3).toFixed(1) + "K";
  return s + "$" + a.toFixed(0);
}

function t13fZipEntries(buf) {
  let i = buf.length - 22;
  while (i >= 0 && buf.readUInt32LE(i) !== 0x06054b50) i--;
  if (i < 0) throw new Error("ZIP: end-of-central-directory not found");
  const n = buf.readUInt16LE(i + 10);
  const cdOff = buf.readUInt32LE(i + 16);
  if (cdOff === 0xffffffff) throw new Error("ZIP64 layout — the data-set format changed, ingest needs a patch");
  const out = [];
  let p = cdOff;
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("ZIP: central directory corrupt at entry " + k);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    out.push({ name: buf.toString("utf8", p + 46, p + 46 + nlen), method, csize, usize, lho });
    p += 46 + nlen + elen + clen;
  }
  return out;
}

function t13fZipSlice(buf, e) {
  if (buf.readUInt32LE(e.lho) !== 0x04034b50) throw new Error("ZIP: local header mismatch for " + e.name);
  const nlen = buf.readUInt16LE(e.lho + 26);
  const elen = buf.readUInt16LE(e.lho + 28);
  const start = e.lho + 30 + nlen + elen;
  return buf.subarray(start, start + e.csize);
}

function zipEntryText(buf, e) {
  const raw = t13fZipSlice(buf, e);
  if (e.method === 0) return raw.toString("utf8");
  if (e.method !== 8) throw new Error("ZIP: unsupported compression method " + e.method + " on " + e.name);
  return zlib.inflateRawSync(raw, { maxOutputLength: 256 * 1024 * 1024 }).toString("utf8");
}

function t13fStreamLines(buf, e, onLine) {
  return new Promise((resolve, reject) => {
    const raw = t13fZipSlice(buf, e);
    let tail = "";
    const feed = (chunk) => {
      const s = tail + chunk.toString("utf8");
      const lines = s.split("\n");
      tail = lines.pop();
      for (const ln of lines) onLine(ln.endsWith("\r") ? ln.slice(0, -1) : ln);
    };
    if (e.method === 0) {
      try { feed(raw); if (tail) onLine(tail); resolve(); } catch (er) { reject(er); }
      return;
    }
    if (e.method !== 8) {
      reject(new Error("ZIP: unsupported compression method " + e.method + " on " + e.name));
      return;
    }
    const inf = zlib.createInflateRaw();
    inf.on("data", (c) => { try { feed(c); } catch (er) { inf.destroy(); reject(er); } });
    inf.on("end", () => { try { if (tail) onLine(tail); resolve(); } catch (er) { reject(er); } });
    inf.on("error", reject);
    inf.end(raw);
  });
}

function createWhaleLane(deps) {
  const { store, sec, webhooks, log = () => {} } = deps;

  let whaleState = { watch: [], filings: {}, unseen: {}, seasons: {} };
  let whaleVer = 0;
  let whalePrimed = false;
  let whalePolling = false;
  const whaleLastPoll = new Map();
  const whalePullAt = new Map();
  let t13fBusy = false;
  let t13fProgress = null;
  let t13fLastCheck = 0;

  const whaleBump = () => { whaleVer = Date.now(); };
  const whalePersist = () => {
    store.saveWhale({
      ts: Date.now(),
      watch: whaleState.watch,
      filings: whaleState.filings,
      unseen: whaleState.unseen,
      seasons: whaleState.seasons,
    });
  };

  const whaleQIdx = (q) => {
    const m = /^Q([1-4]) (\d{4})$/.exec(String(q || ""));
    return m ? +m[2] * 4 + (+m[1] - 1) : null;
  };

  function whalePruneFund(cik) {
    const f = whaleState.filings[cik];
    if (!f) return 0;
    const qs = Object.keys(f)
      .filter((q) => f[q] && f[q].period)
      .sort((a, b) => String(f[b].period).localeCompare(String(f[a].period)));
    let n = 0;
    for (const q of qs.slice(WHALE_KEEP_Q)) { delete f[q]; n++; }
    return n;
  }

  function whaleSeasonSyncFloor() {
    let hi = null;
    for (const cik of Object.keys(whaleState.filings)) {
      for (const q of Object.keys(whaleState.filings[cik] || {})) {
        const i = whaleQIdx(q);
        if (i != null && (hi == null || i > hi)) hi = i;
      }
    }
    return hi == null ? -Infinity : hi - WHALE_KEEP_Q + 2;
  }

  function whalePrevBook(cik, q) {
    const f = whaleState.filings[cik];
    if (!f) return null;
    const rows2 = Object.values(f)
      .filter((x) => x && x.period)
      .sort((a, b) => String(a.period).localeCompare(String(b.period)));
    const i = rows2.findIndex((x) => whaleQOfPeriod(x.period) === q);
    return i > 0 ? rows2[i - 1].book : null;
  }

  function whaleSeasonPrevAcc(cik, sq) {
    const f = whaleState.filings[cik];
    if (!f) return "";
    const seq = Object.values(f)
      .filter((x) => x && x.period)
      .sort((a, b) => String(a.period).localeCompare(String(b.period)));
    const i = seq.findIndex((x) => whaleQOfPeriod(x.period) === sq);
    return i > 0 ? seq[i - 1].acc : "";
  }

  function whaleSeasonInputs(q) {
    const funds = whaleState.watch.map((w) => {
      const f = whaleState.filings[w.cik] && whaleState.filings[w.cik][q];
      return {
        key: w.key,
        name: w.name,
        cik: +w.cik,
        cur: f ? f.book : null,
        prev: whalePrevBook(w.cik, q),
        filedAt: f ? f.filedAt : null,
      };
    });
    const filed = funds.filter((x) => x.cur);
    const accs = {};
    for (const x of filed) {
      accs[+x.cik] =
        (((whaleState.filings[x.cik] && whaleState.filings[x.cik][q]) || {}).acc || "") +
        ":" +
        whaleSeasonPrevAcc(x.cik, q);
    }
    return {
      funds,
      filed,
      accs,
      rosterSig: filed.map((x) => +x.cik).sort((a, b) => a - b).join(","),
    };
  }

  function whaleSeasonBuildQ(q, now, meta) {
    const inp = whaleSeasonInputs(q);
    if (!inp.filed.length) return { kept: true };
    const had = whaleState.seasons[q];
    const agg = whaleSeason(inp.filed.map((x) => ({ key: x.key, cik: x.cik, cur: x.cur, prev: x.prev })));
    agg.roster = inp.filed.map((x) => ({ key: x.key, cik: +x.cik }));
    agg.aggV = 2;
    whaleState.seasons[q] = {
      q,
      at: now,
      accs: inp.accs,
      rosterSig: inp.rosterSig,
      agg,
      filedN: inp.filed.length,
      watchN: whaleState.watch.length,
      missing: inp.funds.filter((x) => !x.cur).map((x) => x.key),
      amended: had ? (meta && meta.accMoved ? 1 : had.amended || 0) : 0,
      healed: meta && meta.heal ? 1 : (had && had.healed) || 0,
      healv: 2,
      closedAt:
        inp.filed.length === whaleState.watch.length
          ? Math.max(...inp.filed.map((x) => x.filedAt || 0))
          : null,
    };
    whaleBump();
    whalePersist();
    return { built: true, filedN: inp.filed.length };
  }

  function whaleSeasonSyncAll(now) {
    let n = 0;
    const floor = whaleSeasonSyncFloor();
    for (const q of Object.keys(whaleState.seasons)) {
      const sn = whaleState.seasons[q];
      if (!sn) continue;
      const qi = whaleQIdx(q);
      if (qi != null && qi < floor) continue;
      const inp = whaleSeasonInputs(q);
      if (!inp.filed.length) continue;
      const shape = !sn.agg || !Array.isArray(sn.agg.roster) || !sn.agg.roster.length || sn.agg.aggV !== 2;
      const roster = sn.rosterSig !== inp.rosterSig || sn.watchN !== whaleState.watch.length;
      const accMoved = !!sn.accs && Object.keys(inp.accs).some((k) => k in sn.accs && sn.accs[k] !== inp.accs[k]);
      const accNew = !sn.accs || Object.keys(inp.accs).some((k) => !(k in sn.accs));
      if (!shape && !roster && !accMoved && !accNew) continue;
      const r = whaleSeasonBuildQ(q, now, { accMoved, heal: shape && !accMoved && !roster });
      if (r && (r.built || r.deleted)) n++;
    }
    return n;
  }

  function hydrate() {
    whaleState = { watch: [], filings: {}, unseen: {}, seasons: {} };
    try {
      const d = store.loadWhale();
      if (d && typeof d === "object") {
        if (Array.isArray(d.watch)) whaleState.watch = d.watch.filter((w) => w && w.key && w.cik);
        if (d.filings && typeof d.filings === "object") whaleState.filings = d.filings;
        if (d.unseen && typeof d.unseen === "object") whaleState.unseen = d.unseen;
        if (d.seasons && typeof d.seasons === "object") whaleState.seasons = d.seasons;
      }
    } catch (_) {}

    let pruned = 0;
    for (const cik of Object.keys(whaleState.filings)) pruned += whalePruneFund(cik);
    if (pruned) whalePersist();

    let healed = 0;
    for (const cik of Object.keys(whaleState.filings)) {
      const byQ = whaleState.filings[cik];
      for (const q of Object.keys(byQ)) {
        const fl = byQ[q];
        if (!fl || fl.scaleChecked || !fl.book || !Array.isArray(fl.book.positions)) continue;
        const det = whale13FScale(fl.book.positions);
        if (det.mult > 1) {
          for (const pos of fl.book.positions) pos.value *= det.mult;
          fl.book.total *= det.mult;
          fl.scaled = 1;
          healed++;
        } else {
          fl.scaled = 0;
        }
        fl.scaleChecked = 1;
      }
    }
    if (healed) whalePersist();
    try { whaleSeasonSyncAll(Date.now()); } catch (_) {}
    whaleBump();
    whalePrimed = true;
  }

  function whaleKeyFor(name) {
    const base = (whaleNameKey(name).split(" ")[0] || "FUND").slice(0, 12) || "FUND";
    let k = base;
    let n = 2;
    while (whaleState.watch.some((w) => w.key === k)) k = base + n++;
    return k;
  }

  function whaleByKey(keyRaw) {
    const k = String(keyRaw || "").toUpperCase().trim();
    return whaleState.watch.find((w) => w.key === k) || null;
  }

  async function whaleSearch(qRaw) {
    const q = String(qRaw || "").trim().slice(0, 60);
    if (!q) return { ok: false, error: "usage: whale add <fund name or CIK>" };
    if (/^\d{1,10}$/.test(q)) {
      const sub = await sec.extGet("https://data.sec.gov/submissions/CIK" + cikPad(+q) + ".json", "json");
      if (!sub.ok) return { ok: false, error: "EDGAR submissions: " + sub.error };
      return { ok: true, candidates: [{ cik: +q, name: String((sub.body && sub.body.name) || "CIK " + q).slice(0, 60) }] };
    }
    const CAP = 8;
    const seen = new Set();
    const verified = [];
    const extra = [];
    const put = (arr, cik, name) => {
      if (!Number.isFinite(cik) || cik <= 0 || seen.has(cik)) return;
      seen.add(cik);
      const nm = whaleEnt(String(name || "CIK " + cik))
        .replace(/\s*\(CIK[^)]*\)\s*/i, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60);
      arr.push({ cik, name: nm || "CIK " + cik });
    };
    const atom = await sec.extGet(
      "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&company=" +
        encodeURIComponent(q) +
        "&type=13F-HR&count=10&output=atom",
      "xml"
    );
    if (atom.ok && typeof atom.body === "string") {
      const blocks = atom.body.match(/<company-info>[\s\S]*?<\/company-info>/g) || [];
      for (const b of blocks) {
        const c = b.match(/<cik>0*(\d+)<\/cik>/i);
        const n = b.match(/<conformed-name>([\s\S]*?)<\/conformed-name>/i);
        if (c) put(verified, +c[1], n ? n[1] : null);
        if (verified.length >= CAP) break;
      }
    }
    if (verified.length < CAP) {
      const ac = await sec.extGet("https://efts.sec.gov/LATEST/search-index?keysTyped=" + encodeURIComponent(q), "json");
      const hits = ac.ok && ac.body && ac.body.hits && Array.isArray(ac.body.hits.hits) ? ac.body.hits.hits : [];
      for (const h of hits) {
        if (!h) continue;
        const s = h._source || {};
        const idCik = /^0*\d+$/.test(String(h._id || "")) ? +String(h._id).replace(/^0+/, "") : null;
        const parCik = (String(s.entity || "").match(/\(CIK\s*0*(\d+)\)/i) || [])[1];
        put(extra, idCik != null ? idCik : parCik != null ? +parCik : +s.cik, s.entity || s.name);
        if (verified.length + extra.length >= CAP) break;
      }
    }
    if (!verified.length && !extra.length) {
      const r = await sec.extGet(
        "https://efts.sec.gov/LATEST/search-index?q=" + encodeURIComponent('"' + q + '"') + "&forms=13F-HR",
        "json"
      );
      const hits = r.ok && r.body && r.body.hits && Array.isArray(r.body.hits.hits) ? r.body.hits.hits : [];
      for (const h of hits) {
        const s = h && h._source;
        if (!s) continue;
        const ciks = Array.isArray(s.cik) ? s.cik : [s.cik];
        const names = Array.isArray(s.display_names) ? s.display_names : [];
        for (let i = 0; i < ciks.length; i++) {
          put(extra, +ciks[i], names[i] || names[0]);
          if (extra.length >= CAP) break;
        }
        if (extra.length >= CAP) break;
      }
    }
    const out = verified.concat(extra).slice(0, CAP);
    if (!out.length) {
      return {
        ok: false,
        error:
          "no EDGAR entity matched \u201c" +
          q +
          "\u201d \u2014 a fund's legal filer name can differ from its brand name (try a shorter prefix); a raw CIK number always works: whale add <cik>",
      };
    }
    return { ok: true, candidates: out };
  }

  function whaleAdd(cik, name, nowArg) {
    if (!Number.isFinite(+cik)) return { ok: false, error: "bad CIK" };
    if (whaleState.watch.some((w) => +w.cik === +cik)) return { ok: false, error: "already watching CIK " + cik };
    if (whaleState.watch.length >= 24) return { ok: false, error: "watchlist cap (24) reached" };
    const w = { key: whaleKeyFor(name), name: String(name || "CIK " + cik).slice(0, 60), cik: +cik, notify: 1, addedAt: Date.now() };
    whaleState.watch.push(w);
    whaleLastPoll.delete(+cik);
    whaleBump();
    whalePersist();
    whaleSeasonMaybe(nowArg || Date.now());
    whaleSeasonSyncAll(nowArg || Date.now());
    log(`whale: watching ${w.key} (${w.name}, CIK ${w.cik})`);
    return { ok: true, fund: w };
  }

  function whaleRm(keyRaw, nowArg) {
    const w = whaleByKey(keyRaw);
    if (!w) return { ok: false, error: "not watching \u201c" + String(keyRaw || "") + "\u201d" };
    whaleState.watch = whaleState.watch.filter((x) => x !== w);
    delete whaleState.unseen[w.cik];
    whaleBump();
    whalePersist();
    whaleSeasonMaybe(nowArg || Date.now());
    whaleSeasonSyncAll(nowArg || Date.now());
    return { ok: true, fund: w };
  }

  function whaleMute(keyRaw, on) {
    const w = whaleByKey(keyRaw);
    if (!w) return { ok: false, error: "not watching \u201c" + String(keyRaw || "") + "\u201d" };
    w.notify = on ? 0 : 1;
    whaleBump();
    whalePersist();
    return { ok: true, fund: w };
  }

  function whaleSeen(keyRaw) {
    const w = whaleByKey(keyRaw);
    if (!w) return { ok: false, error: "unknown fund" };
    if (whaleState.unseen[w.cik]) {
      delete whaleState.unseen[w.cik];
      whaleBump();
      whalePersist();
    }
    return { ok: true };
  }

  async function whaleIngest(w, acc, form, filedAt, period) {
    const cik = +w.cik;
    const accNo = String(acc).replace(/-/g, "");
    const idx = await sec.extGet("https://www.sec.gov/Archives/edgar/data/" + cik + "/" + accNo + "/index.json", "json");
    if (!idx.ok) return { ok: false, error: "filing index: " + idx.error };
    const items = idx.body && idx.body.directory && Array.isArray(idx.body.directory.item) ? idx.body.directory.item : [];
    const xmls = items
      .filter((it) => /\.xml$/i.test(String(it.name || "")) && !/^primary_doc\.xml$/i.test(String(it.name || "")))
      .sort((a, b) => (+b.size || 0) - (+a.size || 0));
    if (!xmls.length) return { ok: false, error: "no infotable XML in the filing folder" };
    const x = await sec.extGet("https://www.sec.gov/Archives/edgar/data/" + cik + "/" + accNo + "/" + xmls[0].name, "xml");
    if (!x.ok) return { ok: false, error: "infotable fetch: " + x.error };
    const parsed = parse13FInfotable(x.body);
    if (!parsed) return { ok: false, error: "infotable parsed to zero holdings" };
    const scale = whale13FScale(parsed.rows);
    if (scale.mult > 1) for (const r0 of parsed.rows) if (r0.value != null) r0.value *= scale.mult;
    const book = whaleBook(parsed);
    if (!book) return { ok: false, error: "book aggregation produced nothing" };
    let truncated = 0;
    if (book.positions.length > WHALE_POS_CAP) {
      truncated = book.positions.length - WHALE_POS_CAP;
      book.positions = book.positions.slice(0, WHALE_POS_CAP);
    }
    const q = whaleQOfPeriod(period) || whaleQOfPeriod(filedAt) || "?";
    const f = whaleState.filings[cik] || (whaleState.filings[cik] = {});
    const had = f[q];
    f[q] = {
      acc: String(acc),
      form: String(form),
      filedAt,
      period: period || null,
      book,
      url: "https://www.sec.gov/Archives/edgar/data/" + cik + "/" + accNo + "/",
      amended: had && had.acc !== String(acc) ? 1 : (had && had.amended) || 0,
      truncated: truncated || undefined,
      scaled: scale.mult > 1 ? 1 : 0,
      scaleChecked: 1,
    };
    whalePruneFund(cik);
    whaleBump();
    whalePersist();
    return { ok: true, q, amended: !!(had && had.acc !== String(acc)), book };
  }

  function whalePickFilings(sub) {
    const rec = sub && sub.filings && sub.filings.recent;
    if (!rec || !Array.isArray(rec.form)) return [];
    const byPeriod = new Map();
    for (let i = 0; i < rec.form.length; i++) {
      const fm = String(rec.form[i] || "");
      if (!/^13F-HR(\/A)?$/.test(fm)) continue;
      const period = String((rec.reportDate && rec.reportDate[i]) || "");
      const filedAt = Date.parse(String((rec.filingDate && rec.filingDate[i]) || "")) || 0;
      const row = { acc: String(rec.accessionNumber[i]), form: fm, filedAt, period };
      const had = byPeriod.get(period);
      if (!had || row.filedAt >= had.filedAt) byPeriod.set(period, row);
    }
    return [...byPeriod.values()].sort((a, b) => String(b.period).localeCompare(String(a.period))).slice(0, 2);
  }

  async function whalePollFund(w, now) {
    const sub = await sec.extGet("https://data.sec.gov/submissions/CIK" + cikPad(+w.cik) + ".json", "json");
    if (!sub.ok) return { ok: false, error: "EDGAR submissions: " + sub.error };
    const rows2 = whalePickFilings(sub.body);
    if (!rows2.length) return { ok: false, error: "no 13F-HR on record for this filer at EDGAR" };
    const cur = rows2[0];
    const q = whaleQOfPeriod(cur.period);
    const have = whaleState.filings[w.cik] && whaleState.filings[w.cik][q];
    const hadAny = !!(whaleState.filings[w.cik] && Object.keys(whaleState.filings[w.cik]).length);
    if (!have || have.acc !== cur.acc) {
      const r = await whaleIngest(w, cur.acc, cur.form, cur.filedAt, cur.period);
      if (r.ok && whalePrimed && hadAny && cur.filedAt > 0 && now - cur.filedAt <= 7 * DAY) {
        whaleState.unseen[w.cik] = cur.acc;
        whalePersist();
        const total = r.book.total;
        const dd = whaleDelta(r.book, whalePrevBook(w.cik, q));
        const brief =
          r.q +
          " book " +
          whaleMoney(total) +
          " \u00b7 " +
          r.book.n +
          " positions" +
          (dd.hasPrev ? " \u00b7 " + dd.lanes.opened.length + " new \u00b7 " + dd.lanes.exited.length + " exit" : "");
        if (w.notify && webhooks) {
          webhooks
            .emit(
              "13f.filed",
              {
                whale: 1,
                fund: w.key,
                name: w.name,
                cik: w.cik,
                q: r.q,
                form: cur.form,
                acc: cur.acc,
                brief,
                h: w.name + " \u2014 " + brief,
                url: whaleState.filings[w.cik][r.q].url,
                pub: cur.filedAt || now,
                amended: !!r.amended,
              },
              "13f:" + cur.acc
            )
            .catch(() => {});
        }
        log(`whale: ${w.key} filed ${cur.form} for ${r.q}${r.amended ? " (amendment supersedes)" : ""}`);
      }
    }
    if (rows2[1]) {
      const pq = whaleQOfPeriod(rows2[1].period);
      const havePrev = whaleState.filings[w.cik] && whaleState.filings[w.cik][pq];
      if (!havePrev || havePrev.acc !== rows2[1].acc) {
        await whaleIngest(w, rows2[1].acc, rows2[1].form, rows2[1].filedAt, rows2[1].period);
      }
    }
    const got = whaleState.filings[w.cik] && whaleState.filings[w.cik][q];
    return got
      ? { ok: true, ingested: !have || have.acc !== cur.acc, q, total: got.book.total, n: got.book.n }
      : { ok: false, error: "filing found but ingest failed" };
  }

  async function whalePull(keyRaw) {
    const w = whaleByKey(keyRaw);
    if (!w) return { ok: false, error: "not watching \u201c" + String(keyRaw || "") + "\u201d" };
    const now = Date.now();
    const last = whalePullAt.get(+w.cik) || 0;
    if (now - last < WHALE_PULL_CD) return { ok: false, error: "just pulled \u2014 EDGAR is checked at most once a minute per fund; try again shortly" };
    whalePullAt.set(+w.cik, now);
    whaleLastPoll.set(+w.cik, now);
    let r;
    try { r = await whalePollFund(w, now); }
    catch (e) { return { ok: false, error: "pull failed: " + (e && e.message) }; }
    whaleSeasonMaybe(now);
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || "pull produced nothing" };
    return {
      ok: true,
      key: w.key,
      q: r.q,
      total: r.total,
      n: r.n,
      ingested: !!r.ingested,
      note: r.ingested ? null : "already up to date \u2014 EDGAR's newest 13F for this filer was on file; the row is current",
    };
  }

  function whaleSeasonMaybe(now) {
    if (!whaleState.watch.length) return;
    const win = whaleWindow(now);
    const q = win.cur.q;
    const funds = whaleState.watch.map((w) => {
      const f = whaleState.filings[w.cik] && whaleState.filings[w.cik][q];
      return {
        key: w.key,
        name: w.name,
        cik: w.cik,
        cur: f ? f.book : null,
        prev: whalePrevBook(w.cik, q),
        filedAt: f ? f.filedAt : null,
        amended: f ? !!f.amended : false,
      };
    });
    const filed = funds.filter((x) => x.cur);
    if (!filed.length) return;
    const allIn = filed.length === whaleState.watch.length;
    const pastDeadline = now > win.cur.deadline + 864e5;
    if (!allIn && !pastDeadline) return;
    const had = whaleState.seasons[q];
    const accs = {};
    for (const x of funds) {
      accs[+x.cik] =
        (((whaleState.filings[x.cik] && whaleState.filings[x.cik][q]) || {}).acc || "") +
        ":" +
        whaleSeasonPrevAcc(x.cik, q);
    }
    const rosterSig = funds.map((x) => +x.cik).sort((a, b) => a - b).join(",");
    const legacy = had && !had.accs;
    const accMoved = !!(had && had.accs) && Object.keys(accs).some((k) => k in had.accs && had.accs[k] !== accs[k]);
    const rosterMoved = !had || had.rosterSig !== rosterSig;
    const shapeStale = !!(had && (!had.agg || !Array.isArray(had.agg.roster) || !had.agg.roster.length || had.agg.aggV !== 2));
    if (had && !legacy && !accMoved && !rosterMoved && !shapeStale) return;
    whaleSeasonBuildQ(q, now, { accMoved });
    log(`whale: season ${q} ${had ? "rebuilt" : "built"} (${filed.length}/${whaleState.watch.length} funds)`);
  }

  async function whaleTick(nowArg) {
    if (whalePolling) return;
    whalePolling = true;
    const now = nowArg || Date.now();
    try {
      const win = whaleWindow(now);
      const gap = win.state === "upcoming" ? WHALE_OFF_WINDOW_MS : WHALE_IN_WINDOW_MS;
      for (const w of whaleState.watch) {
        const last = whaleLastPoll.get(+w.cik) || 0;
        if (now - last < gap) continue;
        whaleLastPoll.set(+w.cik, now);
        try { await whalePollFund(w, now); }
        catch (e) { log("whale poll " + w.key + " failed: " + (e && e.message)); }
      }
      whaleSeasonMaybe(now);
      whaleSeasonSyncAll(now);
    } finally {
      whalePolling = false;
      whalePrimed = true;
    }
  }

  function holdsDir(lines) {
    const com = lines.filter((l) => !l.put);
    if (!com.length) return { dir: "na", mixed: 0 };
    let up = 0;
    let dn = 0;
    let flat = 0;
    let any = 0;
    for (const l of com) {
      const c = l.d && l.d.cls;
      if (c === "add" || c === "new") { up++; any++; }
      else if (c === "trim") { dn++; any++; }
      else if (c === "flat") { flat++; any++; }
    }
    if (!any) return { dir: "na", mixed: 0 };
    if (up && dn) return { dir: "mixed", mixed: 1 };
    if (up) return { dir: com.every((l) => l.d && l.d.cls === "new") ? "new" : "add", mixed: 0 };
    if (dn) return { dir: "trim", mixed: 0 };
    return { dir: flat ? "flat" : "na", mixed: 0 };
  }

  function t13fWindow(qi, y) {
    const sM = qi * 3 - 1;
    const eM = (sM + 2) % 12;
    const eY = sM + 2 > 11 ? y + 1 : y;
    const eD = new Date(Date.UTC(eY, eM + 1, 0)).getUTCDate();
    return {
      span: "01" + T13F_MON[sM] + y + "-" + eD + T13F_MON[eM] + eY,
      endMs: Date.UTC(eY, eM, eD, 23, 59, 59),
    };
  }

  function t13fSeasonQuarter(now) {
    const d = new Date(now);
    let y = d.getUTCFullYear();
    let qi = Math.floor(d.getUTCMonth() / 3) + 1;
    for (let i = 0; i < 8; i++) {
      if (now >= t13fWindow(qi, y).endMs + T13F_POST_GRACE) return "Q" + qi + " " + y;
      qi--;
      if (qi === 0) { qi = 4; y--; }
    }
    return "Q" + qi + " " + y;
  }

  function t13fPeriodOf(q) {
    const m = String(q).match(/^Q([1-4]) (\d{4})$/);
    if (!m) return null;
    const ends = ["03-31", "06-30", "09-30", "12-31"];
    return m[2] + "-" + ends[+m[1] - 1];
  }

  function t13fZipUrls(q) {
    const m = String(q).match(/^Q([1-4]) (\d{4})$/);
    if (!m) return [];
    const f = t13fWindow(+m[1], +m[2]).span + "_form13f.zip";
    return T13F_BASES.map((b) => b + f);
  }

  async function t13fListedUrl(q) {
    const m = String(q).match(/^Q([1-4]) (\d{4})$/);
    if (!m) return null;
    const r = await sec.extGet(T13F_LIST, "xml", { accept: "text/html" });
    if (!r.ok) return null;
    const f = t13fWindow(+m[1], +m[2]).span + "_form13f.zip";
    const href = (String(r.body).match(/href="([^"]+)"/g) || [])
      .map((h) => h.slice(6, -1))
      .find((h) => h.endsWith("/" + f));
    return href ? new URL(href, T13F_LIST).href : null;
  }

  const t13fCols = (header) => {
    const m = {};
    header.split("\t").forEach((h, i) => { m[h.trim().toUpperCase()] = i; });
    return m;
  };

  async function whale13fIngest(qArg) {
    if (t13fBusy) return { ok: false, error: "an ingest is already running" };
    if (!store.t13fReady()) return { ok: false, error: "sqlite unavailable in this runtime" };
    const q = String(qArg || t13fSeasonQuarter(Date.now()));
    const period = t13fPeriodOf(q);
    if (!period) return { ok: false, error: "bad quarter \u201c" + q + "\u201d \u2014 expected like Q2 2026" };
    t13fBusy = true;
    t13fProgress = { q, stage: "download", rows: 0 };
    const done = (r) => { t13fBusy = false; t13fProgress = null; return r; };
    try {
      let zipBuf = null;
      const tried = [];
      const tmpZip = path.join(os.tmpdir(), "t13f-" + q.replace(/\s+/g, "") + ".zip");
      const urls = t13fZipUrls(q);
      let listingAsked = false;
      for (let ui = 0; ui < urls.length; ui++) {
        const url = urls[ui];
        try {
          const res = await sec.extFetch(url, { headers: { "user-agent": sec.userAgent }, signal: AbortSignal.timeout(T13F_ZIP_MS) });
          if (!res || !res.ok) { tried.push(url + " -> HTTP " + (res ? res.status : "no response")); continue; }
          if (res.body && typeof res.body.getReader === "function") {
            await webBodyToFile(res.body, tmpZip, T13F_ZIP_MAX);
            zipBuf = await fs.promises.readFile(tmpZip);
            await fs.promises.unlink(tmpZip).catch(() => {});
          } else {
            zipBuf = Buffer.from(await res.arrayBuffer());
          }
          break;
        } catch (e) {
          tried.push(url + " -> " + String(e && e.message).slice(0, 60));
          try { fs.unlinkSync(tmpZip); } catch (_) {}
        } finally {
          if (!zipBuf && ui === urls.length - 1 && !listingAsked) {
            listingAsked = true;
            const listed = await t13fListedUrl(q).catch(() => null);
            if (listed && !urls.includes(listed)) urls.push(listed);
          }
        }
      }
      if (!zipBuf) return done({ ok: false, notYet: 1, tried, error: q + " not downloaded (" + tried.join("; ") + ")" });
      const entries = t13fZipEntries(zipBuf);
      const find = (nm) => entries.find((e) => e.name.toUpperCase().endsWith(nm));
      const eInfo = find("INFOTABLE.TSV");
      const eSub = find("SUBMISSION.TSV");
      const eCov = find("COVERPAGE.TSV");
      if (!eInfo || !eSub) return done({ ok: false, error: "data-set layout changed: INFOTABLE.tsv or SUBMISSION.tsv missing" });

      t13fProgress.stage = "submissions";
      const subs = new Map();
      let subCols = null;
      await t13fStreamLines(zipBuf, eSub, (ln) => {
        if (!subCols) { subCols = t13fCols(ln); return; }
        const c = ln.split("\t");
        const acc = c[subCols.ACCESSION_NUMBER];
        const cik = +c[subCols.CIK];
        const per = String(c[subCols.PERIODOFREPORT] || "");
        const typ = String(c[subCols.SUBMISSIONTYPE] || "");
        if (!acc || !Number.isFinite(cik)) return;
        const iso = /^\d{4}-\d{2}-\d{2}$/.test(per)
          ? per
          : (() => {
              const m = per.match(/^(\d{2})-([A-Z]{3})-(\d{4})$/i);
              if (!m) return per;
              const mo = { JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06", JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12" }[m[2].toUpperCase()];
              return mo ? m[3] + "-" + mo + "-" + m[1] : per;
            })();
        subs.set(acc, { cik, period: iso, typ });
      });

      const chosen = new Map();
      for (const [acc, s] of subs) {
        if (s.period !== period) continue;
        const k = s.cik + "|" + s.period;
        const had = chosen.get(k);
        if (!had) { chosen.set(k, acc); continue; }
        const hadA = /\/A$/.test((subs.get(had) || {}).typ || "");
        const isA = /\/A$/.test(s.typ);
        if ((isA && !hadA) || (isA === hadA && acc > had)) chosen.set(k, acc);
      }
      const chosenAccs = new Map();
      for (const [k, acc] of chosen) chosenAccs.set(acc, +k.split("|")[0]);

      const names = new Map();
      if (eCov) {
        let cc = null;
        await t13fStreamLines(zipBuf, eCov, (ln) => {
          if (!cc) { cc = t13fCols(ln); return; }
          const c = ln.split("\t");
          const acc = c[cc.ACCESSION_NUMBER];
          const cik = chosenAccs.get(acc);
          if (cik != null && cc.FILINGMANAGER_NAME != null) names.set(cik, c[cc.FILINGMANAGER_NAME]);
        });
      }

      t13fProgress.stage = "infotable";
      if (!store.t13fIngestStart()) return done({ ok: false, error: "staging init failed" });
      const RES_N = 48;
      const reservoirs = new Map();
      let batch = [];
      let total = 0;
      let ic = null;
      const flush = () => { if (batch.length) { store.t13fStageRows(batch); batch = []; } };
      await t13fStreamLines(zipBuf, eInfo, (ln) => {
        if (!ic) { ic = t13fCols(ln); return; }
        const c = ln.split("\t");
        const acc = c[ic.ACCESSION_NUMBER];
        if (!chosenAccs.has(acc)) return;
        const cusip = String(c[ic.CUSIP] || "").replace(/\s+/g, "").toUpperCase();
        const value = +c[ic.VALUE];
        const shares = +c[ic.SSHPRNAMT];
        if (cusip.length !== 9 || !Number.isFinite(value)) return;
        const sh = String(c[ic.SSHPRNAMTTYPE] || "").trim().toUpperCase() === "SH" ? 1 : 0;
        const put = String(ic.PUTCALL != null ? c[ic.PUTCALL] || "" : "").trim() ? 1 : 0;
        batch.push({ acc, cusip, value, shares: Number.isFinite(shares) ? shares : null, sh, put });
        if (sh && !put && value > 0 && shares > 0) {
          let rv = reservoirs.get(acc);
          if (!rv) { rv = []; reservoirs.set(acc, rv); }
          if (rv.length < RES_N) rv.push({ value, shares });
        }
        total++;
        t13fProgress.rows = total;
        if (batch.length >= 4000) flush();
      });
      flush();
      if (!total) return done({ ok: false, error: "INFOTABLE parsed to zero rows for " + q });
      const mults = new Map();
      for (const acc of chosenAccs.keys()) mults.set(acc, whale13FScale(reservoirs.get(acc) || []).mult);
      t13fProgress.stage = "finalize";
      store.t13fStageMeta(mults, names, chosenAccs);
      const fin = store.t13fFinalizeAsync
        ? await store.t13fFinalizeAsync(q, T13F_TOP_CAP)
        : store.t13fFinalize(q, T13F_TOP_CAP);
      if (!fin.ok) return done({ ok: false, error: "finalize: " + fin.error });
      store.t13fMetaSet("ingested:" + q, String(Date.now()));
      store.t13fMetaSet("cap", String(T13F_TOP_CAP));
      whaleBump();
      const scaled = [...mults.values()].filter((m) => m > 1).length;
      log(`whale13f: ${q} ingested — ${chosenAccs.size} filers / ${total} rows`);
      return done({ ok: true, q, filers: chosenAccs.size, rows: total, scaled });
    } catch (e) {
      return done({ ok: false, error: String(e && e.message).slice(0, 200) });
    } finally {
      t13fBusy = false;
      t13fProgress = null;
    }
  }

  async function whale13fTick(nowArg) {
    const now = nowArg || Date.now();
    if (now - t13fLastCheck < 12 * HOUR) return;
    t13fLastCheck = now;
    if (!store.t13fReady()) return;
    const q = t13fSeasonQuarter(now);
    if (store.t13fMeta("ingested:" + q)) return;
    if (!t13fPeriodOf(q)) return;
    const r = await whale13fIngest(q).catch((e) => ({ ok: false, error: String(e && e.message) }));
    const m = q.match(/^Q([1-4]) (\d{4})$/);
    if (r && !r.ok && m && now >= t13fWindow(+m[1], +m[2]).endMs + T13F_OVERDUE) {
      log(`whale13f: ${q} OVERDUE — ${r.error}`);
    }
  }

  function t13fStatus() {
    const qs = store.t13fQuarters();
    return {
      ready: store.t13fReady(),
      quarters: qs,
      busy: t13fBusy,
      progress: t13fProgress,
      cap: +(store.t13fMeta("cap")) || T13F_TOP_CAP,
    };
  }

  function getWhale(nowArg) {
    const now = nowArg || Date.now();
    const win = whaleWindow(now);
    const watch = whaleState.watch.map((w) => {
      const f = whaleState.filings[w.cik] || {};
      const rows2 = Object.values(f)
        .filter((x) => x && x.period)
        .sort((a, b) => String(b.period).localeCompare(String(a.period)));
      const cur = rows2[0] || null;
      const prev = rows2[1] || null;
      const top = (cur && cur.book.positions[0]) || null;
      return {
        key: w.key,
        name: w.name,
        cik: w.cik,
        notify: w.notify ? 1 : 0,
        q: cur ? whaleQOfPeriod(cur.period) : null,
        form: cur ? cur.form : null,
        filedAt: cur ? cur.filedAt : null,
        amended: cur ? !!cur.amended : false,
        total: cur ? cur.book.total : null,
        n: cur ? cur.book.n : null,
        scaled: cur ? (cur.scaled ? 1 : 0) : 0,
        dPct: cur && prev && prev.book.total > 0 ? (cur.book.total / prev.book.total - 1) * 100 : null,
        top: top ? { name: top.name, pct: top.pct } : null,
        unseen: whaleState.unseen[w.cik] ? 1 : 0,
      };
    });
    const seasons = Object.keys(whaleState.seasons).sort((a, b) => (whaleState.seasons[b].at || 0) - (whaleState.seasons[a].at || 0));
    return {
      ts: now,
      dataTs: whaleVer,
      window: win,
      watch,
      unseenAny: watch.some((x) => x.unseen) ? 1 : 0,
      seasonQ: seasons.length ? seasons[0] : null,
      seasonList: seasons,
      seasonAt: seasons.length ? whaleState.seasons[seasons[0]].at || 0 : null,
    };
  }

  async function getWhaleFund(keyRaw, full) {
    const w = whaleByKey(keyRaw);
    if (!w) return { ok: false, error: "not watching \u201c" + String(keyRaw || "") + "\u201d \u2014 say whale for the list" };
    const f = whaleState.filings[w.cik] || {};
    const rows2 = Object.values(f)
      .filter((x) => x && x.period)
      .sort((a, b) => String(b.period).localeCompare(String(a.period)));
    const cur = rows2[0];
    if (!cur) return { ok: false, error: w.key + " has no ingested 13F yet \u2014 first poll lands within the half hour" };
    const q = whaleQOfPeriod(cur.period);
    const prev = whalePrevBook(w.cik, q);
    const dd = whaleDelta(cur.book, prev);
    const tmap = await sec.whaleTickerMap().catch(() => null);
    const lim = full ? cur.book.positions.length : WHALE_TOP_N;
    const positions = dd.rows.slice(0, lim).map((p) => ({
      name: p.name,
      cusip: p.cusip,
      put: p.put,
      cls: p.cls,
      value: p.value,
      shares: p.shares,
      pct: p.pct,
      d: p.d,
      tk: sec.whaleTickerOf(p.name, tmap),
    }));
    const lane = (l) =>
      l.slice(0, 8).map((p) => ({
        name: p.name,
        put: p.put,
        dVal: p.dVal != null ? p.dVal : p.prevVal != null ? -p.prevVal : null,
        dSh: p.dSh != null ? p.dSh : null,
        prevVal: p.prevVal,
        tk: sec.whaleTickerOf(p.name, tmap),
      }));
    return {
      ok: true,
      key: w.key,
      name: w.name,
      cik: w.cik,
      q,
      form: cur.form,
      filedAt: cur.filedAt,
      period: cur.period,
      ageDays: cur.filedAt ? Math.round((Date.now() - cur.filedAt) / 864e5) : null,
      amended: !!cur.amended,
      truncated: cur.truncated || 0,
      url: cur.url,
      scaled: cur.scaled ? 1 : 0,
      total: cur.book.total,
      n: cur.book.n,
      nRaw: cur.book.nRaw,
      prevTotal: prev ? prev.total : null,
      hasPrev: dd.hasPrev,
      lanes: { opened: lane(dd.lanes.opened), added: lane(dd.lanes.added), trimmed: lane(dd.lanes.trimmed), exited: lane(dd.lanes.exited) },
      flows: dd.flows,
      positions,
      shown: positions.length,
    };
  }

  async function getWhaleHolds(qRaw) {
    const q = String(qRaw || "").trim();
    if (!q) return { ok: false, error: "usage: whale who <ticker, name fragment, or CUSIP>" };
    const QU = q.toUpperCase();
    const qKey = whaleNameKey(q);
    const isCusip = /^[A-Z0-9]{9}$/.test(QU);
    let tkKey = null;
    let tk = null;
    try {
      const maps = await sec.ensureCikMaps();
      if (maps && maps.co.has(QU)) {
        tk = QU;
        tkKey = whaleNameKey((maps.co.get(QU) || {}).name || "");
      }
    } catch (_) {}
    const subOk = q.length >= 3;
    const match = (p) => {
      if (isCusip && p.cusip === QU) return "cusip";
      const nk = whaleNameKey(p.name);
      if (tkKey && nk === tkKey) return "ticker";
      if (qKey && nk === qKey) return "name";
      if (subOk && String(p.name).toUpperCase().includes(QU)) return "substring";
      return null;
    };
    const iss = new Map();
    const bucket = (p, m) => {
      const ik = whaleIssuerKey(p.cusip, p.name) || "N:" + String(p.name || "").toUpperCase();
      let b = iss.get(ik);
      if (!b) { b = { key: ik, names: new Map(), basis: null, tkHit: 0 }; iss.set(ik, b); }
      if (!b.basis || HOLDS_BASIS_RANK[m] > HOLDS_BASIS_RANK[b.basis]) b.basis = m;
      if (m === "ticker") b.tkHit = 1;
      b.names.set(p.name, (b.names.get(p.name) || 0) + 1);
      return b;
    };
    const perFund = [];
    const noBook = [];
    let nPositions = 0;
    let nBooks = 0;
    for (const w of whaleState.watch) {
      const byQ = whaleState.filings[w.cik] || {};
      const rows2 = Object.values(byQ)
        .filter((x) => x && x.period)
        .sort((a, b) => String(b.period).localeCompare(String(a.period)));
      const cur = rows2[0];
      if (!cur) { noBook.push(w.key); continue; }
      nBooks++;
      nPositions += cur.book.n;
      const dd = whaleDelta(cur.book, whalePrevBook(w.cik, whaleQOfPeriod(cur.period)));
      const byIss = new Map();
      const slot = (bk) => { let e = byIss.get(bk); if (!e) { e = { lines: [], exited: [] }; byIss.set(bk, e); } return e; };
      for (let i = 0; i < dd.rows.length; i++) {
        const p = dd.rows[i];
        const m = match(p);
        if (!m) continue;
        slot(bucket(p, m).key).lines.push({
          put: p.put, cusip: p.cusip, cls: p.cls || null,
          value: p.value, shares: p.shares, pct: p.pct, rank: i + 1, d: p.d,
        });
      }
      for (const x of dd.lanes.exited) {
        const m = match(x);
        if (!m) continue;
        slot(bucket(x, m).key).exited.push({ put: x.put, prevVal: x.prevVal, cusip: x.cusip });
      }
      perFund.push({ key: w.key, name: w.name, q: whaleQOfPeriod(cur.period), byIss });
    }
    const issuers = [];
    for (const b of iss.values()) {
      const fl = [];
      const notHeld = [];
      for (const pf of perFund) {
        const e = pf.byIss.get(b.key);
        if (!e || (!e.lines.length && !e.exited.length)) { notHeld.push(pf.key); continue; }
        fl.push({ key: pf.key, name: pf.name, q: pf.q, held: e.lines.length ? 1 : 0, lines: e.lines, exited: e.exited, dir: null, mixed: 0 });
      }
      let common = 0;
      let optNotional = 0;
      let adding = 0;
      let cutting = 0;
      let flat = 0;
      for (const f of fl) {
        for (const l of f.lines) { if (l.put) optNotional += l.value || 0; else common += l.value || 0; }
        if (f.held) { const d = holdsDir(f.lines); f.dir = d.dir; f.mixed = d.mixed; }
        else f.dir = f.exited.some((x) => !x.put) ? "exit" : "na";
        if (f.dir === "add" || f.dir === "new") adding++;
        else if (f.dir === "trim" || f.dir === "exit") cutting++;
        else if (f.dir === "flat") flat++;
      }
      const val = (f) => f.lines.reduce((s, l) => s + (l.value || 0), 0);
      fl.sort((a, c) => val(c) - val(a));
      let name = null;
      let best = -1;
      for (const [n, c] of b.names) if (c > best || (c === best && n.length > String(name).length)) { name = n; best = c; }
      issuers.push({
        key: b.key, name, tk: b.tkHit ? tk : null, basis: b.basis,
        basisLabel: holdsBasisLabel(b.basis, tk), funds: fl, notHeld,
        held: fl.filter((f) => f.held).length, combined: common + optNotional,
        common, optNotional, adding, cutting, flat,
      });
    }
    if (!issuers.length) {
      const miss = {
        ok: false, miss: 1, q, nBooks, nPositions, noBook,
        error: "no tracked fund's latest 13F contains \u201c" + q + "\u201d \u2014 searched " + nBooks + " book(s), " + nPositions + " positions.",
      };
      try {
        const qs = store.t13fQuarters();
        if (qs.length && isCusip) {
          const a = store.t13fAgg(qs[0], QU);
          if (a) {
            const rows3 = store.t13fTop(qs[0], QU, T13F_TOP_SHOW);
            const prevQ = qs[1] || null;
            const watchByCik = new Map(whaleState.watch.map((w) => [+w.cik, w.key]));
            let anyPrev = false;
            const list = rows3.map((r) => {
              const prev = prevQ ? store.t13fHolderRow(prevQ, QU, r.cik) : null;
              if (prev) anyPrev = true;
              return {
                rank: r.rk, cik: r.cik, name: r.name, value: r.value, shares: r.shares,
                dSh: prev && prev.shares != null && r.shares != null ? r.shares - prev.shares : null,
                isNew: prevQ && !prev ? 1 : 0, tracked: watchByCik.get(+r.cik) || null,
              };
            });
            miss.ok = true; miss.missButTop = 1; miss.name = QU; miss.funds = []; miss.notHeld = whaleState.watch.map((w) => w.key);
            miss.held = 0; miss.adding = 0; miss.cutting = 0; miss.flat = 0; miss.combined = 0; miss.common = 0; miss.optNotional = 0;
            miss.watchN = whaleState.watch.length; miss.issuers = []; miss.basis = "exact CUSIP (market-wide index; no tracked fund holds it)";
            miss.top = { q: qs[0], prevQ, cusip: QU, nFilers: a.nFilers, totVal: a.totVal, rows: list, otherCusips: 0, allNew: prevQ && rows3.length && !anyPrev ? 1 : 0, cap: +(store.t13fMeta("cap")) || T13F_TOP_CAP };
          }
        }
        const t13fS0 = t13fStatus();
        miss.topMeta = { ready: !!(t13fS0.ready && t13fS0.quarters.length), quarters: t13fS0.quarters, busy: t13fS0.busy };
      } catch (_) {}
      return miss;
    }
    issuers.sort((a, c) => HOLDS_BASIS_RANK[c.basis] - HOLDS_BASIS_RANK[a.basis] || c.combined - a.combined);
    const P = issuers[0];
    let top = null;
    try {
      const qs = store.t13fQuarters();
      if (qs.length) {
        const matched = new Set();
        for (const f of P.funds) {
          for (const l of f.lines) if (l.cusip) matched.add(l.cusip);
          for (const x of f.exited) if (x.cusip) matched.add(x.cusip);
        }
        if (isCusip) matched.add(QU);
        let best = null;
        for (const cu of matched) {
          const a = store.t13fAgg(qs[0], cu);
          if (a && (!best || a.totVal > best.a.totVal)) best = { cu, a };
        }
        if (best) {
          const rows3 = store.t13fTop(qs[0], best.cu, T13F_TOP_SHOW);
          const prevQ = qs[1] || null;
          const watchByCik = new Map(whaleState.watch.map((w) => [+w.cik, w.key]));
          let anyPrev = false;
          const list = rows3.map((r) => {
            const prev = prevQ ? store.t13fHolderRow(prevQ, best.cu, r.cik) : null;
            if (prev) anyPrev = true;
            return {
              rank: r.rk, cik: r.cik, name: r.name, value: r.value, shares: r.shares,
              dSh: prev && prev.shares != null && r.shares != null ? r.shares - prev.shares : null,
              isNew: prevQ && !prev ? 1 : 0, tracked: watchByCik.get(+r.cik) || null,
            };
          });
          top = {
            q: qs[0], prevQ, cusip: best.cu, nFilers: best.a.nFilers, totVal: best.a.totVal,
            rows: list, otherCusips: Math.max(0, matched.size - 1),
            allNew: prevQ && rows3.length && !anyPrev ? 1 : 0,
            cap: +(store.t13fMeta("cap")) || T13F_TOP_CAP,
          };
        }
      }
    } catch (_) {}
    const t13fS = t13fStatus();
    return {
      ok: true, q, issuers, watchN: whaleState.watch.length, noBook,
      name: P.name, tk: P.tk, basis: P.basisLabel, funds: P.funds, notHeld: P.notHeld,
      combined: P.combined, common: P.common, optNotional: P.optNotional,
      held: P.held, adding: P.adding, cutting: P.cutting, flat: P.flat,
      top, topMeta: { ready: !!(t13fS.ready && t13fS.quarters.length), quarters: t13fS.quarters, busy: t13fS.busy },
    };
  }

  async function getWhaleSeasonQ(qRaw) {
    const q = String(qRaw || "").trim() || getWhale().seasonQ || "";
    const s = Object.hasOwn(whaleState.seasons, q) ? whaleState.seasons[q] : null;
    if (!s) return { ok: false, error: q ? "no season build for " + q : "no season built yet \u2014 it lands when the watched funds file" };
    const tmap = await sec.whaleTickerMap().catch(() => null);
    const tag = (rows3) => rows3.map((r) => Object.assign({}, r, { tk: sec.whaleTickerOf(r.name, tmap) }));
    const watchedCik = new Set(whaleState.watch.map((w) => +w.cik));
    const roster = (s.agg.roster || []).map((r) => Object.assign({}, r, { dropped: r.cik != null && !watchedCik.has(+r.cik) ? 1 : 0 }));
    const dropped = roster.filter((r) => r.dropped).map((r) => r.key);
    return {
      ok: true, q: s.q, at: s.at, filedN: s.filedN, watchN: s.watchN, missing: s.missing,
      amended: !!s.amended, healed: s.healed ? 1 : 0, closedAt: s.closedAt,
      stale: dropped.length ? { dropped, watchN: whaleState.watch.length } : null,
      agg: {
        bought: tag(s.agg.bought), sold: tag(s.agg.sold), opens: tag(s.agg.opens),
        exits: tag(s.agg.exits), crowd: tag(s.agg.crowd), roster, nFunds: s.agg.nFunds,
      },
    };
  }

  function smartMoneyWhales(ticker, companyName) {
    if (!whaleState.watch.length) return null;
    const tkU = String(ticker || "").toUpperCase();
    const maps = sec.getCikMaps();
    const tkName = maps && maps.co && maps.co.has(tkU) ? whaleNameKey((maps.co.get(tkU) || {}).name || "") : null;
    const qKey = whaleNameKey(companyName || tkU);
    let holders = 0, added = 0, trimmed = 0, initiated = 0, exited = 0;
    for (const w of whaleState.watch) {
      const byQ = whaleState.filings[w.cik] || {};
      const qs = Object.values(byQ)
        .filter((x) => x && x.period && x.book)
        .sort((a, b) => String(b.period).localeCompare(String(a.period)));
      const cur = qs[0];
      if (!cur) continue;
      const dd = whaleDelta(cur.book, whalePrevBook(w.cik, whaleQOfPeriod(cur.period)));
      const hit = (p) => {
        if (!p || p.put) return false;
        const nk = whaleNameKey(p.name);
        return (tkName && nk === tkName) || (qKey && qKey.length >= 4 && nk === qKey);
      };
      const row = (dd.rows || []).find(hit);
      if (row) {
        holders++;
        const cls = row.d && (row.d.cls || row.d.k);
        if (cls === "new") initiated++;
        else if (cls === "add") added++;
        else if (cls === "trim") trimmed++;
      } else if ((dd.lanes && dd.lanes.exited || []).some(hit)) {
        exited++;
      }
    }
    return holders || exited ? { trackedFunds: whaleState.watch.length, holders, initiated, added, trimmed, exited } : null;
  }

  hydrate();

  return {
    hydrate,
    getWhale,
    getWhaleStamp: () => whaleVer,
    getWhaleFund,
    getWhaleHolds,
    getWhaleSeasonQ,
    whaleSearch,
    whaleAdd,
    whaleRm,
    whaleMute,
    whaleSeen,
    whalePull,
    whaleTick,
    whale13fIngest,
    whale13fTick,
    t13fStatus,
    smartMoneyWhales,
    isBusy: () => whalePolling || t13fBusy,
  };
}

module.exports = {
  createWhaleLane,
  t13fZipEntries,
  t13fZipSlice,
  zipEntryText,
};
