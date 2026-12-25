"use strict";
// (audit-1030) The 13F ingest's finalize off the event loop. store.t13fFinalize ran its aggregate and rank
// INSERT … SELECTs over the staged quarter (3.4M rows for Q2 2026) on the MAIN connection: one synchronous
// statement pair that held the loop for 20.5 s on a live boot (25 s on a synthetic quarter of the same size),
// every request, SSE frame and poll tick waiting behind it — once per quarter, and on every fresh volume.
// whale13f.db runs in WAL mode, so the same transaction can run on a worker_threads Worker's OWN connection
// to the file while the main connection keeps reading (the Whales tab's holder lookups) — the vacuum.js
// pattern. The statements are one function (finalizeOn), run by the worker and by the in-process fallback
// alike, so the tables a finalize writes are the same whichever ran it.
//
// Contract: finalizeAsync(file, q, cap, syncFallback) resolves to finalizeOn's result ({ok, quarters} or
// {ok:false, error}). If the worker cannot START or OPEN the file, or ends before it answers (the transaction
// then rolled back with its connection), syncFallback() — the old in-process call — runs instead.
const path = require("path");
const { isMainThread, parentPort, workerData } = require("worker_threads");

// Pass 2 in SQL: chosen accessions only, common lines only (put=0 — an options desk must not
// outrank a real owner), per-filer thousands correction via the mult join, exact aggregates
// over ALL holders, then the capped rank table. Old quarters beyond keep-2 deleted, space
// reclaimed via incremental vacuum.
// the quarters on file, newest first by label-encoded date ("Q2 2026" -> "20262")
const quartersOn = (d) => d.prepare("SELECT DISTINCT q FROM agg").all().map((r) => r.q)
  .sort((a, b) => (b.slice(3) + b.slice(1, 2)).localeCompare(a.slice(3) + a.slice(1, 2)));
function finalizeOn(d, q, cap, onCommit) {
  try {
    d.exec("BEGIN");
    d.prepare("DELETE FROM agg WHERE q=?").run(q);
    d.prepare("DELETE FROM top WHERE q=?").run(q);
    d.prepare(`INSERT INTO agg
      SELECT ?, s.cusip, COUNT(DISTINCT c.cik), SUM(s.value*m.mult)
      FROM stage s JOIN schosen c ON c.acc=s.acc JOIN smult m ON m.acc=s.acc
      WHERE s.put=0 GROUP BY s.cusip`).run(q);
    d.prepare(`INSERT INTO top
      SELECT ?, cusip, rk, cik, name, val, CASE WHEN ok=1 THEN sh ELSE NULL END, ok FROM (
        SELECT s.cusip cusip, c.cik cik, COALESCE(n.name,'CIK '||c.cik) name,
               SUM(s.value*m.mult) val, SUM(s.shares) sh, MIN(s.sh) ok,
               ROW_NUMBER() OVER (PARTITION BY s.cusip ORDER BY SUM(s.value*m.mult) DESC) rk
        FROM stage s JOIN schosen c ON c.acc=s.acc JOIN smult m ON m.acc=s.acc
             LEFT JOIN snames n ON n.cik=c.cik
        WHERE s.put=0 GROUP BY s.cusip, c.cik
      ) WHERE rk<=?`).run(q, cap);
    d.exec("DROP TABLE IF EXISTS stage; DROP TABLE IF EXISTS smult; DROP TABLE IF EXISTS snames; DROP TABLE IF EXISTS schosen;");
    // keep-2: every quarter beyond the two newest by label-encoded date goes.
    const qs = quartersOn(d);
    for (const old of qs.slice(2)) { d.prepare("DELETE FROM agg WHERE q=?").run(old); d.prepare("DELETE FROM top WHERE q=?").run(old); }
    d.exec("COMMIT");
    const r = { ok: true, quarters: qs.slice(0, 2) };
    if (onCommit) onCommit(r);   // (audit-1030) the worker says so before the vacuum: the rows have landed
    try { d.exec("PRAGMA incremental_vacuum;"); } catch (_) { /* space reclaimed next time; the quarter is in */ }
    return r;
  } catch (e) { try { d.exec("ROLLBACK"); } catch (_) {} return { ok: false, error: String(e && e.message).slice(0, 200) }; }
}

