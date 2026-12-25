"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { createFilingsDbs } = require("./filings-db");

const INS_CLUSTER_DAYS = 10;
const INS_CLUSTER_MIN = 3;
const INS_CLUSTER_SQL_MAX = 300;

const SNAPSHOT_FILES = Object.freeze({
  "whale13f.db": { kind: "sqlite", tables: ["meta", "agg", "top"] },
  "insiders.db": { kind: "sqlite", tables: ["meta", "filing", "tx"] },
  "congress.db": { kind: "sqlite", tables: ["meta", "filing", "tx", "watch"] },
  "whale.json":  { kind: "json" },
});

function fsyncDirSync(dir) {
  try {
    const dfd = fs.openSync(dir, "r");
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch (_) {}
}

function writeAtomicJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + ".tmp." + process.pid + "." + Date.now();
  const payload = JSON.stringify(data);
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, payload, 0, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (fs.existsSync(filePath)) fs.copyFileSync(filePath, filePath + ".bak");
  } catch (_) {}
  fs.renameSync(tmp, filePath);
  fsyncDirSync(dir);
}

function readJsonSafe(filePath) {
  for (const candidate of [filePath, filePath + ".bak"]) {
    try {
      if (!fs.existsSync(candidate)) continue;
      return JSON.parse(fs.readFileSync(candidate, "utf8"));
    } catch (e) {
      console.warn(`[macro] failed to read JSON ${candidate}: ${(e && e.message) || e}`);
    }
  }
  return null;
}

function sha256File(filePath) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

function congressTokens(q) {
  return String(q == null ? "" : q)
    .replace(/[%_]/g, " ")
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 6);
}

function insidersWhere(opt) {
  const o = opt || {};
  const where = ["f.parsed=1"];
  const args = [];
  if (o.ticker) {
    where.push("t.tk=?");
    args.push(String(o.ticker).toUpperCase());
  }
  const dFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(o.from || "")) ? String(o.from) : null;
  const dTo = /^\d{4}-\d{2}-\d{2}$/.test(String(o.to || "")) ? String(o.to) : null;
  const lo = dFrom && dTo && dFrom > dTo ? dTo : dFrom;
  const hi = dFrom && dTo && dFrom > dTo ? dFrom : dTo;
  if (o.dateOn === "filed") {
    if (lo) { where.push("f.filed >= ?"); args.push(Date.parse(lo + "T00:00:00Z")); }
    if (hi) { where.push("f.filed < ?"); args.push(Date.parse(hi + "T00:00:00Z") + 86400000); }
  } else {
    if (lo) { where.push("t.txDate >= ?"); args.push(lo); }
    if (hi) { where.push("t.txDate <= ?"); args.push(hi); }
  }
  const codes = String(o.codes || "")
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter((c) => /^[A-Z]$/.test(c))
    .slice(0, 12);
  if (codes.length) {
    where.push("t.code IN (" + codes.map(() => "?").join(",") + ")");
    args.push(...codes);
  }
  if (o.minValue) {
    where.push("t.value >= ?");
    args.push(+o.minValue);
  }
  if (o.kind === "S") where.push("COALESCE(t.kind,'S')='S'");
  if (o.kind === "D") where.push("t.kind='D'");
  if (Array.isArray(o.uni) && o.uni.length) {
    const list = o.uni.slice(0, 800).map((t) => String(t).toUpperCase());
    where.push("t.tk IN (" + list.map(() => "?").join(",") + ")");
    args.push(...list);
  }
  if (Array.isArray(o.spans)) {
    if (!o.spans.length) where.push("0");
    else {
      where.push("t.code='P' AND (" + o.spans.map(() => "(t.tk=? AND t.txDate BETWEEN ? AND ?)").join(" OR ") + ")");
      for (const s of o.spans) args.push(String(s.tk), String(s.from), String(s.to));
    }
  }
  if (o.plan === "only") where.push("t.plan=1");
  if (o.plan === "excl") where.push("(t.plan=0 OR t.plan IS NULL)");
  if (o.role === "c-suite") {
    where.push(
      "(f.title LIKE '%Chief%' OR f.title LIKE '%Chair%'" +
        " OR (f.title LIKE '%President%' AND f.title NOT LIKE '%Vice President%' AND f.title NOT LIKE '%VP%')" +
        " OR f.title LIKE '%CEO%' OR f.title LIKE '%CFO%' OR f.title LIKE '%COO%' OR f.title LIKE '%CTO%')"
    );
  } else if (o.role) {
    where.push("f.role LIKE ?");
    args.push("%" + String(o.role).slice(0, 20) + "%");
  }
  for (const tok of congressTokens(o.q)) {
    const like = "%" + tok + "%";
    where.push("(f.owner LIKE ? OR f.issuer LIKE ? OR t.tk LIKE ? OR f.title LIKE ?)");
    args.push(like, like, like.toUpperCase(), like);
  }
  return { where: where.join(" AND "), args };
}

