"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  pdfObjects,
  pdfTextRuns,
  pdfImages,
  ptrRows,
  parsePtr,
  PTR_TICKERABLE,
  ccittTiff,
  ocrPtrRows,
  parseEfdSearch,
  parseEfdPtr,
  parseFmpSenate,
  whaleNameKey,
} = require("../compute");
const { HOUR, DAY, sleep, webBodyBuf, webBodyText, webBodyToFile } = require("../lib/http");
const { t13fZipEntries, zipEntryText } = require("./whale");
const jobgate = require("../lib/jobgate");
const { runOcrPages } = require("../workers/ocr-worker");

const HOUSE_DISC = "https://disclosures-clerk.house.gov/public_disc/";
const HOUSE_TYPE = { P: "ptr", O: "annual", A: "amendment", C: "candidate", T: "termination", X: "extension" };
const HOUSE_ZIP_MS = 120 * 1000;
const HOUSE_ZIP_MAX = 150 * 1024 * 1024;
const CONGRESS_PARSE_CAP = 150;
const CONGRESS_PARSE_CONC = 3;
const OCR_PAGE_CAP = 8;
const OCR_DOC_CAP = 20;
const CONGRESS_ALERT_MAX_AGE = 10 * DAY;

const MON3 = {
  JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
  JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
};

const CONGRESS_TAIL = /\s*(?:-|\u2013|\u2014)?\s*(?:class\s+[a-z]\b|common\s+stock|common\s+shares?|ordinary\s+shares?|capital\s+stock|depositary\s+(?:shares?|receipts?)|american\s+depositary\s+(?:shares?|receipts?)|adr|ads|units?|common|capital|stock|shares?|inc\.?|corp\.?|company)\s*$/i;
const CONGRESS_GENERIC = new Set([
  "HOLDINGS", "HOLDING", "GROUP", "CORPORATION", "CORP", "COMPANY",
  "CO", "INCORPORATED", "INC", "TECHNOLOGIES", "TECHNOLOGY", "INTERNATIONAL", "INDUSTRIES",
  "PARTNERS", "ENTERPRISES", "SYSTEMS", "SOLUTIONS", "LIMITED", "LTD", "PLC", "NV", "SA", "AG",
  "CLASS", "COMMON", "STOCK", "SHARES", "ORDINARY", "CAPITAL", "AMERICAN", "DEPOSITARY",
]);
const CONGRESS_CLASS = new Map([
  ["ALPHABET A", "GOOGL"], ["ALPHABET C", "GOOG"],
  ["FOX A", "FOXA"], ["FOX B", "FOX"],
  ["NEWS A", "NWSA"], ["NEWS B", "NWS"],
  ["BERKSHIRE HATHAWAY A", "BRK-A"], ["BERKSHIRE HATHAWAY B", "BRK-B"],
  ["UNDER ARMOUR A", "UAA"], ["UNDER ARMOUR C", "UA"],
  ["ZILLOW A", "ZG"], ["ZILLOW C", "Z"],
]);

const SENATE = "https://efdsearch.senate.gov";
const SENATE_EVERY = 6 * HOUR;
const SENATE_DOC_CAP = 40;
const SENATE_PAGE = 100;
const SENATE_PAGES_MAX = 5;
const SENATE_BACK_DAYS = 120;
const SENATE_BODY_MAX = 4 * 1024 * 1024;
const FMP_SENATE = "https://financialmodelingprep.com/stable/senate-latest";
const FMP_PERM_MS = 24 * HOUR;

function houseIndexUrls(y) {
  const yr = String(y);
  return [
    HOUSE_DISC + "financial-pdfs/" + yr + "FD.zip",
    HOUSE_DISC + "financial-pdfs/" + yr + "/" + yr + "FD.zip",
    HOUSE_DISC + "financial-disclosure/" + yr + "FD.zip",
  ];
}

const housePtrUrl = (y, docId) => HOUSE_DISC + "ptr-pdfs/" + y + "/" + docId + ".pdf";

function houseDate(v) {
  const t = String(v || "").trim();
  if (!t) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  let m = t.match(/^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$/);
  if (m) return m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0");
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
  if (m) {
    const y = m[3].length === 2 ? (+m[3] > 70 ? "19" : "20") + m[3] : m[3];
    return y + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0");
  }
  m = t.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[A-Za-z]*[-\s](\d{4})$/);
  if (m && MON3[m[2].toUpperCase()]) return m[3] + "-" + MON3[m[2].toUpperCase()] + "-" + m[1].padStart(2, "0");
  m = t.match(/^([A-Za-z]{3})[A-Za-z]*\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m && MON3[m[1].toUpperCase()]) return m[3] + "-" + MON3[m[1].toUpperCase()] + "-" + m[2].padStart(2, "0");
  return "";
}

function parseHouseIndex(text, yearHint) {
  const rows = [];
  const seen = new Set();
  const badDates = [];
  const push = (f) => {
    const docId = String(f.DocID || "").trim();
    if (!docId) return;
    const id = "H:" + docId;
    if (seen.has(id)) return;
    seen.add(id);
    const code = String(f.FilingType || "").trim().toUpperCase();
    const type = HOUSE_TYPE[code] || "other";
    const sd = String(f.StateDst || "").trim().toUpperCase();
    const last = String(f.Last || "").trim();
    const first = String(f.First || "").trim();
    const suffix = String(f.Suffix || "").trim();
    const yr = +String(f.Year || yearHint || "").trim() || (yearHint | 0);
    const iso = houseDate(f.FilingDate);
    if (!iso && badDates.length < 5) badDates.push(String(f.FilingDate == null ? "(absent)" : f.FilingDate).slice(0, 40));
    rows.push({
      id, chamber: "H", docId, yr,
      member: (last + (first ? ", " + first : "") + (suffix ? " " + suffix : "")).trim(),
      lname: last, fname: first, suffix,
      state: sd.slice(0, 2), dist: sd.slice(2),
      type, typeRaw: code, filed: iso,
      url: type === "ptr" ? housePtrUrl(yr, docId) : null,
      amends: null,
      parsed: type === "ptr" ? 0 : null,
      nTx: null,
    });
  };
  const blocks = [...text.matchAll(/<Member>([\s\S]*?)<\/Member>/gi)];
  if (blocks.length) {
    for (const b of blocks) {
      const f = {};
      for (const m of b[1].matchAll(/<([A-Za-z_][\w.-]*)>([\s\S]*?)<\/\1>/g)) f[m[1]] = m[2];
      push(f);
    }
    return { rows, badDates };
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length > 1 && lines[0].includes("\t")) {
    const cols = lines[0].split("\t").map((h) => h.trim());
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i].split("\t");
      const f = {};
      cols.forEach((h, j) => { f[h] = c[j]; });
      push(f);
    }
  }
  return { rows, badDates };
}

