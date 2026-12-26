"use strict";

const { parseForm4, form4DocName, parseEdgarAtom } = require("../compute");
const { DAY, sleep, cikPad, webBodyText } = require("../lib/http");

const INS_PARSE_MAX = 40;
const INS_PARSE_GAP = 350;
const INS_BACK_FLAG = "backfill1";
const INS_BACK_DAYS = 365;
const INS_BACK_GAP = 1200;
const INS_BACK_SHARDS = 3;
const INS_FORMS = new Set(["4", "4/A"]);
const INS_ALERT_AGE = 14 * DAY;
const INS_ALERT_MAX = 10;
const INS_REALERT_GAP = 10 * DAY;

function createInsidersLane(deps) {
  const { store, sec, roster, webhooks, failureBuckets = null, log = () => {} } = deps;

  let insBusy = false;
  let insLastErr = null;
  const insStat = { ok: 0, fail: 0, tx: 0, lastOk: null, noSym: 0 };
  let insBackBusy = false;
  let insBackProgress = null;

  // EDGAR Atom discovery rotation (2 names/min)
  let edgarBusy = false;
  const edgarTkAt = new Map();
  const edgarMiss = new Map();
  const edgarStat = { lastOk: null, lastErr: null, lastErrAt: null, ok: 0, http4: 0, http403: 0, fail: 0, names: 0, lastItems: 0 };

  let insClSeen = null;
  const insLastTo = new Map();

  function insidersQueueFrom(items) {
    const seen = (items || []).length;
    if (!store.insidersReady()) return { seen, queued: 0, added: 0 };
    const rows = [];
    for (const it of items || []) {
      if (!it || !it.own || !INS_FORMS.has(String(it.form || ""))) continue;
      const acc = String(it.id || "").replace(/^sec:/, "");
      if (!/^\d{10}-\d{2}-\d{6}$/.test(acc)) continue;
      rows.push({ acc, tk: it.tk, form: it.form, filed: it.pub, url: it.url });
    }
    const r = rows.length ? store.insidersQueue(rows) : { added: 0 };
    return { seen, queued: rows.length, added: r.added || 0 };
  }

  function insidersDir(url, acc) {
    const m = String(url || "").match(/\/Archives\/edgar\/data\/(\d+)\//);
    if (!m) return null;
    return "https://www.sec.gov/Archives/edgar/data/" + m[1] + "/" + String(acc).replace(/-/g, "");
  }

  function insiderClusterScan(now) {
    let spans;
    try { spans = store.insidersClusters().spans || []; } catch (_) { return 0; }
    const dOf = (d) => Date.parse(String(d) + "T00:00:00Z");
    const note = (s) => {
      const t0 = dOf(s.to);
      if (!(insLastTo.get(s.tk) >= t0)) insLastTo.set(s.tk, t0);
    };
    if (!insClSeen) {
      insClSeen = new Set(spans.map((s) => s.tk + "|" + s.from));
      spans.forEach(note);
      return 0;
    }
    const t = now || Date.now();
    let fired = 0;
    for (const s of spans) {
      const k = s.tk + "|" + s.from;
      if (insClSeen.has(k)) continue;
      insClSeen.add(k);
      const prevTo = insLastTo.get(s.tk);
      note(s);
      if (!(dOf(s.to) >= t - INS_ALERT_AGE)) continue;
      if (prevTo != null && dOf(s.from) <= prevTo + INS_REALERT_GAP) continue;
      if (fired >= INS_ALERT_MAX) continue;
      if (webhooks) {
        webhooks
          .emit(
            "insiders.cluster",
            {
              t: s.tk,
              n: s.owners,
              from: s.from,
              to: s.to,
              value: s.value != null ? Math.round(s.value) : null,
            },
            "ins-cluster:" + s.tk + ":" + s.from + ":" + s.to
          )
          .catch(() => {});
      }
      fired++;
    }
    return fired;
  }

  function edgarQueryFor(ticker) {
    const T = String(ticker || "").toUpperCase();
    const maps = sec.getCikMaps();
    if (maps && maps.co) {
      const hit = maps.co.get(T) || maps.co.get(T.replace(/\./g, "-"));
      if (hit && hit.cik != null) return cikPad(hit.cik);
    }
    return T.replace(/\./g, "-");
  }

  async function edgarTick() {
    if (edgarBusy) return { ok: false, error: "edgar rotation already running" };
    edgarBusy = true;
    try {
      const now = Date.now();
      const eligible = roster
        .entries()
        .filter((m) => !m.preipo && !m.foreign)
        .filter((m) => {
          const miss = edgarMiss.get(m.ticker);
          return !(miss && miss.until > now);
        });
      if (!eligible.length) return { ok: true, checked: 0, queued: 0, added: 0 };
      await sec.ensureCikMaps().catch(() => null);
      eligible.sort((a, b) => (edgarTkAt.get(a.ticker) || 0) - (edgarTkAt.get(b.ticker) || 0));
      const batch = eligible.slice(0, 2);
      let queued = 0;
      let added = 0;
      for (const m of batch) {
        edgarTkAt.set(m.ticker, now);
        try {
          const res = await sec.extFetch(
            `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(edgarQueryFor(m.ticker))}&type=&dateb=&owner=include&count=20&output=atom`,
            { headers: { accept: "application/atom+xml", "user-agent": sec.userAgent }, signal: AbortSignal.timeout(20000) }
          );
          if (!res || !res.ok) {
            const st = res ? res.status : 0;
            if (st === 403) edgarStat.http403++;
            else edgarStat.http4++;
            if (st === 404 || st === 400) {
              const prev = edgarMiss.get(m.ticker);
              const tries = (prev ? prev.tries : 0) + 1;
              edgarMiss.set(m.ticker, { tries, until: now + Math.min(7 * DAY, DAY * Math.pow(2, tries - 1)) });
            }
            edgarStat.lastErr = `HTTP ${st} (${m.ticker})`;
            edgarStat.lastErrAt = now;
            if (st === 403 || st === 429 || st >= 500) break;
            continue;
          }
          edgarMiss.delete(m.ticker);
          const xml = await webBodyText(res, 4 * 1024 * 1024, "EDGAR atom");
          const { items } = parseEdgarAtom(xml, m.ticker);
          edgarStat.ok++;
          edgarStat.lastOk = now;
          edgarStat.lastItems = items.length;
          const qres = insidersQueueFrom(items);
          queued += qres.queued;
          added += qres.added;
        } catch (e) {
          edgarStat.fail++;
          edgarStat.lastErr = "fetch failed: " + String(e && e.message).slice(0, 100);
          edgarStat.lastErrAt = now;
          break;
        }
      }
      edgarStat.names = edgarTkAt.size;
      return { ok: true, checked: batch.length, queued, added };
    } finally {
      edgarBusy = false;
    }
  }

  async function insidersParseTick(n) {
    if (insBusy) return { ok: false, error: "a parse run is already going" };
    if (!store.insidersReady()) return { ok: false, error: "sqlite unavailable in this runtime" };
    insBusy = true;
    let done = 0;
    let rows = 0;
    try {
      for (const f of store.insidersPending(n || INS_PARSE_MAX)) {
        store.insidersBumpTry(f.acc);
        const dir = insidersDir(f.url, f.acc);
        if (!dir) { store.insidersMark(f.acc, 2, "no archive path in the filing url"); continue; }
        const idx = await sec.extGet(dir + "/index.json", "json");
        if (!idx.ok) { insStat.fail++; insLastErr = "index: " + idx.error; continue; }
        const doc = form4DocName(idx.body);
        if (!doc) { store.insidersMark(f.acc, 2, "no ownership xml in the accession"); continue; }
        await sleep(INS_PARSE_GAP);
        const xr = await sec.extGet(dir + "/" + doc, "xml");
        if (!xr.ok) { insStat.fail++; insLastErr = "doc: " + xr.error; continue; }
        const p = parseForm4(xr.body);
        if (!p.ok) { store.insidersMark(f.acc, 2, "unparseable: " + (p.error || "?")); continue; }
        const head = {
          tk: p.issuer.tk,
          issuer: p.issuer.name,
          period: p.period,
          owner: p.owner.name,
          role: p.owner.role,
          title: p.owner.title,
          nDeriv: p.nDeriv,
        };
        if (!p.issuer.tk) {
          const savedEmpty = store.insidersSave(f.acc, head, []);
          if (savedEmpty == null) { insStat.fail++; insLastErr = "insidersSave failed for " + f.acc; continue; }
          store.insidersMark(f.acc, 1, "issuer has no trading symbol: " + (p.issuer.name || "unnamed"));
          if (failureBuckets) failureBuckets.record("insiders-no-sym", p.issuer.name || "unnamed", f.acc);
          insStat.noSym++;
          done++;
          await sleep(INS_PARSE_GAP);
          continue;
        }
        const saved = store.insidersSave(f.acc, head, p.tx);
        if (saved == null) { insStat.fail++; insLastErr = "insidersSave failed for " + f.acc; continue; }
        rows += saved;
        if (!p.tx.length) store.insidersMark(f.acc, 1, p.nDeriv ? "derivative rows only" : "no transactions on the form");
        insStat.ok++;
        insStat.tx += p.tx.length;
        insStat.lastOk = Date.now();
        done++;
        await sleep(INS_PARSE_GAP);
      }
      store.insidersMetaSet("lastParse", String(Date.now()));
      if (done || !insClSeen) {
        try { insiderClusterScan(); } catch (e) { log("insider cluster scan failed: " + (e && e.message)); }
      }
      insLastErr = insStat.fail && insLastErr ? insLastErr : null;
      return { ok: true, filings: done, tx: rows };
    } catch (e) {
      insLastErr = e && e.message;
      return { ok: false, error: insLastErr };
    } finally {
      insBusy = false;
    }
  }

  function insSubRows(body) {
    const f = (body && body.filings && body.filings.recent) || body || {};
    const forms = f.form;
    const accs = f.accessionNumber;
    const dates = f.filingDate;
    if (!Array.isArray(forms) || !Array.isArray(accs) || !Array.isArray(dates)) return [];
    const out = [];
    for (let i = 0; i < forms.length; i++) {
      out.push({ form: String(forms[i] || ""), acc: String(accs[i] || ""), filed: String(dates[i] || "") });
    }
    return out;
  }

  async function insidersBackfill(opts) {
    const o = opts || {};
    if (insBackBusy) return { ok: false, error: "a backfill is already running" };
    if (!store.insidersReady()) return { ok: false, error: "sqlite unavailable in this runtime" };
    const list = roster.entries();
    if (!list.length) return { ok: false, error: "the equity roster is empty — nothing to walk" };
    const days = Math.max(30, Math.min(1825, +o.days || INS_BACK_DAYS));
    const cutoff = new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
    insBackBusy = true;
    insBackProgress = { names: 0, of: list.length, queued: 0, added: 0, noCik: 0, failed: 0, days };
    try {
      const maps = await sec.ensureCikMaps();
      if (!maps) return { ok: false, error: "SEC ticker map unavailable" };
      for (const m of list) {
        insBackProgress.names++;
        const hit = maps.co.get(String(m.ticker).toUpperCase());
        if (!hit || hit.cik == null) { insBackProgress.noCik++; continue; }
        const cik = hit.cik;
        let rows = [];
        let shard = 0;
        const first = await sec.extGet("https://data.sec.gov/submissions/CIK" + cikPad(cik) + ".json", "json");
        if (!first.ok) {
          insBackProgress.failed++;
          insLastErr = "submissions " + m.ticker + ": " + first.error;
          await sleep(INS_BACK_GAP);
          continue;
        }
        rows = insSubRows(first.body);
        const files = (first.body && first.body.filings && first.body.filings.files) || [];
        for (const fl of files) {
          if (shard >= INS_BACK_SHARDS) break;
          if (!fl || !fl.name) continue;
          if (fl.filingTo && String(fl.filingTo) < cutoff) break;
          await sleep(INS_BACK_GAP);
          const sh = await sec.extGet("https://data.sec.gov/submissions/" + fl.name, "json");
          shard++;
          if (!sh.ok) { insBackProgress.failed++; continue; }
          rows = rows.concat(insSubRows(sh.body));
          if (fl.filingFrom && String(fl.filingFrom) <= cutoff) break;
        }
        const queue = [];
        for (const r of rows) {
          if (!INS_FORMS.has(r.form) || r.filed < cutoff) continue;
          if (!/^\d{10}-\d{2}-\d{6}$/.test(r.acc)) continue;
          queue.push({
            acc: r.acc,
            tk: m.ticker,
            form: r.form,
            filed: Date.parse(r.filed + "T00:00:00Z") || 0,
            url: "https://www.sec.gov/Archives/edgar/data/" + cik + "/" + r.acc.replace(/-/g, "") + "/" + r.acc + "-index.htm",
          });
        }
        if (queue.length) {
          const res = store.insidersQueue(queue);
          insBackProgress.queued += queue.length;
          insBackProgress.added += res.added || 0;
        }
        await sleep(INS_BACK_GAP);
      }
      store.insidersMetaSet(INS_BACK_FLAG, String(Date.now()));
      const p = insBackProgress;
      log(`insiders backfill: ${p.names} name(s) walked, ${p.added} new Form 4(s) queued`);
      return { ok: true, walked: p.names, queued: p.queued, added: p.added, noCik: p.noCik, failed: p.failed, days };
    } catch (e) {
      insLastErr = e && e.message;
      return { ok: false, error: insLastErr };
    } finally {
      insBackBusy = false;
      insBackProgress = null;
    }
  }

  function insUniScope(o) {
    if (o && Array.isArray(o.uni) && o.uni.length) return o;
    const uni = roster.tickers();
    return uni.length ? Object.assign({}, o || {}, { uni }) : (o || {});
  }

  function insidersStatus() {
    const s = store.insidersStatus();
    const all = store.insidersFeedCount({});
    const uni = roster.tickers();
    const shown = uni.length ? store.insidersFeedCount({ uni }) : all;
    return Object.assign({}, s, {
      busy: insBusy ? 1 : 0,
      lastErr: insLastErr,
      run: insStat,
      edgar: edgarStat,
      scope: { covered: uni.length, offUni: Math.max(0, all - shown) },
      backfill: {
        done: store.insidersMeta(INS_BACK_FLAG),
        busy: insBackBusy ? 1 : 0,
        progress: insBackProgress,
      },
      roster: roster.entries().length,
    });
  }

  function resetClusterMemo() {
    insClSeen = null;
    insLastTo.clear();
  }

  return {
    edgarTick,
    insidersQueueFrom,
    insidersParseTick,
    insidersBackfill,
    insiderClusterScan,
    insidersFeed: (o) => store.insidersFeed(insUniScope(o)),
    insidersFeedCount: (o) => store.insidersFeedCount(insUniScope(o)),
    insidersStatus,
    insidersTickerRoll: (tk, days) => store.insidersTickerRoll(tk, days),
    insidersClustersFor: (tks, since) => store.insidersClustersFor(tks, since),
    insidersRequeue: (all) => ({ ok: true, requeued: store.insidersRequeue(!!all) }),
    insidersScript: (tk, since) => store.insidersScript(tk, since),
    insidersFirst: (tk) => store.insidersFirst(tk),
    resetClusterMemo,
    isBusy: () => insBusy || insBackBusy || edgarBusy,
  };
}

module.exports = { createInsidersLane };