function inspectSqliteFile(filePath, expectedTables) {
  let db = null;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    const ic = db.prepare("PRAGMA integrity_check").get();
    const integrity = ic ? String(ic.integrity_check || Object.values(ic)[0] || "") : "unknown";
    const existing = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => String(r.name))
    );
    const counts = {};
    for (const tbl of expectedTables || []) {
      if (!existing.has(tbl)) {
        counts[tbl] = null;
        continue;
      }
      const r = db.prepare(`SELECT COUNT(*) n FROM "${tbl}"`).get();
      counts[tbl] = r ? Number(r.n) : 0;
    }
    return { ok: integrity === "ok", integrity, tables: counts };
  } catch (e) {
    return { ok: false, integrity: String((e && e.message) || e), tables: {} };
  } finally {
    try { if (db) db.close(); } catch (_) {}
  }
}

function inspectWhaleJsonFile(filePath) {
  try {
    const d = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!d || typeof d !== "object" || Array.isArray(d)) {
      return { ok: false, error: "whale.json must be a JSON object" };
    }
    const watch = Array.isArray(d.watch) ? d.watch.length : 0;
    const filingsCiks = d.filings && typeof d.filings === "object" ? Object.keys(d.filings).length : 0;
    let filingBooks = 0;
    if (d.filings && typeof d.filings === "object") {
      for (const cik of Object.keys(d.filings)) {
        const byQ = d.filings[cik];
        if (byQ && typeof byQ === "object") filingBooks += Object.keys(byQ).length;
      }
    }
    const seasons = d.seasons && typeof d.seasons === "object" ? Object.keys(d.seasons).length : 0;
    return { ok: true, counts: { watch, filingsCiks, filingBooks, seasons } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function openStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const whaleFile = path.join(dataDir, "whale.json");

  const insReadMemo = new Map();
  let insMemoDb = null;
  const insMemo = (d, key, fn) => {
    if (d !== insMemoDb) {
      insReadMemo.clear();
      insMemoDb = d;
    }
    let g;
    try {
      g = d.prepare("SELECT total_changes() c").get().c + ":" + d.prepare("PRAGMA data_version").get().data_version;
    } catch (_) {
      return fn();
    }
    const hit = insReadMemo.get(key);
    if (hit && hit.g === g) return hit.v;
    const v = fn();
    if (insReadMemo.size >= 64) insReadMemo.clear();
    insReadMemo.set(key, { g, v });
    return v;
  };

  let filingsDbs = createFilingsDbs({
    dataDir,
    insMemo,
    INS_CLUSTER_DAYS,
    INS_CLUSTER_MIN,
    INS_CLUSTER_SQL_MAX,
    insidersWhere,
    congressTokens,
  });

  const api = {
    dataDir,
    snapshotSpec: SNAPSHOT_FILES,

    saveWhale(data) {
      try {
        writeAtomicJson(whaleFile, data);
        return true;
      } catch (e) {
        console.warn(`[macro] saveWhale failed: ${(e && e.message) || e}`);
        return false;
      }
    },
    loadWhale() {
      return readJsonSafe(whaleFile);
    },

    close() {
      insReadMemo.clear();
      insMemoDb = null;
      filingsDbs.close();
    },

    reopen() {
      this.close();
      filingsDbs = createFilingsDbs({
        dataDir,
        insMemo,
        INS_CLUSTER_DAYS,
        INS_CLUSTER_MIN,
        INS_CLUSTER_SQL_MAX,
        insidersWhere,
        congressTokens,
      });
      // Re-bind dynamic forwarding methods on api
      bindFilingsMethods();
    },

    // Exact file + row-count + SQLite integrity manifest for zero-drift migration parity checks.
    // Pass { fast: true } for /health and /status so routine probes never run PRAGMA integrity_check
    // or full 3.3M-row scans on whale13f.db.
    snapshotManifest(opts) {
      const fast = !!(opts && opts.fast);
      const includeHash = !fast && (!opts || opts.hash !== false);
      const files = {};
      for (const [name, spec] of Object.entries(SNAPSHOT_FILES)) {
        const fp = path.join(dataDir, name);
        if (!fs.existsSync(fp)) {
          files[name] = { exists: false, bytes: 0, sha256: null, kind: spec.kind };
          continue;
        }
        if (fast) {
          const st = fs.statSync(fp);
          files[name] = {
            exists: true,
            kind: spec.kind,
            bytes: st.size,
            mtimeMs: Math.round(st.mtimeMs),
            ok: st.size > 0,
          };
          continue;
        }
        // Checkpoint WAL first if the DB is open so row counts & file size reflect committed data
        if (spec.kind === "sqlite") {
          try {
            const db = name === "whale13f.db" ? api.open13F()
              : name === "insiders.db" ? api.openInsiders()
              : api.openCongress();
            if (db) db.exec("PRAGMA wal_checkpoint(PASSIVE);");
          } catch (_) {}
        }
        const st = fs.statSync(fp);
        const entry = {
          exists: true,
          kind: spec.kind,
          bytes: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          sha256: includeHash ? sha256File(fp) : null,
        };
        if (spec.kind === "sqlite") {
          const info = inspectSqliteFile(fp, spec.tables);
          entry.integrity = info.integrity;
          entry.ok = info.ok;
          entry.tables = info.tables;
        } else {
          const info = inspectWhaleJsonFile(fp);
          entry.ok = info.ok;
          entry.counts = info.counts || null;
          if (!info.ok) entry.error = info.error;
        }
        files[name] = entry;
      }
      return { ok: true, at: Date.now(), dataDir, files };
    },

    // Safely validate a staged snapshot file (SHA-256 + SQLite integrity + schema), then
    // atomically replace the live file, clear stale WAL/SHM, and reopen connections.
    importSnapshotFromTemp(name, tmpPath, opts) {
      const o = opts || {};
      const spec = SNAPSHOT_FILES[name];
      if (!spec) return { ok: false, error: `unsupported snapshot file "${name}"` };
      if (!fs.existsSync(tmpPath)) return { ok: false, error: "staged import file missing" };

      const actualSha = sha256File(tmpPath);
      if (o.expectedSha256 && actualSha.toLowerCase() !== String(o.expectedSha256).trim().toLowerCase()) {
        return {
          ok: false,
          error: `SHA-256 mismatch for ${name}: expected ${o.expectedSha256}, got ${actualSha}`,
          sha256: actualSha,
        };
      }

      let inspection = null;
      if (spec.kind === "sqlite") {
        // Quick SQLite header magic check before opening
        const hdr = Buffer.alloc(16);
        const fd = fs.openSync(tmpPath, "r");
        try { fs.readSync(fd, hdr, 0, 16, 0); } finally { fs.closeSync(fd); }
        if (hdr.toString("ascii", 0, 15) !== "SQLite format 3") {
          return { ok: false, error: `${name} is not a valid SQLite 3 database file` };
        }
        inspection = inspectSqliteFile(tmpPath, spec.tables);
        if (!inspection.ok) {
          return { ok: false, error: `${name} failed PRAGMA integrity_check: ${inspection.integrity}` };
        }
        if (o.expectedTables && typeof o.expectedTables === "object") {
          for (const [tbl, exp] of Object.entries(o.expectedTables)) {
            if (exp == null) continue;
            if (inspection.tables[tbl] !== Number(exp)) {
              return {
                ok: false,
                error: `${name} row-count mismatch on table ${tbl}: expected ${exp}, got ${inspection.tables[tbl]}`,
                tables: inspection.tables,
              };
            }
          }
        }
      } else {
        inspection = inspectWhaleJsonFile(tmpPath);
        if (!inspection.ok) {
          return { ok: false, error: `${name} invalid JSON: ${inspection.error}` };
        }
      }

      const destPath = path.join(dataDir, name);
      const backupPath = destPath + ".pre-import.bak";

      // Close open SQLite handles so WAL/SHM files can be replaced cleanly with zero corruption.
      this.close();
      let backedUp = false;
      try {
        if (fs.existsSync(destPath)) {
          try {
            const st = fs.statSync(destPath);
            if (st.size > 0 && st.size <= 100 * 1024 * 1024) {
              fs.copyFileSync(destPath, backupPath);
              backedUp = true;
            }
          } catch (e) {
            console.warn(`[macro] pre-import backup skipped for ${name}: ${(e && e.message) || e}`);
          }
        }
        if (spec.kind === "sqlite") {
          for (const suf of ["-wal", "-shm"]) {
            try { fs.unlinkSync(destPath + suf); } catch (_) {}
          }
        }
        fs.renameSync(tmpPath, destPath);
        fsyncDirSync(dataDir);
      } finally {
        this.reopen();
      }

      return {
        ok: true,
        name,
        bytes: fs.statSync(destPath).size,
        sha256: actualSha,
        backedUp,
        inspection,
      };
    },
  };

  function bindFilingsMethods() {
    for (const k of Object.keys(filingsDbs.methods)) {
      api[k] = (...args) => filingsDbs.methods[k](...args);
    }
  }
  bindFilingsMethods();

  return api;
}

module.exports = {
  openStore,
  congressTokens,
  insidersWhere,
  SNAPSHOT_FILES,
  INS_CLUSTER_DAYS,
  INS_CLUSTER_MIN,
  sha256File,
  inspectSqliteFile,
  inspectWhaleJsonFile,
};