function congressAssetName(asset) {
  let t = String(asset || "").replace(/\([^)]*\)/g, " ").replace(/\[[A-Z]{2}\]/g, " ").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 5 && CONGRESS_TAIL.test(t); i++) t = t.replace(CONGRESS_TAIL, "").trim();
  t = t.replace(/[\s,;:\-\u2013\u2014]+$/, "").trim();
  return t.length >= 3 ? t : null;
}

function createCongressLane(deps) {
  const {
    store,
    sec,
    webhooks,
    failureBuckets = null,
    version = "1.0.0",
    ocrRunner = runOcrPages,
    parseGapMs = 750,
    senateGapMs = 2500,
    log = () => {},
  } = deps;

  let congressBusy = false;
  let congressProgress = null;
  let congressLastError = null;
  let congressLastCheck = 0;
  let congressParseBusy = false;
  let congressOcrBusy = false;
  let congressPrefixKeys = null;
  let congressPrefixFor = null;

  let senateBusy = false;
  let senateLastError = null;
  let senateLastCheck = 0;
  let senateVia = null;
  let senateDegraded = null;
  let senateFmpBlocked = null;

  const fmpKey = () => String(process.env.FMP_API_KEY || "").trim();
  const fmpKeyHash = (k) => (k ? crypto.createHash("sha256").update(k).digest("hex").slice(0, 16) : "");

  async function pdfBody(res) {
    try { return await webBodyBuf(res, 25 * 1024 * 1024, "filed PDF"); } catch (_) { return Buffer.alloc(0); }
  }

  function congressPrefixHit(key, tmap) {
    if (!key || key.length < 10 || key.split(" ").length < 2) return null;
    if (congressPrefixFor !== tmap) {
      congressPrefixKeys = [...tmap.keys()].sort();
      congressPrefixFor = tmap;
    }
    const keys = congressPrefixKeys;
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] < key) lo = mid + 1;
      else hi = mid;
    }
    let found = null;
    for (let i = lo; i < keys.length && keys[i].startsWith(key); i++) {
      if (keys[i] !== key && keys[i][key.length] !== " ") continue;
      if (found) return null;
      found = keys[i];
    }
    return found ? tmap.get(found) : null;
  }

  function congressClassHit(asset, nm, symset) {
    const m = /\bclass\s+([A-Z])\b/i.exec(String(asset || ""));
    if (!m) return null;
    const sym = CONGRESS_CLASS.get(whaleNameKey(nm) + " " + m[1].toUpperCase());
    if (!sym) return null;
    return symset && symset.has(sym) ? sym : null;
  }

  function congressResolve(asset, tmap, symsetArg) {
    if (!tmap) return null;
    const nm = congressAssetName(asset);
    if (!nm) return null;
    const symset = symsetArg === undefined ? sec.getWhaleSymSet() : symsetArg;
    let hit = congressClassHit(asset, nm, symset);
    if (hit) return hit;
    hit = sec.whaleTickerOf(nm, tmap);
    if (hit) return hit;
    const w = nm.toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").replace(/\s+/g, " ").trim().split(" ");
    while (w.length > 1 && CONGRESS_GENERIC.has(w[w.length - 1])) {
      w.pop();
      if (w.join(" ").length < 4) break;
      hit = sec.whaleTickerOf(w.join(" "), tmap);
      if (hit) return hit;
    }
    return congressPrefixHit(whaleNameKey(nm), tmap) || congressPrefixHit(w.join(" "), tmap);
  }

  function congressAlert(filing, txs) {
    try {
      if (!txs || !txs.length) return;
      const sen = filing.chamber === "S";
      if (!store.congressMeta(sen ? "senate:primed" : "alertPrimed")) return;
      const w = store.congressWatched(filing.member);
      if (!w || !w.notify) return;
      const filed = String(filing.filed || "");
      const at = filed ? Date.parse(filed + "T00:00:00Z") : NaN;
      if (!Number.isFinite(at)) return;
      if (Date.now() - at > CONGRESS_ALERT_MAX_AGE) return;
      const buys = txs.filter((t) => /^buy/.test(t.act)).length;
      const sells = txs.filter((t) => /^sell/.test(t.act)).length;
      const names = [...new Set(txs.map((t) => t.ticker || (t.asset || "").slice(0, 18)).filter(Boolean))].slice(0, 6);
      const floor = txs.reduce((a, b) => a + (b.loAmt || 0), 0);
      const brief =
        txs.length + " transaction" + (txs.length === 1 ? "" : "s") +
        (buys ? " \u00b7 " + buys + " buy" : "") +
        (sells ? " \u00b7 " + sells + " sell" : "") +
        " \u00b7 \u2265 $" + Math.round(floor).toLocaleString() +
        (names.length ? " \u00b7 " + names.join(", ") : "");
      const traded = txs.map((t) => t.txDate).filter(Boolean).sort().pop() || null;
      const rowsOut = txs.map((t) => ({
        name: t.ticker || String(t.asset || "").replace(/\s+/g, " ").slice(0, 22),
        act: t.act, lo: t.loAmt, hi: t.hiAmt, date: t.txDate,
        partial: /partial/.test(t.act || ""), owner: t.owner,
      }));
      if (webhooks) {
        webhooks
          .emit(
            "congress.ptr",
            {
              congress: 1,
              id: filing.id,
              member: filing.member,
              dist: sen ? "Senate" : [filing.state, filing.dist].filter(Boolean).join("-") || null,
              chamber: sen ? "S" : "H",
              brief,
              names: names.join(", ") || null,
              rows: rowsOut,
              filed: filed || null,
              traded,
              h: filing.member + " \u2014 " + brief,
              url: filing.url || null,
              pub: Number.isFinite(at) ? at : Date.now(),
            },
            "congress:" + String(filing.id)
          )
          .catch(() => {});
      }
    } catch (_) {}
  }

  async function congressIngest(yearArg) {
    if (congressBusy) return { ok: false, error: "an ingest is already running" };
    if (!store.congressReady()) return { ok: false, error: "sqlite unavailable in this runtime" };
    const yr = +yearArg || new Date().getUTCFullYear();
    if (!(yr >= 2008 && yr <= new Date().getUTCFullYear() + 1)) {
      return { ok: false, error: "bad year \u201c" + yearArg + "\u201d \u2014 the House index starts at 2008" };
    }
    congressBusy = true;
    congressProgress = { yr, stage: "download" };
    const done = (r) => { congressBusy = false; congressProgress = null; return r; };
    const fail = (r) => { congressLastError = r.error; return done(r); };
    try {
      let zipBuf = null;
      let urlUsed = null;
      const tried = [];
      const tmpZip = path.join(os.tmpdir(), "congress-" + yr + ".zip");
      for (const url of houseIndexUrls(yr)) {
        try {
          const res = await sec.extFetch(url, { headers: { "user-agent": sec.userAgent }, signal: AbortSignal.timeout(HOUSE_ZIP_MS) });
          if (!res || !res.ok) { tried.push(url + " -> HTTP " + (res ? res.status : "no response")); continue; }
          if (res.body && typeof res.body.getReader === "function") {
            await webBodyToFile(res.body, tmpZip, HOUSE_ZIP_MAX);
            zipBuf = await fs.promises.readFile(tmpZip);
            await fs.promises.unlink(tmpZip).catch(() => {});
          } else {
            zipBuf = Buffer.from(await res.arrayBuffer());
          }
          urlUsed = url;
          break;
        } catch (e) {
          tried.push(url + " -> " + String(e && e.message).slice(0, 60));
          try { fs.unlinkSync(tmpZip); } catch (_) {}
        }
      }
      if (!zipBuf) return fail({ ok: false, tried, error: yr + " index not downloaded (" + tried.join("; ") + ")" });
      congressProgress.stage = "parse";
      const entries = t13fZipEntries(zipBuf);
      const idx = entries.find((e) => /\.xml$/i.test(e.name)) || entries.find((e) => /\.txt$/i.test(e.name));
      if (!idx) return fail({ ok: false, error: "no .xml or .txt index inside the zip" });
      const { rows, badDates } = parseHouseIndex(zipEntryText(zipBuf, idx), yr);
      const noDate = rows.filter((r) => !r.filed).length;
      if (!rows.length) return fail({ ok: false, error: "index " + idx.name + " parsed to zero filings" });
      congressProgress.stage = "store";
      const up = store.congressUpsertFilings(rows);
      const ptr = rows.filter((r) => r.type === "ptr").length;
      const unknown = [...new Set(rows.filter((r) => r.type === "other").map((r) => r.typeRaw))].filter(Boolean);
      store.congressMetaSet("synced:" + yr, String(Date.now()));
      store.congressMetaSet("lastSync", String(Date.now()));
      store.congressMetaSet("indexUrl:" + yr, urlUsed);
      congressLastError = null;
      log(`congress: ${yr} index ingested — ${up.seen} filings (${ptr} PTR), ${up.added} new`);
      return done({
        ok: true, yr, url: urlUsed, filings: up.seen, added: up.added, ptr, noDate, badDates,
        entries: entries.length, index: idx.name, bytes: zipBuf.length, unknownTypes: unknown,
      });
    } catch (e) {
      return fail({ ok: false, error: String(e && e.message).slice(0, 200) });
    } finally {
      congressBusy = false;
      congressProgress = null;
    }
  }

  async function congressParse(limitArg) {
    if (congressParseBusy) return { ok: false, error: "a parse run is already going" };
    if (!store.congressReady()) return { ok: false, error: "sqlite unavailable in this runtime" };
    const lim = Math.max(1, Math.min(500, +limitArg || CONGRESS_PARSE_CAP));
    const queue = store.congressQueue(lim);
    if (!queue.length) return { ok: true, done: 0, note: "queue empty" };
    congressParseBusy = true;
    const tmap = await sec.whaleTickerMap().catch(() => null);
    let parsed = 0, tx = 0, scanned = 0, failed = 0, notPdf = 0;
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const f = queue[cursor++];
        if (!f) return;
        try {
          const ac = new AbortController();
          const to = setTimeout(() => ac.abort(), 25 * 1000);
          let res;
          try { res = await sec.extFetch(f.url, { headers: { "user-agent": sec.userAgent }, signal: ac.signal }); }
          finally { clearTimeout(to); }
          if (!res || !res.ok) { store.congressBumpTry(f.id); failed++; continue; }
          const buf = await pdfBody(res);
          if (buf.length < 5 || buf.subarray(0, 5).toString("latin1") !== "%PDF-") {
            store.congressBumpTry(f.id);
            store.congressNote(f.id, "not-a-pdf:" + JSON.stringify(buf.subarray(0, 24).toString("latin1")).slice(0, 40));
            notPdf++;
            continue;
          }
          const runs = pdfTextRuns(buf);
          if (!runs.length) {
            let why = "pdf-but-no-text";
            try {
              const oo = pdfObjects(buf);
              if (oo.encryption && oo.encryption.unsupported) why = "encryption-unsupported:" + oo.encryption.unsupported;
              else if ([...oo.values()].some((o) => /\/Type\s*\/Font\b|\/FontFile/.test(o.dict || "")))
                why = "text-extract-failed:fonts present, no text decoded";
              else if (/\/BitsPerComponent|\/Subtype\s*\/Image|\/DCTDecode|\/JBIG2Decode|\/CCITTFaxDecode/.test(buf.toString("latin1")))
                why = "scanned-image:no OCR in this lane";
            } catch (_) {}
            if (/^(encryption-unsupported|text-extract-failed)/.test(why)) {
              store.congressBumpTry(f.id);
              store.congressNote(f.id, why);
              failed++;
            } else {
              const prev = typeof f.pnote === "string" && f.pnote.startsWith("rq131:ocr") ? f.pnote.slice(6) : null;
              store.congressMarkUnreadable(f.id, prev || why);
              scanned++;
            }
            continue;
          }
          const out = parsePtr(ptrRows(runs));
          for (const t of out.tx) {
            if (t.ticker) { t.tkSrc = "form"; continue; }
            if (t.atype && !PTR_TICKERABLE.has(t.atype)) { t.tkSrc = "n/a"; continue; }
            const sym = congressResolve(t.asset, tmap);
            if (sym) { t.ticker = sym; t.tkSrc = "name"; }
          }
          if (typeof f.pnote === "string" && f.pnote.startsWith("rq131:")) store.congressNote(f.id, null);
          if (!out.tx.length) store.congressNote(f.id, "text-but-no-rows:" + runs.length + " runs");
          store.congressSaveTx(f.id, out.tx);
          parsed++;
          tx += out.tx.length;
          congressAlert(f, out.tx);
        } catch (_) {
          store.congressBumpTry(f.id);
          failed++;
        }
        if (parseGapMs) await sleep(parseGapMs);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(CONGRESS_PARSE_CONC, queue.length) }, worker));
    } finally {
      congressParseBusy = false;
    }
    try { if (!store.congressMeta("alertPrimed")) store.congressMetaSet("alertPrimed", String(Date.now())); } catch (_) {}
    const st = store.congressParseStats();
    log(`congress: parse run — ${parsed} parsed (${tx} tx), ${scanned} scanned, ${failed} failed`);
    return { ok: true, done: queue.length, parsed, tx, scanned, notPdf, failed, stats: st };
  }

  async function congressOcr(limitArg) {
    if (congressOcrBusy) return { ok: false, error: "an OCR run is already going" };
    if (!store.congressReady()) return { ok: false, error: "sqlite unavailable in this runtime" };
    const queue = store.congressOcrQueue(+limitArg || OCR_DOC_CAP);
    if (!queue.length) return { ok: true, done: 0, note: "no scanned filings waiting" };

    return jobgate
      .run({ kind: "ocr", label: "congress OCR (" + queue.length + " docs)", coalesceKey: "congress-ocr" }, async (ctx) => {
        const sig = ctx && ctx.signal;
        congressOcrBusy = true;
        let read = 0, rowsTotal = 0, empty = 0, failed = 0, pages = 0, checkbox = 0, first = null;
        try {
          const tmap = await sec.whaleTickerMap().catch(() => null);
          const symSet = sec.getWhaleSymSet();
          const known = (sym) => !tmap || !!sec.whaleTickerOf(sym, tmap) || tmap.has(sym) || (symSet ? symSet.has(sym) : false);
          for (const f of queue) {
            if (sig && sig.aborted) break;
            try {
              const ac = new AbortController();
              const to = setTimeout(() => ac.abort(), 40 * 1000);
              let res;
              try { res = await sec.extFetch(f.url, { headers: { "user-agent": sec.userAgent }, signal: ac.signal }); }
              finally { clearTimeout(to); }
              if (!res || !res.ok) { failed++; if (!first) first = f.id + " -> HTTP " + (res ? res.status : "no response"); continue; }
              const buf = await pdfBody(res);
              const imgs = pdfImages(buf).filter((i) => i.ready);
              if (!imgs.length) { store.congressNote(f.id, "ocr-no-usable-image"); empty++; continue; }
              const pageBufs = [];
              for (const img of imgs.slice(0, OCR_PAGE_CAP)) {
                const payload = img.filter === "CCITTFaxDecode" ? ccittTiff(img) : img.data;
                if (payload) pageBufs.push(payload);
              }
              if (!pageBufs.length) { store.congressNote(f.id, "ocr-no-usable-image"); empty++; continue; }
              const ocrRes = await ocrRunner(pageBufs, { signal: sig });
              if (!ocrRes || !ocrRes.ok) {
                failed++;
                const errStr = (ocrRes && ocrRes.error) || "OCR failed";
                if (failureBuckets) failureBuckets.record("congress-ocr-fail", errStr.slice(0, 80), f.id);
                if (!first) first = f.id + " -> " + errStr;
                continue;
              }
              pages += ocrRes.pages || pageBufs.length;
              const out = ocrPtrRows(ocrRes.text || "", { filed: f.filed || null, known });
              if (!out.rows.length) {
                const reason = out.checkbox
                  ? "ocr-checkbox-form"
                  : "ocr-nothing-passed:" + (out.dropped[0] ? out.dropped[0].why : "no candidate rows");
                if (failureBuckets) failureBuckets.record("congress-ocr-empty", reason, f.id);
                store.congressNote(
                  f.id,
                  out.checkbox
                    ? "ocr-checkbox-form:amounts are ticked boxes, not text \u2014 not machine-readable"
                    : "ocr-nothing-passed-validation:" + (out.dropped[0] ? out.dropped[0].why : "no candidate rows")
                );
                if (out.checkbox) checkbox++;
                empty++;
                continue;
              }
              store.congressSaveTx(f.id, out.rows);
              store.congressNote(f.id, "ocr:" + out.rows.length + " row(s), " + out.dropped.length + " dropped");
              read++;
              rowsTotal += out.rows.length;
              congressAlert(f, out.rows);
            } catch (e) {
              failed++;
              if (!first) first = f.id + " -> " + String(e && e.message).slice(0, 60);
            }
          }
          const st = store.congressParseStats();
          log(`congress: OCR run — ${read} recovered (${rowsTotal} tx, ${pages} pages), ${failed} failed`);
          return { ok: true, done: queue.length, read, rows: rowsTotal, pages, empty, checkbox, failed, stats: st };
        } finally {
          congressOcrBusy = false;
        }
      })
      .catch((e) => ({ ok: false, error: String((e && e.message) || e).slice(0, 200) }));
  }

  async function congressDiag(docIdArg) {
    let id = String(docIdArg || "").trim().replace(/^H:/i, "");
    if (id && !/^\d{4,}$/.test(id)) {
      const pick = store.congressFilerDoc(id);
      if (!pick) return { ok: false, error: "no filing found for a member matching \u201c" + id + "\u201d" };
      id = String(pick.docId);
    }
    if (!id) {
      const q = store.congressQueue(1, 99);
      if (!q.length) return { ok: false, error: "queue is empty — pass a docId explicitly: congress diag <docId>" };
      id = String(q[0].id).replace(/^H:/, "");
    }
    if (!/^\d{4,}$/.test(id)) return { ok: false, error: "usage: congress diag [docId]" };
    const row = store.congressFilingById("H:" + id);
    const yr = new Date().getUTCFullYear();
    const url = (row && row.url) || housePtrUrl(yr, id);
    try {
      const res = await sec.extFetch(url, { headers: { "user-agent": sec.userAgent }, signal: AbortSignal.timeout(25000) });
      if (!res) return { ok: false, url, error: "no response" };
      const ct = res.headers && res.headers.get ? res.headers.get("content-type") : null;
      if (!res.ok) return { ok: false, url, status: res.status, ct, error: "HTTP " + res.status };
      const buf = await pdfBody(res);
      const isPdf = buf.subarray(0, 5).toString("latin1") === "%PDF-";
      const out = {
        ok: true, build: version, url, status: res.status, ct, bytes: buf.length, isPdf,
        runs: 0, rows: 0, tx: 0, sampleRuns: [], sampleRows: [], sampleTx: [],
      };
      if (!isPdf) return out;
      const imgs = pdfImages(buf);
      out.images = imgs.slice(0, 4).map((i) => ({ filter: i.filter, w: i.width, h: i.height, bpc: i.bpc, kb: Math.round(i.bytes / 1024), ready: i.ready }));
      out.nImages = imgs.length;
      const runs = pdfTextRuns(buf);
      out.runs = runs.length;
      out.sampleRuns = runs.slice(0, 12).map((r) => ({ x: Math.round(r.x), y: Math.round(r.y), t: String(r.text).slice(0, 40) }));
      const rows2 = ptrRows(runs);
      out.rows = rows2.length;
      out.sampleRows = rows2.slice(0, 10).map((r) => r.cells.map((c) => c.text).join(" | ").slice(0, 160));
      const pr = parsePtr(rows2);
      out.tx = pr.tx.length;
      out.sampleTx = pr.tx.slice(0, 4);
      out.skipped = pr.skipped.slice(0, 4);
      if (!runs.length && imgs.length) {
        const ready = imgs.filter((i) => i.ready);
        const first = ready[0];
        const payload = first && (first.filter === "CCITTFaxDecode" ? ccittTiff(first) : first.data);
        if (payload) {
          const rec = await ocrRunner([payload], {});
          if (rec && rec.ok) {
            const text = String(rec.text || "");
            out.ocrChars = text.replace(/\s+/g, " ").trim().length;
            out.ocrText = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 12);
            const gate = ocrPtrRows(text, { filed: row && row.filed });
            out.ocrRows = gate.rows.length;
            out.ocrDropped = gate.dropped.slice(0, 4);
          } else {
            out.ocrError = (rec && rec.error) || "OCR failed";
          }
        }
      }
      return out;
    } catch (e) {
      return { ok: false, url, error: String(e && e.message).slice(0, 200) };
    }
  }

  async function congressReticker(limArg) {
    const tmap = await sec.whaleTickerMap().catch(() => null);
    if (!tmap) return { ok: false, error: "the SEC company map is not loaded yet \u2014 try again in a minute" };
    const rows = store.congressUnresolved(+limArg || 5000);
    let fixed = 0;
    const sample = [];
    for (const r of rows) {
      const sym = congressResolve(r.asset, tmap);
      if (!sym) continue;
      if (store.congressSetTicker(r.fid, r.ln, sym)) {
        fixed++;
        if (sample.length < 6) sample.push(sym + " \u2190 " + String(r.asset).slice(0, 44));
      }
    }
    return { ok: true, scanned: rows.length, fixed, still: rows.length - fixed, sample, build: version };
  }

  function congressRequeue(which) {
    return { ok: true, requeued: store.congressRequeue(which) };
  }

  async function congressBackfill(yearsArg) {
    const years = Math.max(1, Math.min(12, +yearsArg || 3));
    const now = new Date().getUTCFullYear();
    const out = [];
    for (let i = 1; i <= years; i++) {
      const yr = now - i;
      const r = await congressIngest(yr).catch((e) => ({ ok: false, error: String(e && e.message) }));
      out.push({ yr, ok: !!r.ok, filings: r.filings || 0, added: r.added || 0, ptr: r.ptr || 0, error: r.error || null });
      if (!r.ok) break;
    }
    return { ok: true, years: out, added: out.reduce((a, b) => a + (b.added || 0), 0) };
  }

  async function congressTick(nowArg, force) {
    const now = nowArg || Date.now();
    if (!force && now - congressLastCheck < 20 * HOUR) return;
    congressLastCheck = now;
    if (!store.congressReady()) return;
    const d = new Date(now);
    const yr = d.getUTCFullYear();
    await congressIngest(yr).catch(() => {});
    if (d.getUTCMonth() <= 1) await congressIngest(yr - 1).catch(() => {});
    await congressParse().catch(() => {});
  }

  // ---- Senate eFD + FMP fallback ----
  function senateJar() {
    const m = new Map();
    return {
      take(res) {
        const h = res && res.headers;
        const list =
          h && typeof h.getSetCookie === "function"
            ? h.getSetCookie()
            : h && h.get && h.get("set-cookie")
            ? String(h.get("set-cookie")).split(/,(?=\s*[A-Za-z0-9_]+=)/)
            : [];
        for (const c of list) {
          const kv = String(c).split(";")[0];
          const i = kv.indexOf("=");
          if (i > 0 && m.size < 20) m.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim().slice(0, 512));
        }
      },
      get: (k) => m.get(k) || null,
      header: () => [...m].map(([k, v]) => k + "=" + v).join("; "),
    };
  }

  const senateText = (res) => webBodyText(res, SENATE_BODY_MAX, "eFD response");
  const senateHdr = (jar, extra) => Object.assign({ "user-agent": sec.userAgent, cookie: jar.header() }, extra || {});
  const senateFetch = (url, opt) => sec.extFetch(url, Object.assign({ redirect: "manual", signal: AbortSignal.timeout(25000) }, opt));
  const senateMdY = (iso) => iso.slice(5, 7) + "/" + iso.slice(8, 10) + "/" + iso.slice(0, 4);

  async function senateHttpErr(step, res) {
    if (!res) return new Error(step + ": no response");
    let why = "";
    if (res.status === 403 || res.status === 429) {
      try {
        if (/access denied/i.test(await webBodyText(res, 64 * 1024, "eFD response"))) {
          why = " \u2014 refused by the site's firewall (Akamai), retrying on a backoff";
        }
      } catch (_) {}
    }
    return new Error(step + ": HTTP " + res.status + why);
  }

  async function senateSession() {
    const jar = senateJar();
    const r1 = await senateFetch(SENATE + "/search/home/", { headers: senateHdr(jar) });
    jar.take(r1);
    if (!r1 || !r1.ok) throw await senateHttpErr("eFD home", r1);
    const tok = ((await senateText(r1)).match(/name="csrfmiddlewaretoken"\s+value="([^"]{8,256})"/) || [])[1];
    if (!tok) throw new Error("eFD home: no agreement form (layout change?)");
    await sleep(senateGapMs);
    const r2 = await senateFetch(SENATE + "/search/home/", {
      method: "POST",
      headers: senateHdr(jar, { "content-type": "application/x-www-form-urlencoded", referer: SENATE + "/search/home/" }),
      body: "prohibition_agreement=1&csrfmiddlewaretoken=" + encodeURIComponent(tok),
    });
    jar.take(r2);
    if (!r2 || (r2.status !== 302 && r2.status !== 200)) throw await senateHttpErr("eFD agreement", r2);
    if (!jar.get("sessionid") || !jar.get("csrftoken")) throw new Error("eFD agreement: no session cookie came back");
    return jar;
  }

  async function senateSearch(jar, sinceIso) {
    const out = [];
    let total = null;
    for (let page = 0; page < SENATE_PAGES_MAX; page++) {
      if (page) await sleep(senateGapMs);
      const form = new URLSearchParams({
        start: String(page * SENATE_PAGE),
        length: String(SENATE_PAGE),
        report_types: "[11]",
        filer_types: "[]",
        submitted_start_date: senateMdY(sinceIso) + " 00:00:00",
        submitted_end_date: "",
        candidate_state: "",
        senator_state: "",
        office_id: "",
        first_name: "",
        last_name: "",
        csrfmiddlewaretoken: jar.get("csrftoken"),
      });
      const res = await senateFetch(SENATE + "/search/report/data/", {
        method: "POST",
        headers: senateHdr(jar, {
          "content-type": "application/x-www-form-urlencoded",
          "x-csrftoken": jar.get("csrftoken"),
          referer: SENATE + "/search/",
          accept: "application/json",
        }),
        body: form.toString(),
      });
      jar.take(res);
      if (!res || !res.ok) throw await senateHttpErr("eFD search", res);
      let j;
      try { j = JSON.parse(await senateText(res)); }
      catch (e) { throw new Error("eFD search: not JSON", { cause: e }); }
      const p = parseEfdSearch(j);
      if (!p.ok) throw new Error("eFD search: " + p.error);
      out.push(...p.rows);
      total = p.total;
      if (!p.rows.length || out.length >= total) break;
    }
    return { rows: out, total };
  }

  function senateSince(o, now) {
    const lastFiled = store.congressMeta("senate:lastFiled");
    const back = o.days ? Math.max(1, Math.min(3650, +o.days)) : null;
    return back
      ? new Date(now - back * DAY).toISOString().slice(0, 10)
      : /^\d{4}-\d{2}-\d{2}$/.test(lastFiled || "")
      ? new Date(Date.parse(lastFiled) - 7 * DAY).toISOString().slice(0, 10)
      : new Date(now - SENATE_BACK_DAYS * DAY).toISOString().slice(0, 10);
  }

  async function senateSyncEfd(opt) {
    const o = opt || {};
    const now = Date.now();
    let listed = 0, added = 0, paper = 0, parsed = 0, tx = 0, failed = 0, first = null;
    try {
      let jar = await senateSession();
      const lastFiled = store.congressMeta("senate:lastFiled");
      const since = senateSince(o, now);
      await sleep(senateGapMs);
      const sr = await senateSearch(jar, since);
      listed = sr.rows.length;
      const rows = sr.rows.map((r) => ({
        id: "S:" + r.uuid, chamber: "S", docId: r.uuid, yr: +r.filed.slice(0, 4),
        member: r.member, lname: r.lname, fname: r.fname, suffix: "", state: "", dist: "",
        type: "ptr", typeRaw: r.kind === "paper" ? "paper" : r.amend ? "ptr-amend" : "ptr",
        filed: r.filed, url: r.url, amends: null,
        parsed: r.kind === "paper" ? 2 : 0, nTx: r.kind === "paper" ? 0 : null,
      }));
      if (rows.length) {
        const up = store.congressUpsertFilings(rows);
        added = up.added;
        paper = rows.filter((r) => r.typeRaw === "paper").length;
        const maxF = rows.reduce((a, r) => (r.filed > a ? r.filed : a), lastFiled || "");
        if (maxF) store.congressMetaSet("senate:lastFiled", maxF);
      }
      const tmap = await sec.whaleTickerMap().catch(() => null);
      const queue = store.congressSenateQueue(Math.max(1, Math.min(200, +o.n || SENATE_DOC_CAP)));
      let reauth = false;
      for (const f of queue) {
        await sleep(senateGapMs);
        try {
          let res = await senateFetch(f.url, { headers: senateHdr(jar) });
          jar.take(res);
          if (res && res.status >= 300 && res.status < 400 && !reauth) {
            reauth = true;
            jar = await senateSession();
            await sleep(senateGapMs);
            res = await senateFetch(f.url, { headers: senateHdr(jar) });
            jar.take(res);
          }
          if (!res || !res.ok) { store.congressBumpTry(f.id); failed++; if (!first) first = f.id + " -> HTTP " + (res ? res.status : "none"); continue; }
          const p = parseEfdPtr(await senateText(res));
          if (!p.ok) {
            if (p.why === "paper") { store.congressMarkUnreadable(f.id, "paper:image filing (Senate) \u2014 listed, not parsed"); continue; }
            store.congressBumpTry(f.id);
            store.congressNote(f.id, "senate-" + p.why);
            failed++;
            if (!first) first = f.id + " -> " + p.why;
            continue;
          }
          for (const t of p.tx) {
            t.src = "html";
            if (t.ticker) { t.tkSrc = "form"; continue; }
            if (t.atype && !PTR_TICKERABLE.has(t.atype)) { t.tkSrc = "n/a"; continue; }
            if (!t.atype) continue;
            const sym = congressResolve(t.asset.split(" — ")[0], tmap);
            if (sym) { t.ticker = sym; t.tkSrc = "name"; }
          }
          if (!p.tx.length) store.congressNote(f.id, "senate-no-rows:" + p.skipped.length + " skipped");
          store.congressSaveTx(f.id, p.tx);
          parsed++;
          tx += p.tx.length;
          congressAlert(Object.assign({}, f, { chamber: "S" }), p.tx);
        } catch (e) {
          store.congressBumpTry(f.id);
          failed++;
          if (!first) first = f.id + " -> " + String(e && e.message).slice(0, 60);
        }
      }
      store.congressMetaSet("senate:lastSync", String(Date.now()));
      if (!store.congressMeta("senate:primed")) store.congressMetaSet("senate:primed", String(Date.now()));
      senateLastError = failed && !parsed ? first : null;
      return { ok: true, listed, added, paper, parsed, tx, failed };
    } catch (e) {
      senateLastError = String((e && e.message) || e).slice(0, 160);
      return { ok: false, error: senateLastError };
    }
  }

  async function senateSyncFmp(opt) {
    const o = opt || {};
    const now = Date.now();
    const key = fmpKey();
    const kh = fmpKeyHash(key);
    if (senateFmpBlocked && senateFmpBlocked.keyHash === kh && now < senateFmpBlocked.until && !o.forceFmp) {
      return { ok: false, skipped: true, error: senateFmpBlocked.error + " (paused until key changes or 24h)" };
    }
    const since = senateSince(o, now);
    try {
      const all = [];
      let bad = 0;
      for (let page = 0; page < SENATE_PAGES_MAX; page++) {
        if (page) await sleep(senateGapMs);
        const res = await sec.extFetch(
          FMP_SENATE + "?page=" + page + "&limit=" + SENATE_PAGE + "&apikey=" + encodeURIComponent(key),
          { headers: { accept: "application/json", "user-agent": sec.userAgent }, signal: AbortSignal.timeout(25000) }
        );
        if (!res || !res.ok) {
          const perm = !!(res && (res.status === 401 || res.status === 402 || res.status === 403));
          const err = "FMP: HTTP " + (res ? res.status : "no response");
          if (perm) senateFmpBlocked = { keyHash: kh, status: res.status, until: now + FMP_PERM_MS, error: err };
          return { ok: false, error: err };
        }
        senateFmpBlocked = null;
        let j;
        try { j = JSON.parse(await webBodyText(res, SENATE_BODY_MAX, "FMP response")); }
        catch (_) { return { ok: false, error: "FMP: not JSON" }; }
        const p = parseFmpSenate(j);
        if (!p.ok) return { ok: false, error: "FMP: " + p.error };
        bad += p.bad.length;
        all.push(...p.filings);
        if (p.rows < SENATE_PAGE || !p.filings.length || p.filings.every((f) => f.filed < since)) break;
      }
      const by = new Map();
      for (const f of all) {
        if (f.filed < since) continue;
        const g = by.get(f.uuid);
        if (g) { g.tx.push(...f.tx); g.skipped += f.skipped; }
        else by.set(f.uuid, Object.assign({}, f, { tx: f.tx.slice() }));
      }
      const fils = [...by.values()];
      const state = store.congressFilingState(fils.map((f) => "S:" + f.uuid));
      if (!state) return { ok: false, error: "congressFilingState unavailable — aborting FMP fallback" };
      const fresh = fils.filter((f) => !state.has("S:" + f.uuid));
      let added = 0, parsed = 0, tx = 0, kept = 0;
      if (fresh.length) {
        added = store.congressUpsertFilings(
          fresh.map((f) => ({
            id: "S:" + f.uuid, chamber: "S", docId: f.uuid, yr: +f.filed.slice(0, 4),
            member: f.member, lname: f.lname, fname: f.fname, suffix: "", state: "", dist: "",
            type: "ptr", typeRaw: f.kind === "paper" ? "paper" : "ptr", filed: f.filed, url: f.url, amends: null,
            parsed: f.kind === "paper" && !f.tx.length ? 2 : 0, nTx: f.kind === "paper" && !f.tx.length ? 0 : null,
          }))
        ).added;
        const maxF = fresh.reduce((a, f) => (f.filed > a ? f.filed : a), store.congressMeta("senate:lastFiled") || "");
        if (maxF) store.congressMetaSet("senate:lastFiled", maxF);
      }
      const tmap = await sec.whaleTickerMap().catch(() => null);
      for (const f of fils) {
        const id = "S:" + f.uuid;
        const st = state.has(id) ? state.get(id) : 0;
        if (st !== 0) { kept++; continue; }
        if (!f.tx.length) continue;
        for (const t of f.tx) {
          t.src = "fmp";
          if (t.ticker) { t.tkSrc = "form"; continue; }
          if (t.atype && !PTR_TICKERABLE.has(t.atype)) { t.tkSrc = "n/a"; continue; }
          if (!t.atype) continue;
          const sym = congressResolve(t.asset.split(" — ")[0], tmap);
          if (sym) { t.ticker = sym; t.tkSrc = "name"; }
        }
        store.congressSaveTx(id, f.tx);
        store.congressNote(id, "senate-fmp" + (f.skipped ? ":" + f.skipped + " skipped" : ""));
        parsed++;
        tx += f.tx.length;
        congressAlert({ id, chamber: "S", member: f.member, filed: f.filed, url: f.url }, f.tx);
      }
      store.congressMetaSet("senate:lastSync", String(Date.now()));
      if (!store.congressMeta("senate:primed")) store.congressMetaSet("senate:primed", String(Date.now()));
      return { ok: true, listed: fils.length, added, paper: fresh.filter((f) => f.kind === "paper").length, parsed, tx, failed: 0, kept, bad };
    } catch (e) {
      return { ok: false, error: "FMP: " + String((e && e.message) || e).slice(0, 100) };
    }
  }

  async function senateSync(opt) {
    const o = opt || {};
    if (senateBusy) return { ok: false, error: "a Senate sync is already running" };
    if (!store.congressReady()) return { ok: false, error: "sqlite unavailable in this runtime" };
    senateBusy = true;
    try {
      const r = await senateSyncEfd(o);
      const refused = !r.ok || (r.failed && !r.parsed);
      if (!refused) {
        senateVia = "efd";
        senateDegraded = null;
        return Object.assign({ via: "efd" }, r);
      }
      if (!fmpKey()) return r;
      const why = r.ok ? senateLastError : r.error;
      const f = await senateSyncFmp(o);
      if (!f.ok) {
        senateLastError = ("eFD: " + String(why || "refused").slice(0, 70) + " \u00b7 fallback " + f.error).slice(0, 160);
        return { ok: false, error: senateLastError, efd: r, fmp: f };
      }
      senateVia = "fmp";
      senateDegraded = String(why || "eFD refused").slice(0, 160);
      senateLastError = null;
      return Object.assign({ via: "fmp", efdError: why }, f);
    } finally {
      senateBusy = false;
    }
  }

  async function senateTick(nowArg, force) {
    const now = nowArg || Date.now();
    if (!force && now - senateLastCheck < SENATE_EVERY) return;
    senateLastCheck = now;
    if (!store.congressReady()) return;
    await senateSync();
  }

  function congressStatus(chamber) {
    const ch = chamber === "H" || chamber === "S" ? chamber : null;
    const last = +(store.congressMeta("lastSync")) || 0;
    const sLast = +(store.congressMeta("senate:lastSync")) || 0;
    return {
      build: version,
      ready: store.congressReady(),
      busy: congressBusy,
      progress: congressProgress,
      lastSync: last || null,
      lastError: congressLastError,
      chamber: ch,
      counts: store.congressCounts(ch),
      parse: store.congressParseStats(ch),
      parsing: congressParseBusy,
      ocrBusy: congressOcrBusy,
      senate: {
        lastSync: sLast || null,
        busy: senateBusy,
        lastError: senateLastError,
        primed: !!store.congressMeta("senate:primed"),
        via: senateVia,
        degraded: senateDegraded,
        fallback: fmpKey() ? "fmp" : null,
      },
      years: store.congressYears(),
    };
  }

  return {
    congressIngest,
    congressTick,
    congressParse,
    congressOcr,
    congressDiag,
    congressReticker,
    congressRequeue,
    congressBackfill,
    congressStatus,
    senateSync,
    senateTick,
    congressWatchList: () => store.congressWatchList(),
    congressWatchSet: (m, on, notify) => {
      const ok = store.congressWatchSet(m, on, notify);
      return ok
        ? { ok: true, member: String(m), watched: !!on, notify: notify !== false }
        : { ok: false, error: "could not update the watchlist" };
    },
    congressFilings: (o) => store.congressFilings(o),
    congressFeed: (o) => store.congressFeed(o),
    congressFeedCount: (o) => store.congressFeedCount(o),
    congressTickerRoll: (t) => store.congressTickerRoll(t),
    congressFilerSearch: (q, ch) => store.congressFilerSearch(q, ch),
    congressPaper: (o) => store.congressPaper(o),
    congressScript: (tk, since) => store.congressScript(tk, since),
    congressFirst: (tk) => store.congressFirst(tk),
    isBusy: () => congressBusy || congressParseBusy || congressOcrBusy || senateBusy,
  };
}

module.exports = {
  createCongressLane,
  houseIndexUrls,
  parseHouseIndex,
  congressAssetName,
};
