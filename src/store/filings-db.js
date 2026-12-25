"use strict";
const path = require("path");
const { finalizeOn: t13fFinalizeOn, finalizeOrLanded: t13fFinalizeOrLanded, finalizeAsync: t13fFinalizeAsync } = require("../lib/t13ffin");

function createFilingsDbs(deps) {
  const { dataDir, insMemo, INS_CLUSTER_DAYS, INS_CLUSTER_MIN, INS_CLUSTER_SQL_MAX, insidersWhere, congressTokens } = deps;
  const t13fFile = path.join(dataDir, "whale13f.db");
  const congressFile = path.join(dataDir, "congress.db");
  const insidersFile = path.join(dataDir, "insiders.db");
  let t13f = null, congress = null, insiders = null;
  let insClusterMemo = null;

  const methods = {
    // ---- market-wide 13F holder index (build 2026.08.21-05) -----------------------------------
    // A SEPARATE SQLite file (whale13f.db) holding the SEC quarterly Form 13F structured data
    // set, boiled down to option C of the design fork: per (quarter, cusip) an exact aggregate
    // row (how many filers hold it, total common-line value) plus the top-N holders by value —
    // N capped (default 500) because nobody queries holder #501 and the cap saves ~40% of a
    // full two-quarter index. Two quarters kept (current + prior, for share-delta QoQ); older
    // quarters deleted at finalize. Separate file on purpose: droppable and rebuildable without
    // ever breathing near candles.db. Store owns schema + statements (the candle-archive
    // precedent); the poller owns download, unzip, parsing and the scale/dedupe rules.
    open13F() {
      if (t13f) return t13f;
      try {
        const { DatabaseSync } = require("node:sqlite");
        t13f = new DatabaseSync(t13fFile);
        t13f.exec("PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=67108864; PRAGMA busy_timeout=5000;");   // (2026-11-22) auto_vacuum FIRST: after WAL it read back 0 on a new file, so incremental_vacuum never reclaimed; journal_size_limit caps the WAL   // (-131) NORMAL: rebuildable index — see openAccounts for the trade-off
        t13f.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS agg(q TEXT, cusip TEXT, nFilers INTEGER, totVal REAL, PRIMARY KEY(q,cusip)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS top(q TEXT, cusip TEXT, rk INTEGER, cik INTEGER, name TEXT, value REAL, shares REAL, shOk INTEGER, PRIMARY KEY(q,cusip,rk)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS top_cik ON top(q, cusip, cik);`);
        return t13f;
      } catch (_) { t13f = null; return null; }
    },
    t13fReady() { try { return !!this.open13F(); } catch (_) { return false; } },
    t13fMeta(k) { const d = this.open13F(); if (!d) return null;
      try { const r = d.prepare("SELECT v FROM meta WHERE k=?").get(String(k)); return r ? r.v : null; } catch (_) { return null; } },
    t13fMetaSet(k, v) { const d = this.open13F(); if (!d) return;
      try { d.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(k), String(v)); } catch (_) {} },
    // Ingest staging: rebuilt fresh per run; a crashed ingest leaves only a dead staging table
    // that the next run drops — agg/top for already-finalized quarters are never touched mid-run.
    t13fIngestStart() { const d = this.open13F(); if (!d) return false;
      d.exec("DROP TABLE IF EXISTS stage; DROP TABLE IF EXISTS smult; DROP TABLE IF EXISTS snames; DROP TABLE IF EXISTS schosen;");
      d.exec(`CREATE TABLE stage(acc TEXT, cusip TEXT, value REAL, shares REAL, sh INTEGER, put INTEGER);
CREATE TABLE smult(acc TEXT PRIMARY KEY, mult REAL) WITHOUT ROWID;
CREATE TABLE snames(cik INTEGER PRIMARY KEY, name TEXT) WITHOUT ROWID;
CREATE TABLE schosen(acc TEXT PRIMARY KEY, cik INTEGER) WITHOUT ROWID;`);
      return true; },
    t13fStageRows(rows) { const d = this.open13F(); if (!d || !rows.length) return;
      const st = d.prepare("INSERT INTO stage VALUES(?,?,?,?,?,?)");
      d.exec("BEGIN");
      try { for (const r of rows) st.run(r.acc, r.cusip, r.value, r.shares, r.sh, r.put); d.exec("COMMIT"); }
      catch (e) { try { d.exec("ROLLBACK"); } catch (_) {} throw e; } },
    t13fStageMeta(mults, names, chosen) { const d = this.open13F(); if (!d) return;
      const sm = d.prepare("INSERT OR REPLACE INTO smult VALUES(?,?)");
      const sn = d.prepare("INSERT OR REPLACE INTO snames VALUES(?,?)");
      const sc = d.prepare("INSERT OR REPLACE INTO schosen VALUES(?,?)");
      d.exec("BEGIN");
      try {
        for (const [acc, m] of mults) sm.run(acc, m);
        for (const [cik, nm] of names) sn.run(+cik, String(nm).slice(0, 60));
        for (const [acc, cik] of chosen) sc.run(acc, +cik);
        d.exec("COMMIT");
      } catch (e) { try { d.exec("ROLLBACK"); } catch (_) {} throw e; } },
    // Pass 2 in SQL: chosen accessions only, common lines only, per-filer thousands correction, exact
    // aggregates over ALL holders, the capped rank table, keep-2 quarters, incremental vacuum. (audit-1030)
    // The statements moved, unchanged, to src/t13ffin.js finalizeOn, which the worker below runs too.
    t13fFinalize(q, cap) { const d = this.open13F(); if (!d) return { ok: false, error: "sqlite unavailable" };
      return t13fFinalizeOn(d, q, cap); },
    // (audit-1030) the same finalize on a worker thread's own connection (WAL): the ingest's ~20 s statement
    // pair no longer holds the event loop. The in-process call is the fallback when the worker can't start.
    t13fFinalizeAsync(q, cap) { const d = this.open13F(); if (!d) return Promise.resolve({ ok: false, error: "sqlite unavailable" });
      return t13fFinalizeAsync(t13fFile, q, cap, () => t13fFinalizeOrLanded(this.open13F(), q, cap)); },   // (audit-1030) a commit whose answer was lost is not re-run
    t13fQuarters() { const d = this.open13F(); if (!d) return [];
      try { return d.prepare("SELECT DISTINCT q FROM agg").all().map((r) => r.q)
        .sort((a, b) => (b.slice(3) + b.slice(1, 2)).localeCompare(a.slice(3) + a.slice(1, 2))); } catch (_) { return []; } },
    t13fAgg(q, cusip) { const d = this.open13F(); if (!d) return null;
      try { return d.prepare("SELECT nFilers, totVal FROM agg WHERE q=? AND cusip=?").get(q, cusip) || null; } catch (_) { return null; } },
    t13fTop(q, cusip, lim) { const d = this.open13F(); if (!d) return [];
      try { return d.prepare("SELECT rk, cik, name, value, shares, shOk FROM top WHERE q=? AND cusip=? ORDER BY rk LIMIT ?").all(q, cusip, lim | 0); } catch (_) { return []; } },
    t13fHolderRow(q, cusip, cik) { const d = this.open13F(); if (!d) return null;
      try { return d.prepare("SELECT value, shares, shOk FROM top WHERE q=? AND cusip=? AND cik=?").get(q, cusip, +cik) || null; } catch (_) { return null; } },

    // ---- INSIDERS: SEC Form 4 ownership documents (build 2026.08.27-38) ------------------------
    // A FOURTH sqlite file, for the same reason congress.db is a third: droppable and rebuildable
    // without touching anything expensive to refill. Shape deliberately mirrors the congress lane —
    // a `filing` row per accession with its own parse state, a `tx` row per transaction — because
    // the two feeds answer the same question about two different populations, and one shape means
    // one set of habits for reading them.
    //
    // What is NOT here, and the difference that matters: no amount bands and no derivation. A PTR
    // discloses a range; a Form 4 discloses shares and price. Every numeric column below is a
    // number the filer typed, and `value` is null wherever the form carried no price rather than
    // a computed zero.
    openInsiders() {
      if (insiders) return insiders;
      try {
        const { DatabaseSync } = require("node:sqlite");
        insiders = new DatabaseSync(insidersFile);
        insiders.exec("PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=67108864; PRAGMA busy_timeout=5000;");   // (2026-11-22) auto_vacuum FIRST: after WAL it read back 0 on a new file, so incremental_vacuum never reclaimed; journal_size_limit caps the WAL   // (-131) NORMAL, as whale13f.db
        insiders.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS filing(
  acc TEXT PRIMARY KEY, tk TEXT, form TEXT, filed INTEGER, url TEXT,
  issuer TEXT, period TEXT, owner TEXT, role TEXT, title TEXT,
  parsed INTEGER, nTx INTEGER, nDeriv INTEGER, tries INTEGER, pnote TEXT) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ins_fil_q ON filing(parsed, filed);
CREATE INDEX IF NOT EXISTS ins_fil_tk ON filing(tk, filed);
CREATE TABLE IF NOT EXISTS tx(
  acc TEXT, ln INTEGER, tk TEXT, txDate TEXT, code TEXT, act TEXT, ad TEXT,
  shares REAL, price REAL, value REAL, own REAL, dir TEXT, plan INTEGER, sec TEXT,
  kind TEXT, strike REAL, expiry TEXT, under TEXT,
  PRIMARY KEY(acc, ln)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ins_tx_tk ON tx(tk, txDate);
CREATE INDEX IF NOT EXISTS ins_tx_code ON tx(code, txDate);`);
        // Table II joins the same table rather than getting one of its own: a derivative
        // transaction IS a transaction, and splitting them would mean two queries behind one pager
        // and two definitions of "the set the rows come from". The columns are nullable and added
        // by the ALTER-that-may-fail migration the congress lane uses — on a fresh database they
        // come from the CREATE above once this has run, on an existing one they are added in place.
        //   kind   "S" a share transaction (Table I), "D" a derivative one (Table II)
        //   strike the exercise / conversion price. NOT a share price, which is why it is not in
        //          the price column: one column, one quantity.
        //   expiry when the derivative lapses. An option exercised weeks before it does is
        //          mechanical, not a view.
        //   under  what it converts into, and at what ratio — 1:1 is usual and not guaranteed.
        try { insiders.exec("ALTER TABLE tx ADD COLUMN kind TEXT"); } catch (_) {}
        try { insiders.exec("ALTER TABLE tx ADD COLUMN strike REAL"); } catch (_) {}
        try { insiders.exec("ALTER TABLE tx ADD COLUMN expiry TEXT"); } catch (_) {}
        try { insiders.exec("ALTER TABLE tx ADD COLUMN under TEXT"); } catch (_) {}
        try { insiders.exec("CREATE INDEX IF NOT EXISTS ins_tx_kind ON tx(kind, txDate)"); } catch (_) {}
        // One-time scrub of rows stored under a placeholder symbol. "NONE" and "N/A" are what a
        // filer writes when the issuer has no ticker, and an early build took them at their word:
        // the live tab carried rows for a company called NONE. The parser refuses them now, but a
        // fix at the pipe mouth cannot reach what is already on disk, and re-fetching thousands of
        // documents to correct a value we can identify in place would be silly. Flagged so it runs
        // once per volume; the filings themselves are kept, with the reason recorded.
        try {
          const bad = "('NONE','N/A','NA','N.A.','NULL','NIL','-','--','NOT APPLICABLE','NOT LISTED')";
          if (!insiders.prepare("SELECT v FROM meta WHERE k='symScrub1'").get()) {
            const n = insiders.prepare("DELETE FROM tx WHERE tk IS NULL OR upper(trim(tk)) IN " + bad).run();
            insiders.prepare("UPDATE filing SET nTx=0, pnote='issuer has no trading symbol (scrubbed)'"
              + " WHERE tk IS NULL OR upper(trim(tk)) IN " + bad).run();
            insiders.prepare("UPDATE filing SET tk=NULL WHERE upper(trim(COALESCE(tk,''))) IN " + bad).run();
            insiders.prepare("INSERT INTO meta(k,v) VALUES('symScrub1',?)").run(String((n && n.changes) || 0));
          }
        } catch (_) {}
        return insiders;
      } catch (_) { insiders = null; return null; }
    },
    insidersReady() { try { return !!this.openInsiders(); } catch (_) { return false; } },
    insidersMeta(k) { const d = this.openInsiders(); if (!d) return null;
      try { const r = d.prepare("SELECT v FROM meta WHERE k=?").get(String(k)); return r ? r.v : null; } catch (_) { return null; } },
    insidersMetaSet(k, v) { const d = this.openInsiders(); if (!d) return;
      try { d.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(k), String(v)); } catch (_) {} },
    // Discovery: the EDGAR atom rotation already sees every ownership filing on the roster, so it
    // queues them here. Idempotent, and pointedly does NOT touch parse state — the same accession
    // seen on ten rotations must not reset the work done on it, the lesson congressUpsertFilings
    // documents at length.
    insidersQueue(rows) { const d = this.openInsiders(); if (!d || !rows || !rows.length) return { seen: 0, added: 0 };
      const ins = d.prepare(`INSERT INTO filing(acc,tk,form,filed,url,issuer,period,owner,role,title,parsed,nTx,nDeriv,tries,pnote)
VALUES(?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,0,NULL,NULL,0,NULL)
ON CONFLICT(acc) DO UPDATE SET tk=excluded.tk, form=excluded.form, url=excluded.url,
  -- A known filing date is NEVER overwritten, only filled when missing. The first guard here was
  -- "don't let a zero clobber a good value", which reads right and does not hold: any nonsense
  -- positive number still won, and the two discovery paths (the atom rotation and the history
  -- walk) see the same accession repeatedly with independently-derived timestamps. EDGAR published
  -- the filing once; the first good value is the answer and a later pass has nothing to add.
  filed=CASE WHEN COALESCE(filing.filed,0)>0 THEN filing.filed ELSE excluded.filed END`);
      const had = d.prepare("SELECT 1 FROM filing WHERE acc=?");
      let added = 0;
      d.exec("BEGIN");
      try {
        for (const r of rows) {
          if (!r || !r.acc) continue;
          if (!had.get(String(r.acc))) added++;
          ins.run(String(r.acc), String(r.tk || "").toUpperCase(), String(r.form || ""), +r.filed || 0, r.url || null);
        }
        d.exec("COMMIT");
      } catch (e) { try { d.exec("ROLLBACK"); } catch (_) {} return { seen: rows.length, added: 0, error: e.message }; }
      return { seen: rows.length, added };
    },
    // The parse queue, oldest-filed first so a backlog drains in the order the market saw it.
    insidersPending(n) { const d = this.openInsiders(); if (!d) return [];
      try { return d.prepare("SELECT acc, tk, form, filed, url FROM filing WHERE parsed=0 AND COALESCE(tries,0) < 4 ORDER BY filed DESC LIMIT ?")
        .all(Math.max(1, Math.min(200, n | 0 || 20))); } catch (_) { return []; } },
    insidersBumpTry(acc) { const d = this.openInsiders(); if (!d) return;
      try { d.prepare("UPDATE filing SET tries=COALESCE(tries,0)+1 WHERE acc=?").run(String(acc)); } catch (_) {} },
    // parsed: 0 queued, 1 read with rows, 2 permanently unreadable. `pnote` carries WHY, so the
    // panel can break a failure count down into reasons instead of asking to be believed.
    insidersMark(acc, state, note) { const d = this.openInsiders(); if (!d) return;
      try { d.prepare("UPDATE filing SET parsed=?, pnote=? WHERE acc=?").run(state | 0, note || null, String(acc)); } catch (_) {} },
    insidersSave(acc, head, tx) { const d = this.openInsiders(); if (!d) return 0;
      const h = head || {};
      try {
        d.exec("BEGIN");
        // UPSERT, not a blind UPDATE. Save is only ever reached for an accession that came out of
        // the pending queue, so the filing row exists — but an UPDATE that matched nothing wrote
        // transactions belonging to no filing, and every read here JOINs the two, so those rows
        // existed and were invisible. A store should not have a call order that can orphan its own
        // writes; the insert branch also makes a direct save (a harness, a repair) self-consistent.
        d.prepare(`INSERT INTO filing(acc,tk,issuer,period,owner,role,title,parsed,nTx,nDeriv,form,filed,url,tries,pnote)
VALUES(?,?,?,?,?,?,?,1,?,?,NULL,0,NULL,0,NULL)
ON CONFLICT(acc) DO UPDATE SET tk=COALESCE(excluded.tk, filing.tk), issuer=excluded.issuer,
  period=excluded.period, owner=excluded.owner, role=excluded.role, title=excluded.title,
  parsed=1, nTx=excluded.nTx, nDeriv=excluded.nDeriv, pnote=NULL`)
          .run(String(acc), h.tk || null, h.issuer || null, h.period || null, h.owner || null, h.role || null, h.title || null,
            (tx || []).length, h.nDeriv | 0);
        d.prepare("DELETE FROM tx WHERE acc=?").run(String(acc));   // a re-parse REPLACES its rows, never doubles them
        insClusterMemo = null;   // (-130) the cluster spans read these rows
        const ins = d.prepare(`INSERT INTO tx(acc,ln,tk,txDate,code,act,ad,shares,price,value,own,dir,plan,sec,kind,strike,expiry,under)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const t of tx || [])
          ins.run(String(acc), t.ln | 0, h.tk || null, t.txDate || null, t.code || null, t.act || null, t.ad || null,
            t.shares == null ? null : +t.shares, t.price == null ? null : +t.price,
            t.value == null ? null : +t.value, t.own == null ? null : +t.own,
            t.dir || null, t.plan == null ? null : (t.plan ? 1 : 0), t.sec || null,
            // Rows written before Table II was read carry no kind. They are all share rows, but
            // they are not LABELLED as such, and a kind filter that silently swallowed them would
            // make the tab quietly lose history. Defaulted here on write; read-side treats a null
            // kind as a share row for the same reason.
            t.kind || "S", t.strike == null ? null : +t.strike, t.expiry || null, t.under || null);
        d.exec("COMMIT");
        return (tx || []).length;
      } catch (_e) { try { d.exec("ROLLBACK"); } catch (_) {} return 0; }
    },
    // Search tokens: every word must appear somewhere in the row, in any order — a person is
    // written "Tan Lip-Bu" on one form and "TAN LIP BU" on another, and one LIKE over the whole
    // phrase fails on exactly the way a reader types a name.
    // (2026-11-26) chart scripts' data(): one ticker's open-market purchases (P) and sales (S) of common stock, timed by
    // when EDGAR published the filing (what a reader could know then), oldest first: [{t, code, value}].
    insidersScript(tk, since) { const d = this.openInsiders(); if (!d || !tk) return [];
      try { return d.prepare("SELECT f.filed t, t.code code, t.value value FROM tx t JOIN filing f ON f.acc=t.acc WHERE f.parsed=1 AND t.tk=? AND f.filed>=? AND t.code IN ('P','S') AND COALESCE(t.kind,'S')='S' ORDER BY f.filed")
        .all(String(tk).toUpperCase(), Math.trunc(+since || 0)).map((r) => ({ t: +r.t, code: r.code, value: r.value == null ? null : +r.value })); }
      catch (_) { return []; } },
    // the earliest parsed filing held for a ticker (ms), or null: where its collected history starts
    insidersFirst(tk) { const d = this.openInsiders(); if (!d || !tk) return null;
      try { const r = d.prepare("SELECT MIN(filed) t FROM filing WHERE parsed=1 AND tk=?").get(String(tk).toUpperCase()); return r && r.t != null ? +r.t : null; }
      catch (_) { return null; } },
    insidersFeed(opt) { const d = this.openInsiders(); if (!d) return [];
      const o = opt || {}, b = insidersWhere(this.insidersClusterOpt(opt));
      const lim = Math.max(1, Math.min(500, (opt && opt.limit) | 0 || 50));
      const off = Math.max(0, (opt && opt.offset) | 0);
      // Sort in SQL from a closed WHITELIST — a header click orders the whole result set, not the
      // page that happens to be loaded, and a sort key can never reach the query as text.
      const SORTS = { filed: "f.filed", traded: "t.txDate", ticker: "t.tk", owner: "f.owner",
        // ROLE sorts on what the column SHOWS — the title, falling back to the boxes — so one
        // person's job groups together instead of every row collating under "director · officer".
        role: "COALESCE(NULLIF(f.title,''), f.role)", act: "t.code", shares: "t.shares", price: "t.price", value: "t.value",
        kind: "COALESCE(t.kind,'S')", strike: "t.strike", expiry: "t.expiry",
        own: "t.own", plan: "t.plan", issuer: "f.issuer", sec: "t.sec", form: "f.form",
        // Position change: what the trade did to their holding. Null-safe — a row with no
        // post-transaction figure sorts as unknown rather than as zero.
        pct: "CASE WHEN t.own IS NULL OR t.shares IS NULL OR t.own<=0 THEN NULL ELSE t.shares/t.own END" };
      const col = SORTS[opt && opt.sort] || SORTS.filed;
      const dir = ((opt && opt.dir) == null || Number.isNaN(+(opt && opt.dir)) ? -1 : +opt.dir) < 0 ? "DESC" : "ASC";
      // (audit 2026-12-21) The tab's default view (codes P,S, newest filed first) was read off the code index: every P
      // and S row ever kept, joined and sorted for one page (~120 ms at 120k rows). Unary + takes the code index away,
      // so the filed-date index is walked newest first and stops at the page. Only for a common code with no narrower
      // filter: a rare code, a date range or a cluster span is still found faster through its own index.
      const walk = col === SORTS.filed && !o.cluster && !o.ticker && !o.from && !o.to && !o.minValue && !o.q && !o.role && !o.plan && o.kind !== "D"
        && /(^|,)\s*[PSMFA]\s*(,|$)/i.test(String(o.codes || ""));
      const where = walk ? b.where.replace("t.code IN (", "+t.code IN (") : b.where;
      // NULLS LAST in BOTH directions, which is not what SQL does by default (ascending puts them
      // first). A blank price means the form carried none, and floating those to the top of a
      // "cheapest first" sort buries every row the reader asked to see under the rows that have no
      // answer at all. Unknown belongs at the bottom whichever way the column is pointing.
      try { return d.prepare(`SELECT f.acc, f.tk, f.form, f.filed, f.url, f.issuer, f.period, f.owner, f.role, f.title,
        f.nDeriv, t.ln, t.txDate, t.code, t.act, t.ad, t.shares, t.price, t.value, t.own, t.dir, t.plan, t.sec,
        COALESCE(t.kind,'S') kind, t.strike, t.expiry, t.under
        FROM tx t JOIN filing f ON f.acc=t.acc WHERE ${where}
        ORDER BY ${col} ${dir} NULLS LAST, f.filed DESC, t.acc DESC, t.ln LIMIT ? OFFSET ?`)
        .all(...b.args, lim, off); } catch (_) { return []; } },
    insidersFeedCount(opt) { const d = this.openInsiders(); if (!d) return 0;
      return insMemo(d, "n:" + JSON.stringify(opt || {}), () => {
        const b = insidersWhere(this.insidersClusterOpt(opt));
        try { const r = d.prepare(`SELECT COUNT(*) n FROM tx t JOIN filing f ON f.acc=t.acc WHERE ${b.where}`).get(...b.args);
          return (r && r.n) || 0; } catch (_) { return 0; } }); },
    // Coverage, stated rather than implied: how many filings are known, read, queued or failed,
    // and what the transaction mix looks like. The tab shows this so "few rows" can be told apart
    // from "the lane is stalled".
    insidersStatus() { const d = this.openInsiders(); if (!d) return { ready: 0 };
      return insMemo(d, "status", () => this.insidersStatusNow(d)); },
    insidersStatusNow(d) {
      const one =(sql, ...a) => { try { return d.prepare(sql).get(...a) || {}; } catch (_) { return {}; } };
      const all = (sql, ...a) => { try { return d.prepare(sql).all(...a) || []; } catch (_) { return []; } };
      const f = one("SELECT COUNT(*) n, SUM(parsed=1) done, SUM(parsed=0) queued, SUM(parsed=2) failed FROM filing");
      const t = one("SELECT COUNT(*) n, COUNT(DISTINCT tk) names, SUM(price IS NULL) noPrice FROM tx");
      // Filings read but carrying no rows, broken out: an issuer with no ticker and an option-only
      // Form 4 are both "read, nothing to show", and a reader looking at a thin tab deserves to
      // know which. Counted from the reason the parse recorded, not re-derived.
      const noSym = one("SELECT COUNT(*) n FROM filing WHERE pnote LIKE 'issuer has no trading symbol%'");
      return { ready: 1,
        filings: { n: f.n || 0, done: f.done || 0, queued: f.queued || 0, failed: f.failed || 0, noSym: noSym.n || 0 },
        tx: { n: t.n || 0, names: t.names || 0, noPrice: t.noPrice || 0 },
        codes: all("SELECT code, COUNT(*) n FROM tx GROUP BY code ORDER BY n DESC LIMIT 12"),
        notes: all("SELECT pnote note, COUNT(*) n FROM filing WHERE pnote IS NOT NULL GROUP BY pnote ORDER BY n DESC LIMIT 8"),
        last: (one("SELECT MAX(filed) m FROM filing").m) || null,
        lastParse: this.insidersMeta("lastParse") };
    },
    // Per-ticker roll-up for the markets drawer: net decision flow over a window, buys and sells
    // counted separately because a net figure hides that both happened.
    insidersTickerRoll(tk, days) { const d = this.openInsiders(); if (!d || !tk) return null;
      const since = new Date(Date.now() - Math.max(1, days || 90) * 86400000).toISOString().slice(0, 10);
      // The dollar sums skip rows the form gave no price for, and nPx counts how many were skipped.
      // Coalescing those to 0 inside the SUM reported "$0 of sales" for a sale that happened at a
      // price the filing footnoted — a number that reads as a fact and is not one. With no priced
      // row at all the sum is NULL, so the caller shows a dash rather than a zero.
      try { const r = d.prepare(`SELECT SUM(code='P') nBuy, SUM(code='S') nSell,
          SUM(CASE WHEN code='P' AND value IS NOT NULL THEN value END) buyVal,
          SUM(CASE WHEN code='S' AND value IS NOT NULL THEN value END) sellVal,
          SUM(value IS NULL) nNoPx,
          COUNT(DISTINCT acc) nFil
          FROM tx WHERE tk=? AND txDate>=? AND code IN ('P','S')`).get(String(tk).toUpperCase(), since);
        return r && r.nFil ? Object.assign({ tk: String(tk).toUpperCase(), days: days || 90 }, r) : null;
      } catch (_) { return null; } },
    // ---- insider cluster buys (build 2026.10.15-130) --------------------------------------------
    // A ticker where >= INS_CLUSTER_MIN distinct insiders made OPEN-MARKET PURCHASES (code P) within
    // INS_CLUSTER_DAYS calendar days: several people buying with their own money at once, the
    // rarest and strongest read this lane has (one buy can be anything; three is a view). Each
    // qualifying window [d-9, d] (d a purchase day, tightened to its first buy) merges with any
    // window it overlaps into one SPAN, so every P row inside a span sits in a window with >= 3
    // distinct buyers. Distinct = the filing's owner as the feed attributes it (a joint filing is its
    // first-named owner). One ordered scan of the P rows — the rarest code — memoized until the next
    // save or requeue. value = the priced P dollars inside the span (null when none was priced).
    insidersClusters() { const d = this.openInsiders(); if (!d) return { spans: [], days: INS_CLUSTER_DAYS, min: INS_CLUSTER_MIN };
      if (insClusterMemo) return insClusterMemo;
      let rows;
      try { rows = d.prepare(`SELECT t.tk tk, t.txDate dt, f.owner owner, t.value value FROM tx t JOIN filing f ON f.acc=t.acc
        WHERE f.parsed=1 AND t.code='P' AND t.tk IS NOT NULL AND t.txDate IS NOT NULL AND f.owner IS NOT NULL
        ORDER BY t.tk, t.txDate`).all(); } catch (_) { rows = []; }
      const dayOf = (s) => Math.floor(Date.parse(String(s).slice(0, 10) + "T00:00:00Z") / 86400000);
      const spans = [];
      for (let a = 0; a < rows.length;) {
        let b = a; while (b < rows.length && rows[b].tk === rows[a].tk) b++;
        const R = rows.slice(a, b).map((r) => ({ d: dayOf(r.dt), dt: String(r.dt).slice(0, 10), o: String(r.owner).trim().toUpperCase(), v: r.value }))
          .filter((r) => Number.isFinite(r.d));
        const cnt = new Map(); let lo = 0, cur = null;
        for (let i = 0; i < R.length; i++) {
          cnt.set(R[i].o, (cnt.get(R[i].o) || 0) + 1);
          while (R[lo].d < R[i].d - (INS_CLUSTER_DAYS - 1)) { const k = R[lo].o, n = cnt.get(k) - 1; if (n) cnt.set(k, n); else cnt.delete(k); lo++; }
          // only on the LAST row of a day, so a same-day run is judged once with every buyer of that day in
          if (i + 1 < R.length && R[i + 1].d === R[i].d) continue;
          if (cnt.size < INS_CLUSTER_MIN) continue;
          if (cur && R[lo].d <= cur.toD) { cur.toD = R[i].d; cur.to = R[i].dt; }
          else { cur = { tk: rows[a].tk, from: R[lo].dt, to: R[i].dt, fromD: R[lo].d, toD: R[i].d }; spans.push(cur); }
        }
        for (const s of spans) if (s.tk === rows[a].tk && s.owners == null) {
          const own = new Set(); let val = null;
          for (const r of R) if (r.d >= s.fromD && r.d <= s.toD) { own.add(r.o); if (r.v != null) val = (val || 0) + r.v; }
          s.owners = own.size; s.value = val; delete s.fromD; delete s.toD;
        }
        a = b;
      }
      spans.sort((x, y) => (y.to > x.to ? 1 : y.to < x.to ? -1 : 0));   // newest first
      insClusterMemo = { spans, days: INS_CLUSTER_DAYS, min: INS_CLUSTER_MIN };
      return insClusterMemo;
    },
    // opt.cluster -> opt.spans (the newest INS_CLUSTER_SQL_MAX spans: the SQL OR-list stays bounded).
    insidersClusterOpt(opt) {
      if (!opt || !opt.cluster) return opt;
      return Object.assign({}, opt, { spans: this.insidersClusters().spans.slice(0, INS_CLUSTER_SQL_MAX) });
    },
    // The spans touching `tickers` (the page's), newest first per ticker — what the client flags.
    insidersClustersFor(tickers, sinceDay) {
      const want = new Set((tickers || []).map((t) => String(t || "").toUpperCase()));
      const out = {};
      for (const s of this.insidersClusters().spans) {
        if (!want.has(String(s.tk).toUpperCase())) continue;
        if (sinceDay && s.to < sinceDay) continue;
        (out[s.tk] = out[s.tk] || []).push({ from: s.from, to: s.to, n: s.owners, value: s.value });
      }
      return out;
    },
    insidersRequeue(all) { const d = this.openInsiders(); if (!d) return 0;
      insClusterMemo = null;
      try { const r = d.prepare(all ? "UPDATE filing SET parsed=0, tries=0, pnote=NULL"
        : "UPDATE filing SET parsed=0, tries=0, pnote=NULL WHERE parsed=2").run();
        return r && r.changes != null ? r.changes : 0; } catch (_) { return 0; } },
    // ---- congressional disclosure index (build 2026.08.24-02) ---------------------------------
    // Phase 1 of the CONGRESS lane. A THIRD sqlite file, separate from whale13f.db for exactly the
    // reason that one is separate from candles.db: droppable and rebuildable without breathing near
    // anything expensive to refill. This phase stores the House Clerk's FILING INDEX only — who
    // filed what, when, and where the source document lives. No transaction is parsed out of a PTR
    // yet; that is phase 2, and `parsed`/`nTx` are carried NOW so phase 2 needs no migration.
    // Two deliberate departures from the 13F index:
    //   - no keep-N eviction. A decade of every member's filings is megabytes, and the history IS
    //     the product here (a 13F index only ever gets asked about the newest two quarters).
    //   - re-ingest never clobbers parse state. The Clerk republishes the same annual ZIP daily, so
    //     the upsert refreshes index fields and leaves `parsed`/`nTx` alone — otherwise every daily
    //     sync would silently reset phase 2's work back to the queue.
    openCongress() {
      if (congress) return congress;
      try {
        const { DatabaseSync } = require("node:sqlite");
        congress = new DatabaseSync(congressFile);
        congress.exec("PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=67108864; PRAGMA busy_timeout=5000;");   // (2026-11-22) auto_vacuum FIRST: after WAL it read back 0 on a new file, so incremental_vacuum never reclaimed; journal_size_limit caps the WAL   // (-131) NORMAL, as whale13f.db
        congress.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS filing(
  id TEXT PRIMARY KEY, chamber TEXT, docId TEXT, yr INTEGER,
  member TEXT, lname TEXT, fname TEXT, suffix TEXT, state TEXT, dist TEXT,
  type TEXT, typeRaw TEXT, filed TEXT, url TEXT, amends TEXT,
  parsed INTEGER, nTx INTEGER, tries INTEGER, pnote TEXT) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS fil_dt ON filing(filed);
CREATE INDEX IF NOT EXISTS fil_ty ON filing(type, filed);
CREATE TABLE IF NOT EXISTS tx(
  fid TEXT, ln INTEGER, owner TEXT, asset TEXT, ticker TEXT, act TEXT,
  txDate TEXT, notified TEXT, loAmt REAL, hiAmt REAL,
  tkSrc TEXT, atype TEXT, src TEXT, cmt TEXT, PRIMARY KEY(fid, ln)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS tx_tk ON tx(ticker, txDate);
CREATE TABLE IF NOT EXISTS watch(member TEXT PRIMARY KEY, at INTEGER, notify INTEGER) WITHOUT ROWID;`);
        // Phase 2 adds a retry counter to a table that already holds rows in production, so the
        // migration is an ALTER that is allowed to fail: on a fresh database the column comes from
        // the CREATE above once this line has run, and on an existing one it is added in place.
        try { congress.exec("ALTER TABLE filing ADD COLUMN tries INTEGER"); } catch (_) {}
        // Why a filing failed, so "222 unreadable" can be broken down instead of believed.
        try { congress.exec("ALTER TABLE filing ADD COLUMN pnote TEXT"); } catch (_) {}
        // How a ticker was arrived at: "form" (the parenthetical the filer wrote) or "name"
        // (resolved from the issuer name against the universe). Two different strengths of claim,
        // so they are stored apart and rendered apart rather than blurred into one column.
        try { congress.exec("ALTER TABLE tx ADD COLUMN tkSrc TEXT"); } catch (_) {}
        // The form's own asset-type code: what kind of thing was traded, and therefore whether a
        // ticker could exist for it at all.
        try { congress.exec("ALTER TABLE tx ADD COLUMN atype TEXT"); } catch (_) {}
        // Where a row came from: the PDF's own text layer, or OCR of a photographed page. A weaker
        // provenance, so it is stored rather than blended in.
        try { congress.exec("ALTER TABLE tx ADD COLUMN src TEXT"); } catch (_) {}
        // (-131) The Senate joins the lane. `chamber` has been on the filing row since phase 1 and the
        // House ingest always wrote "H", so this is a safety net, not a migration of meaning: any row
        // carrying no chamber can only have come from the House path. Idempotent — a no-op on every
        // boot after the first. `cmt` holds the Senate PTR's free-text comment column (the House
        // form has none, so it stays null there).
        try { congress.exec("UPDATE filing SET chamber='H' WHERE chamber IS NULL OR chamber=''"); } catch (_) {}
        try { congress.exec("ALTER TABLE tx ADD COLUMN cmt TEXT"); } catch (_) {}
        try { congress.exec("CREATE INDEX IF NOT EXISTS fil_ch ON filing(chamber, filed)"); } catch (_) {}
        return congress;
      } catch (_) { congress = null; return null; }
    },
    congressReady() { try { return !!this.openCongress(); } catch (_) { return false; } },
    congressMeta(k) { const d = this.openCongress(); if (!d) return null;
      try { const r = d.prepare("SELECT v FROM meta WHERE k=?").get(String(k)); return r ? r.v : null; } catch (_) { return null; } },
    congressMetaSet(k, v) { const d = this.openCongress(); if (!d) return;
      try { d.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(k), String(v)); } catch (_) {} },
    // Idempotent by doc id: the SAME index re-ingested changes nothing but the refreshed columns.
    // parsed/nTx are pointedly absent from the DO UPDATE list — see the note above.
    congressUpsertFilings(rows) { const d = this.openCongress(); if (!d || !rows || !rows.length) return { seen: 0, added: 0 };
      const ins = d.prepare(`INSERT INTO filing(id,chamber,docId,yr,member,lname,fname,suffix,state,dist,type,typeRaw,filed,url,amends,parsed,nTx)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(id) DO UPDATE SET member=excluded.member, lname=excluded.lname, fname=excluded.fname,
  suffix=excluded.suffix, state=excluded.state, dist=excluded.dist, type=excluded.type,
  typeRaw=excluded.typeRaw, url=excluded.url,
  -- a re-sync must never DOWNGRADE a date: if today's index row has an unreadable FilingDate but
  -- a previous run read one, the good value stands rather than being blanked.
  filed=CASE WHEN excluded.filed<>'' THEN excluded.filed ELSE filing.filed END`);
      const had = d.prepare("SELECT 1 FROM filing WHERE id=?");
      let added = 0;
      d.exec("BEGIN");
      try {
        for (const r of rows) {
          if (!had.get(r.id)) added++;
          ins.run(r.id, r.chamber, r.docId, r.yr | 0, r.member, r.lname, r.fname, r.suffix || "",
            r.state || "", r.dist || "", r.type, r.typeRaw || "", r.filed, r.url == null ? null : r.url,
            r.amends || null, r.parsed == null ? null : r.parsed | 0, r.nTx == null ? null : r.nTx | 0);
        }
        d.exec("COMMIT");
      } catch (e) { try { d.exec("ROLLBACK"); } catch (_) {} throw e; }
      return { seen: rows.length, added };
    },
    // (-131) `chamber` ("H" | "S", absent = both) scopes every count to the tab's House/Senate filter.
    congressCounts(chamber) { const d = this.openCongress(); if (!d) return null;
      const ch = chamber === "H" || chamber === "S" ? chamber : null;
      const w = (pre) => (ch ? (pre ? " AND " : " WHERE ") + "chamber=?" : "");
      const a1 = ch ? [ch] : [];
      try {
        const a = d.prepare("SELECT COUNT(*) n, COUNT(DISTINCT member) members, MIN(filed) first, MAX(filed) last FROM filing" + w(false)).get(...a1) || {};
        const p = d.prepare("SELECT COUNT(*) n FROM filing WHERE type='ptr'" + w(true)).get(...a1) || {};
        const q = d.prepare("SELECT COUNT(*) n FROM filing WHERE type='ptr' AND parsed=0" + w(true)).get(...a1) || {};
        // Blank filing dates are a real condition in the live index, so they get a number rather
        // than showing up only as a dash where the earliest filing should be.
        const nd = d.prepare("SELECT COUNT(*) n FROM filing WHERE (filed IS NULL OR filed='')" + w(true)).get(...a1) || {};
        const f2 = d.prepare("SELECT MIN(filed) first FROM filing WHERE filed<>''" + w(true)).get(...a1) || {};
        // (-131) Senate paper filings: listed with a link, never parsed (image pages, no text layer)
        const pp = d.prepare("SELECT COUNT(*) n FROM filing WHERE typeRaw='paper'" + w(true)).get(...a1) || {};
        return { n: a.n || 0, members: a.members || 0, first: f2.first || null, last: a.last || null,
          ptr: p.n || 0, pending: q.n || 0, noDate: nd.n || 0, paper: pp.n || 0 };
      } catch (_) { return null; } },
    congressYears() { const d = this.openCongress(); if (!d) return [];
      try { return d.prepare("SELECT yr, COUNT(*) n FROM filing GROUP BY yr ORDER BY yr DESC").all(); } catch (_) { return []; } },
    // ---- phase 2: the parse queue and what comes out of it ------------------------------------
    // parsed: 0 pending · 1 parsed · 2 unreadable (permanent — a scanned filing never becomes
    // readable by trying again). `tries` counts TRANSIENT failures only, so a network blip retries
    // and a scan does not burn fetches forever.
    congressQueue(limit, maxTries) { const d = this.openCongress(); if (!d) return [];
      // (-131) House only: a Senate row's url is an HTML page behind the eFD agreement, read by its own lane
      try { return d.prepare("SELECT id, yr, url, member, filed, state, dist, pnote FROM filing WHERE type='ptr' AND parsed=0 AND url IS NOT NULL"
        + " AND COALESCE(chamber,'H')='H' AND (tries IS NULL OR tries < ?) ORDER BY filed DESC, id DESC LIMIT ?")
        .all(maxTries == null ? 5 : maxTries | 0, Math.max(1, Math.min(500, limit | 0 || 25))); } catch (_) { return []; } },
    // The OCR queue is the SCANNED pile — filings the text parser correctly gave up on. Ordered
    // newest first, and skipping any that OCR has already been tried on, so a run resumes rather
    // than grinding the same documents.
    congressOcrQueue(limit) { const d = this.openCongress(); if (!d) return [];
      try { return d.prepare("SELECT id, yr, url, member, filed, state, dist FROM filing"
        + " WHERE type='ptr' AND parsed=2 AND url IS NOT NULL AND COALESCE(chamber,'H')='H' AND (pnote IS NULL OR pnote NOT LIKE 'ocr%')"
        + " ORDER BY filed DESC, id DESC LIMIT ?").all(Math.max(1, Math.min(200, limit | 0 || 20))); }
      catch (_) { return []; } },
    // (-131) The Senate's electronic PTRs: parse-pending rows the Senate lane reads (HTML, not PDF).
    congressSenateQueue(limit, maxTries) { const d = this.openCongress(); if (!d) return [];
      try { return d.prepare("SELECT id, yr, url, member, filed, state, dist, chamber FROM filing WHERE chamber='S' AND type='ptr'"
        + " AND parsed=0 AND COALESCE(typeRaw,'')<>'paper' AND url IS NOT NULL AND (tries IS NULL OR tries < ?) ORDER BY filed DESC, id DESC LIMIT ?")
        .all(maxTries == null ? 5 : maxTries | 0, Math.max(1, Math.min(200, limit | 0 || 40))); } catch (_) { return []; } },
    // (-131) Senate paper filings — image pages, listed with their link and a "paper" flag, newest first.
    congressPaper(opt) { const d = this.openCongress(); if (!d) return [];
      const o = opt || {}, where = ["typeRaw='paper'"], args = [];
      for (const tok of congressTokens(o.q)) { where.push("member LIKE ?"); args.push("%" + tok + "%"); }
      if (o.starred) where.push("member IN (SELECT member FROM watch)");
      try { return d.prepare(`SELECT id, chamber, member, filed, url FROM filing WHERE ${where.join(" AND ")}
        ORDER BY filed DESC, id DESC LIMIT ?`).all(...args, Math.max(1, Math.min(100, o.limit | 0 || 12))); } catch (_) { return []; } },
    // (-135) parse state of the given filing ids (id -> parsed), for the Senate fallback feed: a filing the
    // primary path already read is never overwritten by a third party's transcription of it.
    congressFilingState(ids) { const d = this.openCongress(); const out = new Map(); if (!d || !ids || !ids.length) return out;
      try { const q = d.prepare("SELECT parsed FROM filing WHERE id=?");
        for (const id of ids) { const r = q.get(String(id)); if (r) out.set(String(id), r.parsed == null ? 0 : r.parsed | 0); } } catch (_) {}
      return out; },
    congressSaveTx(fid, rows) { const d = this.openCongress(); if (!d) return 0;
      const del = d.prepare("DELETE FROM tx WHERE fid=?");
      const ins = d.prepare("INSERT INTO tx(fid,ln,owner,asset,ticker,act,txDate,notified,loAmt,hiAmt,tkSrc,atype,src,cmt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
      const mark = d.prepare("UPDATE filing SET parsed=1, nTx=?, tries=0 WHERE id=?");
      d.exec("BEGIN");
      try {
        del.run(String(fid));                          // re-parsing a filing replaces its rows wholesale
        rows.forEach((r, i) => ins.run(String(fid), i, r.owner, String(r.asset).slice(0, 160), r.ticker,
          r.act, r.txDate, r.notified, r.loAmt == null ? null : +r.loAmt, r.hiAmt == null ? null : +r.hiAmt,
          r.tkSrc || (r.ticker ? "form" : null), r.atype || null, r.src || "pdf", r.cmt == null ? null : String(r.cmt).slice(0, 200)));
        mark.run(rows.length, String(fid));
        d.exec("COMMIT");
      } catch (e) { try { d.exec("ROLLBACK"); } catch (_) {} throw e; }
      return rows.length; },
    // Rows whose ticker was never resolved, so an IMPROVED resolver can be applied to filings that
    // are already parsed. Without this the fix only reaches documents fetched after the deploy and
    // every historical row keeps its dash forever — re-parsing to get it would re-download
    // thousands of PDFs to re-derive text that is already stored.
    congressUnresolved(lim) { const d = this.openCongress(); if (!d) return [];
      try { return d.prepare("SELECT fid, ln, asset FROM tx WHERE (ticker IS NULL OR ticker='') AND " +
        "(tkSrc IS NULL OR tkSrc<>'n/a') AND asset IS NOT NULL LIMIT ?")
        .all(Math.max(1, Math.min(20000, +lim || 5000))); } catch (_) { return []; } },
    congressSetTicker(fid, ln, ticker) { const d = this.openCongress(); if (!d) return 0;
      try { return d.prepare("UPDATE tx SET ticker=?, tkSrc='name' WHERE fid=? AND ln=? AND (ticker IS NULL OR ticker='')")
        .run(String(ticker), String(fid), +ln).changes || 0; } catch (_) { return 0; } },
    congressMarkUnreadable(fid, note) { const d = this.openCongress(); if (!d) return;
      try { d.prepare("UPDATE filing SET parsed=2, nTx=0, pnote=? WHERE id=?").run(note || null, String(fid)); } catch (_) {} },
    congressNote(fid, note) { const d = this.openCongress(); if (!d) return;
      try { d.prepare("UPDATE filing SET pnote=? WHERE id=?").run(note || null, String(fid)); } catch (_) {} },
    // Undo a verdict. A filing marked unreadable by a BUG must be able to come back — otherwise a
    // classification mistake is permanent, which is exactly the trap 222 "scans" walked into.
    congressRequeue(which) { const d = this.openCongress(); if (!d) return 0;
      try {
        const sql = which === "all"
          ? "UPDATE filing SET parsed=0, tries=0, pnote=NULL WHERE type='ptr' AND COALESCE(typeRaw,'')<>'paper' AND (parsed<>1 OR COALESCE(nTx,0)=0)"
          : "UPDATE filing SET parsed=0, tries=0, pnote=NULL WHERE type='ptr' AND parsed=2 AND COALESCE(typeRaw,'')<>'paper'";
        const r = d.prepare(sql).run();
        return r && r.changes != null ? r.changes : 0;
      } catch (_) { return 0; } },
    // (-131) The extractor fix's one-time recovery: House filings the OLD text reader condemned —
    // "scanned-image" (the e-filed 2026 PTRs carry a small logo image, and their text sat in streams
    // the reader could not inflate), "pdf-but-no-text", and the OCR lane's empty verdicts on those
    // same documents — go back on the parse queue, newest first and at most `limit` of them, so the
    // normal daily cap and per-fetch pacing drain them. The old note rides along behind "rq131:" so
    // a genuine scan the new reader still cannot read gets its OCR verdict back instead of being
    // OCR'd a second time. Paper (typeRaw) rows and filings OCR actually read are never touched.
    congressRequeueExtract(limit) { const d = this.openCongress(); if (!d) return 0;
      try {
        const r = d.prepare("UPDATE filing SET parsed=0, tries=0, pnote='rq131:' || COALESCE(pnote,'') WHERE id IN ("
          + "SELECT id FROM filing WHERE type='ptr' AND parsed=2 AND COALESCE(chamber,'H')='H' AND COALESCE(typeRaw,'')<>'paper'"
          + " AND (pnote LIKE 'scanned-image%' OR pnote LIKE 'pdf-but-no-text%' OR pnote LIKE 'ocr-no-usable-image%'"
          + " OR pnote LIKE 'ocr-nothing-passed-validation%') ORDER BY filed DESC, id DESC LIMIT ?)").run(Math.max(1, Math.min(5000, limit | 0 || 1000)));
        return r && r.changes != null ? r.changes : 0;
      } catch (_) { return 0; } },
    // The failure breakdown. "unreadable" is a verdict, not a reason; this is the reason.
    congressNotes(chamber) { const d = this.openCongress(); if (!d) return [];
      const ch = chamber === "H" || chamber === "S" ? chamber : null;
      try { return d.prepare("SELECT CASE WHEN instr(pnote,':')>0 THEN substr(pnote,1,instr(pnote,':')-1) ELSE pnote END note,"
        + " COUNT(*) n, MAX(pnote) sample FROM filing"
        + " WHERE type='ptr' AND pnote IS NOT NULL" + (ch ? " AND chamber=?" : "") + " GROUP BY note ORDER BY n DESC LIMIT 8").all(...(ch ? [ch] : [])); } catch (_) { return []; } },
    congressBumpTry(fid) { const d = this.openCongress(); if (!d) return;
      try { d.prepare("UPDATE filing SET tries=COALESCE(tries,0)+1 WHERE id=?").run(String(fid)); } catch (_) {} },
    // (2026-11-26) chart scripts' data(): one ticker's congressional trades by the day the PTR was filed (when the market
    // learned), oldest first: [{d: 'YYYY-MM-DD', side: 'P' | 'S', mid}] (mid: the middle of the form's dollar range).
    congressScript(tk, sinceDay) { const d = this.openCongress(); if (!d || !tk) return [];
      try { return d.prepare("SELECT f.filed d, t.act act, t.loAmt lo, t.hiAmt hi FROM tx t JOIN filing f ON f.id=t.fid WHERE f.parsed=1 AND t.ticker=? AND f.filed>=? ORDER BY f.filed")
        .all(String(tk).toUpperCase(), String(sinceDay || "")).map((r) => {
          // (audit 2026-12-21) the parsers store "buy" / "sell" / "sell-partial" (compute.PTR_ACT), never the form's P / S:
          // reading only the letters dropped every purchase, so congress.buys was always empty
          const a = String(r.act || "").trim().toLowerCase(), side = /^(buy|p)/.test(a) ? "P" : /^s/.test(a) ? "S" : null;
          const lo = Number.isFinite(+r.lo) && r.lo != null ? +r.lo : null, hi = Number.isFinite(+r.hi) && r.hi != null ? +r.hi : null;
          return { d: String(r.d || ""), side, mid: lo != null && hi != null ? (lo + hi) / 2 : lo != null ? lo : hi };
        }).filter((r) => r.side && /^\d{4}-\d{2}-\d{2}/.test(r.d)); }
      catch (_) { return []; } },
    // the filing date of the earliest parsed PTR trade held for a ticker ('YYYY-MM-DD'), or null
    congressFirst(tk) { const d = this.openCongress(); if (!d || !tk) return null;
      try { const r = d.prepare("SELECT MIN(f.filed) d FROM tx t JOIN filing f ON f.id=t.fid WHERE f.parsed=1 AND t.ticker=?").get(String(tk).toUpperCase()); return r && r.d ? String(r.d) : null; }
      catch (_) { return null; } },
    // The feed: transactions newest-FILED first, because the filing date is when the market learned.
    congressFeed(opt) { const d = this.openCongress(); if (!d) return [];
      const o = opt || {}, where = ["f.parsed=1"], args = [];
      if (o.chamber === "H" || o.chamber === "S") { where.push("f.chamber=?"); args.push(o.chamber); }   // (-131)
      if (o.ticker) { where.push("t.ticker=?"); args.push(String(o.ticker).toUpperCase()); }
      if (o.since) { where.push("f.filed>=?"); args.push(String(o.since)); }
      // Search runs in SQL, over every parsed transaction. Filtering the loaded page in the browser
      // silently scoped every search to the most recent few hundred rows — so a member whose
      // filings sat outside that window read as "not in the tool" rather than "not on this page".
      // Every word must appear SOMEWHERE in the row, in any order: the index spells a member
      // "Greene, Marjorie Taylor", so a single LIKE over the whole phrase fails on exactly the way
      // a person naturally types a name. Each token may match the member, the asset or the ticker.
      for (const tok of congressTokens(o.q)) {
        const like = "%" + tok + "%";
        where.push("(f.member LIKE ? OR t.asset LIKE ? OR t.ticker LIKE ?)");
        args.push(like, like, like.toUpperCase());
      }
      if (o.starred) where.push("f.member IN (SELECT member FROM watch)");
      const lim = Math.max(1, Math.min(500, o.limit | 0 || 50));
      const off = Math.max(0, o.offset | 0);
      // Sort in SQL, from a WHITELIST: a header click has to order the whole result set, not the
      // page that happens to be loaded — paginating a browser-sorted page would show a different
      // "top" on every page. The map is closed, so a sort key can never reach the query as text.
      const SORTS = { filed: "f.filed", lag: "(julianday(f.filed) - julianday(t.txDate))",
        member: "f.member", asset: "t.asset", ticker: "t.ticker", act: "t.act",
        band: "t.loAmt", traded: "t.txDate", notified: "t.notified", atype: "t.atype",
        owner: "t.owner", dist: "(f.state || f.dist)", chamber: "f.chamber" };
      const col = SORTS[o.sort] || SORTS.filed;
      const dir = (o.dir == null || Number.isNaN(+o.dir) ? -1 : +o.dir) < 0 ? "DESC" : "ASC";
      try { return d.prepare(`SELECT f.filed, f.member, f.state, f.dist, f.url, f.chamber, t.fid, t.ln, t.owner, t.asset,
        t.ticker, t.act, t.txDate, t.notified, t.loAmt, t.hiAmt, t.tkSrc, t.atype, t.src, t.cmt
        FROM tx t JOIN filing f ON f.id=t.fid WHERE ${where.join(" AND ")}
        ORDER BY ${col} ${dir}, f.filed DESC, t.fid DESC, t.ln LIMIT ? OFFSET ?`)
        .all(...args, lim, off); } catch (_) { return []; } },
    // The row count behind the current filter, so the pager says "of N" honestly rather than
    // implying the loaded page is everything there is.
    congressFeedCount(opt) { const d = this.openCongress(); if (!d) return 0;
      const o = opt || {}, where = ["f.parsed=1"], args = [];
      if (o.chamber === "H" || o.chamber === "S") { where.push("f.chamber=?"); args.push(o.chamber); }   // (-131)
      if (o.ticker) { where.push("t.ticker=?"); args.push(String(o.ticker).toUpperCase()); }
      if (o.since) { where.push("f.filed>=?"); args.push(String(o.since)); }
      for (const tok of congressTokens(o.q)) {
        const like = "%" + tok + "%";
        where.push("(f.member LIKE ? OR t.asset LIKE ? OR t.ticker LIKE ?)");
        args.push(like, like, like.toUpperCase());
      }
      if (o.starred) where.push("f.member IN (SELECT member FROM watch)");
      try { const r = d.prepare(`SELECT COUNT(*) n FROM tx t JOIN filing f ON f.id=t.fid
        WHERE ${where.join(" AND ")}`).get(...args);
        return (r && r.n) || 0; } catch (_) { return 0; } },
    // "Why can't I find this member?" answered from the INDEX rather than from the parsed subset:
    // the index knows about every filer, so it can distinguish "never filed" from "filed, not read
    // yet" from "filed on paper, and this lane has no OCR". Those are three different answers and
    // the tool was giving the same silence to all of them.
    // Starred members. Keyed on the member string exactly as the Clerk's index spells it, which is
    // the only identifier a filing actually carries — there is no CIK here, and normalising the
    // name would invent an identity the source does not have.
    // One filing for a member, preferring the ones that need explaining: read-but-empty first, then
    // still-queued, then anything. Ordering by what is BROKEN is the point — a filing that parsed
    // cleanly teaches nothing about why the others did not.
    congressFilerDoc(q) { const d = this.openCongress(); if (!d) return null;
      const toks = congressTokens(q);
      if (!toks.length) return null;
      const where = toks.map(() => "member LIKE ?").join(" AND ");
      try { return d.prepare(`SELECT docId, member, filed, parsed, nTx FROM filing
        WHERE type='ptr' AND ${where}
        ORDER BY (CASE WHEN parsed=1 AND COALESCE(nTx,0)=0 THEN 0 WHEN parsed=0 THEN 1 ELSE 2 END),
          filed DESC LIMIT 1`).get(...toks.map((t) => "%" + t + "%")) || null; }
      catch (_) { return null; } },
    congressWatchList() { const d = this.openCongress(); if (!d) return [];
      try { return d.prepare("SELECT member, at, notify FROM watch ORDER BY member").all(); } catch (_) { return []; } },
    congressWatchSet(member, on, notify) { const d = this.openCongress(); if (!d) return false;
      const m = String(member || "").trim();
      if (!m) return false;
      try {
        if (on) d.prepare("INSERT INTO watch(member,at,notify) VALUES(?,?,?) ON CONFLICT(member) DO UPDATE SET notify=excluded.notify")
          .run(m, Date.now(), notify === false ? 0 : 1);
        else d.prepare("DELETE FROM watch WHERE member=?").run(m);
        return true;
      } catch (_) { return false; } },
    congressWatched(member) { const d = this.openCongress(); if (!d) return null;
      try { return d.prepare("SELECT member, notify FROM watch WHERE member=?").get(String(member || "")) || null; } catch (_) { return null; } },
    congressFilerSearch(q, chamber) { const d = this.openCongress(); if (!d) return [];
      const toks = congressTokens(q);
      if (!toks.length) return [];
      let where = toks.map(() => "member LIKE ?").join(" AND ");
      const args = toks.map((t) => "%" + t + "%");
      if (chamber === "H" || chamber === "S") { where += " AND chamber=?"; args.push(chamber); }   // (-131)
      try { return d.prepare(`SELECT member, MAX(chamber) chamber, COUNT(*) n,
        SUM(CASE WHEN parsed=1 AND COALESCE(nTx,0)>0 THEN 1 ELSE 0 END) done,
        SUM(CASE WHEN parsed=1 AND COALESCE(nTx,0)=0 THEN 1 ELSE 0 END) empty,
        SUM(CASE WHEN parsed=0 THEN 1 ELSE 0 END) queued,
        SUM(CASE WHEN parsed=2 AND COALESCE(typeRaw,'')<>'paper' THEN 1 ELSE 0 END) unreadable,
        SUM(CASE WHEN typeRaw='paper' THEN 1 ELSE 0 END) paper,
        MAX(CASE WHEN parsed=1 AND COALESCE(nTx,0)=0 THEN docId END) emptyDoc,
        MAX(filed) last, MIN(yr) yr0, MAX(yr) yr1
        FROM filing WHERE type='ptr' AND ${where} GROUP BY member ORDER BY n DESC LIMIT 12`).all(...args); }
      catch (_) { return []; } },
    // Per-ticker roll-up. Every sum is over the band FLOOR and is therefore a hard lower bound —
    // the caller renders it with a ≥, and no midpoint is computed anywhere in this lane.
    congressTickerRoll(ticker) { const d = this.openCongress(); if (!d) return null;
      const tk = String(ticker || "").toUpperCase();
      try {
        const rows = d.prepare(`SELECT f.member, f.state, f.dist, f.chamber, f.filed, t.act, t.txDate, t.loAmt
          FROM tx t JOIN filing f ON f.id=t.fid WHERE t.ticker=? AND f.parsed=1
          ORDER BY f.filed DESC`).all(tk);
        if (!rows.length) return null;
        const by = new Map();
        for (const r of rows) {
          let m = by.get(r.member);
          if (!m) { m = { member: r.member, state: r.state, dist: r.dist, chamber: r.chamber || "H", n: 0, buys: 0, sells: 0,
            floor: 0, lags: [], last: r.filed }; by.set(r.member, m); }
          m.n++;
          if (/^buy/.test(r.act)) m.buys++; else if (/^sell/.test(r.act)) m.sells++;
          m.floor += r.loAmt || 0;
          if (r.filed && r.txDate) m.lags.push(Math.round((Date.parse(r.filed) - Date.parse(r.txDate)) / 86400000));
        }
        const med = (a) => { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y);
          return b.length % 2 ? b[(b.length - 1) / 2] : Math.round((b[b.length / 2 - 1] + b[b.length / 2]) / 2); };
        const members = [...by.values()].map((m) => ({ ...m, medLag: med(m.lags), lags: undefined }))
          .sort((a, b) => b.floor - a.floor || b.n - a.n);
        return { ticker: tk, filings: rows.length, members,
          buys: rows.filter((r) => /^buy/.test(r.act)).length,
          sells: rows.filter((r) => /^sell/.test(r.act)).length,
          floor: rows.reduce((s2, r) => s2 + (r.loAmt || 0), 0) };
      } catch (_) { return null; } },
    // The two rates that have to be printed on the panel before the admin gate can come off.
    // (-131) `chamber` scopes it like congressCounts. Senate paper filings are NOT "unreadable" — they
    // are a known, listed format — so they are counted apart (`paper`) and kept out of that number.
    congressParseStats(chamber) { const d = this.openCongress(); if (!d) return null;
      const ch = chamber === "H" || chamber === "S" ? chamber : null;
      const fw = ch ? " AND chamber=?" : "", a1 = ch ? [ch] : [];
      const tw = ch ? " WHERE fid IN (SELECT id FROM filing WHERE chamber=?)" : "";
      try {
        const p = d.prepare("SELECT COUNT(*) n FROM filing WHERE type='ptr' AND parsed=1" + fw).get(...a1) || {};
        const u = d.prepare("SELECT COUNT(*) n FROM filing WHERE type='ptr' AND parsed=2 AND COALESCE(typeRaw,'')<>'paper'" + fw).get(...a1) || {};
        const pp = d.prepare("SELECT COUNT(*) n FROM filing WHERE type='ptr' AND typeRaw='paper'" + fw).get(...a1) || {};
        const q = d.prepare("SELECT COUNT(*) n FROM filing WHERE type='ptr' AND parsed=0" + fw).get(...a1) || {};
        const t = d.prepare("SELECT COUNT(*) n, SUM(CASE WHEN ticker IS NULL THEN 0 ELSE 1 END) got,"
          + " SUM(CASE WHEN tkSrc='n/a' THEN 1 ELSE 0 END) na,"
          + " SUM(CASE WHEN src='ocr' THEN 1 ELSE 0 END) ocr FROM tx" + tw).get(...a1) || {};
        // You cannot file a report before the trade it reports. A row that claims otherwise is a
        // misparse, and it has to be counted rather than rendered as a -320 day lag.
        const bad = d.prepare("SELECT COUNT(*) n FROM tx t JOIN filing f ON f.id=t.fid"
          + " WHERE t.txDate IS NOT NULL AND f.filed<>'' AND t.txDate > f.filed" + (ch ? " AND f.chamber=?" : "")).get(...a1) || {};
        return { parsed: p.n || 0, unreadable: u.n || 0, paper: pp.n || 0, pending: q.n || 0,
          tx: t.n || 0, resolved: t.got || 0, noTicker: t.na || 0, badDate: bad.n || 0, ocr: t.ocr || 0,
          notes: this.congressNotes(ch) };
      } catch (_) { return null; } },
    congressFilings(opt) { const d = this.openCongress(); if (!d) return [];
      const o = opt || {};
      const where = [], args = [];
      if (o.type) { where.push("type=?"); args.push(String(o.type)); }
      if (o.since) { where.push("filed>=?"); args.push(String(o.since)); }
      const lim = Math.max(1, Math.min(500, o.limit | 0 || 50));
      if (o.chamber === "H" || o.chamber === "S") { where.push("chamber=?"); args.push(o.chamber); }   // (-131)
      try { return d.prepare("SELECT id, chamber, member, state, dist, type, typeRaw, filed, url, parsed FROM filing"
        + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY filed DESC, id DESC LIMIT ?").all(...args, lim); }
      catch (_) { return []; } },
  };

  function close() {
    for (const d of [t13f, insiders, congress]) {
      if (!d) continue;
      try { d.exec("PRAGMA busy_timeout = 250; PRAGMA wal_checkpoint(TRUNCATE);"); } catch (_) {}
      try { d.close(); } catch (_) {}
    }
    t13f = null; insiders = null; congress = null;
  }

  return { methods, close };
}

module.exports = { createFilingsDbs };