// (audit-1030) A finalize that committed and then lost its answer (the worker ended after COMMIT, before it posted):
// the staging tables are gone — only a committed finalize drops them, and every ingest stages afresh before it
// finalizes — and agg holds the quarter. Running the finalize again would fail on the missing stage table and
// report an error over data that did land, so the fallback answers what the commit returned instead.
function landedOn(d, q) {
  try {
    if (d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stage'").get()) return null;
    if (!d.prepare("SELECT 1 FROM agg WHERE q=? LIMIT 1").get(q)) return null;
    try { d.exec("PRAGMA incremental_vacuum;"); } catch (_) {}
    return { ok: true, quarters: quartersOn(d).slice(0, 2) };
  } catch (_) { return null; }
}
// the in-process path: the finalize, unless an earlier one already landed this quarter
function finalizeOrLanded(d, q, cap) { return landedOn(d, q) || finalizeOn(d, q, cap); }

if (!isMainThread && workerData && workerData.__xyz13fFin) {
  // ---- worker side ------------------------------------------------------------------------------
  let db = null;
  try {
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(workerData.file);
    // the main connection may be reading or checkpointing: wait for the lock, don't fail. synchronous as the
    // main connection sets it (store.open13F): a rebuildable index.
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous=NORMAL;");
  } catch (e) {
    try { if (db) db.close(); } catch (_) {}
    db = null;
    parentPort.postMessage({ stage: "open", error: (e && e.message) || String(e) });
  }
  if (db) {
    const r = finalizeOn(db, workerData.q, workerData.cap, (c) => parentPort.postMessage({ stage: "committed", result: c }));
    try { db.close(); } catch (_) {}
    parentPort.postMessage({ stage: "done", result: r });
  }
  module.exports = { finalizeOn, finalizeOrLanded, landedOn };
} else {
  // ---- main side --------------------------------------------------------------------------------
  function finalizeAsync(file, q, cap, syncFallback, opts) {
    const wfile = (opts && opts.workerFile) || __filename;
    const jobgate = require("./jobgate");
    return jobgate.run({ kind: "t13f", label: "13F finalize " + String(q), bypass: !!(opts && opts.bypassGate) }, (ctx) => new Promise((resolve) => {
      const sig = ctx && ctx.signal;
      if (sig && sig.aborted) return resolve({ ok: false, error: "13F finalize timed out" });
      let settled = false, committed = null, w = null;
      const cleanup = () => { if (sig) sig.removeEventListener("abort", onAbort); };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try { if (w) w.terminate(); } catch (_) {}
        resolve(committed || { ok: false, error: "13F finalize timed out" });
      };
      const fallback = () => {
        if (settled) return; settled = true; cleanup();
        // (audit-1030) the worker committed and then ended before "done": the commit's answer stands
        if (committed) { resolve(committed); return; }
        let r;
        try { r = syncFallback ? syncFallback() : { ok: false, error: "13F finalize worker unavailable" }; }
        catch (e) { r = { ok: false, error: String(e && e.message).slice(0, 200) }; }
        resolve(r);
      };
      try {
        const { Worker } = require("worker_threads");
        w = new Worker(wfile, { workerData: { __xyz13fFin: 1, file: path.resolve(file), q: String(q), cap: cap | 0 } });
      } catch (_) { fallback(); return; }
      if (sig) sig.addEventListener("abort", onAbort, { once: true });
      w.on("message", (m) => {
        if (settled) return;
        if (m && m.stage === "committed" && m.result && typeof m.result === "object") { committed = m.result; return; }
        if (m && m.stage === "done" && m.result && typeof m.result === "object") { settled = true; cleanup(); resolve(m.result); return; }
        fallback();   // could not open the file (or an answer we don't know): the in-process path
      });
      w.on("error", fallback);
      w.on("exit", fallback);
    })).catch((e) => ({ ok: false, error: String((e && e.message) || e).slice(0, 200) }));
  }
  module.exports = { finalizeOn, finalizeOrLanded, landedOn, finalizeAsync };
}
