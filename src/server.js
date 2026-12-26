"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const Fastify = require("fastify");
const compress = require("@fastify/compress");
const pkg = require("../package.json");
const { openStore, SNAPSHOT_FILES } = require("./store");
const { createSecClient, HOUR, webBodyToFile } = require("./lib/http");
const { createFailureBuckets } = require("./lib/failure-buckets");
const { createRosterManager } = require("./roster");
const { createWebhookEmitter } = require("./webhooks");
const { createWhaleLane } = require("./lanes/whale");
const { createInsidersLane } = require("./lanes/insiders");
const { createCongressLane } = require("./lanes/congress");
const { renderStatusHtml } = require("./status-ui");

function flagBool(val, fallback) {
  if (val == null || val === "") return !!fallback;
  const s = String(val).trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return !!fallback;
}

function timingSafeStrEq(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa);
  const bb = Buffer.from(sb);
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

function etagSafe(s) {
  return String(s == null ? "" : s).replace(/[^A-Za-z0-9._:@/-]/g, "_").slice(0, 64);
}

function extractApiKey(req) {
  const h = req.headers || {};
  if (h["x-api-key"]) return String(h["x-api-key"]).trim();
  const auth = String(h.authorization || "").trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return "";
}

function createApp(opts) {
  const o = opts || {};
  const dataDir = path.resolve(o.dataDir || process.env.DATA_DIR || path.join(process.cwd(), "data"));
  const readKey = String(o.apiKey != null ? o.apiKey : process.env.MACRO_SERVICE_API_KEY || "").trim();
  const adminKey = String(o.adminKey != null ? o.adminKey : process.env.MACRO_SERVICE_ADMIN_KEY || "").trim();
  const ingestDefault = flagBool(o.ingestEnabled != null ? o.ingestEnabled : process.env.INGEST_ENABLED, false);
  const ingest = {
    enabled: ingestDefault,
    whale: flagBool(o.ingestWhale != null ? o.ingestWhale : process.env.INGEST_WHALE, ingestDefault),
    insiders: flagBool(o.ingestInsiders != null ? o.ingestInsiders : process.env.INGEST_INSIDERS, ingestDefault),
    congress: flagBool(o.ingestCongress != null ? o.ingestCongress : process.env.INGEST_CONGRESS, ingestDefault),
  };
  ingest.enabled = ingest.whale || ingest.insiders || ingest.congress;

  const log = typeof o.log === "function" ? o.log : (msg) => console.log(`[macro] ${msg}`);
  const store = openStore(dataDir);
  const sec = createSecClient({ extFetch: o.extFetch, version: pkg.version });
  const roster = createRosterManager({ dataDir, fetch: o.rosterFetch || o.extFetch, url: o.rosterUrl, internalKey: o.internalKey, log });
  const webhooks = createWebhookEmitter({ fetch: o.webhookFetch, url: o.webhookUrl, secret: o.webhookSecret, log });
  const failureBuckets = createFailureBuckets({ dataDir });

  const whale = createWhaleLane({ store, sec, webhooks, log });
  const insiders = createInsidersLane({ store, sec, roster, webhooks, failureBuckets, log });
  const congress = createCongressLane({
    store,
    sec,
    webhooks,
    failureBuckets,
    version: pkg.version,
    ocrRunner: o.ocrRunner,
    parseGapMs: o.parseGapMs,
    senateGapMs: o.senateGapMs,
    log,
  });

  const fastify = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  fastify.register(compress, { global: true, threshold: 1024 });

  // Stream binary uploads directly for /admin/import/:name without buffering huge SQLite files into RAM
  fastify.addContentTypeParser("application/octet-stream", (_req, payload, done) => {
    done(null, payload);
  });

  function requireRead(req, reply) {
    if (!readKey && !adminKey) return true;
    const k = extractApiKey(req);
    if ((readKey && timingSafeStrEq(k, readKey)) || (adminKey && timingSafeStrEq(k, adminKey))) return true;
    reply.code(401).send({ ok: false, error: "unauthorized" });
    return false;
  }

  function requireAdmin(req, reply) {
    if (!readKey && !adminKey) return true;
    if (!adminKey) {
      reply.code(403).send({ ok: false, error: "MACRO_SERVICE_ADMIN_KEY is not configured" });
      return false;
    }
    const k = extractApiKey(req);
    if (timingSafeStrEq(k, adminKey)) return true;
    reply.code(403).send({ ok: false, error: "forbidden" });
    return false;
  }

  function anyLaneBusy() {
    return whale.isBusy() || insiders.isBusy() || congress.isBusy();
  }

  function buildHealth() {
    const w = whale.getWhale();
    const t13f = whale.t13fStatus();
    const ins = insiders.insidersStatus();
    const cong = congress.congressStatus();
    const db = store.snapshotManifest({ hash: false, fast: true });
    return {
      ok: true,
      status: "healthy",
      service: "macro-service",
      version: pkg.version,
      uptimeSec: Math.round(process.uptime()),
      rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      dataDir,
      ingest,
      auth: { readKeySet: !!readKey, adminKeySet: !!adminKey },
      roster: roster.status(),
      webhooks: { configured: webhooks.status().configured, signed: webhooks.status().signed },
      whale: {
        watchedFunds: w.watch.length,
        quarters: t13f.quarters,
        windowState: w.window && w.window.state,
        busy: whale.isBusy(),
      },
      insiders: {
        ready: !!ins.ready,
        done: (ins.filings && ins.filings.done) || 0,
        queued: (ins.filings && ins.filings.queued) || 0,
        tx: (ins.tx && ins.tx.n) || 0,
        names: (ins.tx && ins.tx.names) || 0,
        busy: insiders.isBusy(),
      },
      congress: {
        ready: !!cong.ready,
        filings: (cong.counts && cong.counts.n) || 0,
        ptr: (cong.counts && cong.counts.ptr) || 0,
        tx: (cong.parse && cong.parse.tx) || 0,
        ocr: (cong.parse && cong.parse.ocr) || 0,
        lastSync: cong.lastSync,
        senateLastSync: cong.senate && cong.senate.lastSync,
        busy: congress.isBusy(),
      },
      db,
    };
  }

  // ---- Public health & operator status ----
  fastify.get("/health", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    return buildHealth();
  });

  fastify.get("/status", async (_req, reply) => {
    reply.header("cache-control", "no-store").type("text/html; charset=utf-8");
    return renderStatusHtml(buildHealth());
  });

  // ---- 13F Funds (Whales) ----
  fastify.get("/api/v1/whale", async (req, reply) => {
    if (!requireRead(req, reply)) return;
    const qq = req.query || {};
    if (qq.fund) {
      const tag = 'W/"whale-f|' + etagSafe(qq.fund) + "|" + (qq.full === "1" ? 1 : 0) + "|" + whale.getWhaleStamp() + '"';
      reply.header("cache-control", "no-cache").header("etag", tag);
      if (req.headers["if-none-match"] === tag) return reply.code(304).send();
      return whale.getWhaleFund(String(qq.fund), qq.full === "1");
    }
    if (qq.holds != null) {
      const tag = 'W/"whale-h|' + etagSafe(String(qq.holds).slice(0, 40)) + "|" + whale.getWhaleStamp() + '"';
      reply.header("cache-control", "no-cache").header("etag", tag);
      if (req.headers["if-none-match"] === tag) return reply.code(304).send();
      return whale.getWhaleHolds(String(qq.holds));
    }
    if (qq.season != null) {
      const tag = 'W/"whale-s|' + etagSafe(qq.season) + "|" + whale.getWhaleStamp() + '"';
      reply.header("cache-control", "no-cache").header("etag", tag);
      if (req.headers["if-none-match"] === tag) return reply.code(304).send();
      return whale.getWhaleSeasonQ(String(qq.season));
    }
    const tag = 'W/"whale|' + whale.getWhaleStamp() + '"';
    reply.header("cache-control", "no-cache").header("etag", tag);
    if (req.headers["if-none-match"] === tag) return reply.code(304).send();
    return whale.getWhale();
  });

  fastify.post("/api/v1/whale/seen", { bodyLimit: 4 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireRead(req, reply)) return;
    return whale.whaleSeen(String((req.body || {}).key || ""));
  });

  fastify.post("/api/v1/whale/watch", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const b = req.body || {};
    const op = String(b.op || "");
    if (op === "seen") {
      if (!requireRead(req, reply)) return;
      return whale.whaleSeen(String(b.key || ""));
    }
    if (!requireAdmin(req, reply)) return;
    if (op === "search") return whale.whaleSearch(String(b.q || ""));
    if (op === "pull") return whale.whalePull(String(b.key || ""));
    if (op === "ingest13f") {
      whale.whale13fIngest(b.q ? String(b.q) : undefined).catch(() => {});
      return { ok: true, started: 1, note: "13F data-set ingest started in the background (~300MB)" };
    }
    if (op === "add") return whale.whaleAdd(+b.cik, String(b.name || ""));
    if (op === "rm") return whale.whaleRm(String(b.key || ""));
    if (op === "mute") return whale.whaleMute(String(b.key || ""), !!b.on);
    return reply.code(400).send({ ok: false, error: "unknown op" });
  });

  // ---- Congress (House + Senate PTRs) ----
  fastify.get("/api/v1/congress", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireRead(req, reply)) return;
    const q = req.query || {};
    const lim = +q.limit || 25;
    const ch = q.chamber === "H" || q.chamber === "S" ? q.chamber : null;
    if (q.watch) return { ok: true, watch: congress.congressWatchList() };
    if (q.ticker && !q.feed) return { ok: true, roll: congress.congressTickerRoll(String(q.ticker)) };
    if (q.feed) {
      const qq = q.q ? String(q.q).slice(0, 40) : null;
      const sel = {
        since: q.since ? String(q.since) : null,
        q: qq,
        ticker: q.ticker ? String(q.ticker) : null,
        starred: q.starred ? 1 : 0,
        chamber: ch,
      };
      return {
        ok: true,
        status: congress.congressStatus(ch),
        feed: congress.congressFeed(
          Object.assign(
            {
              limit: lim,
              offset: +q.offset || 0,
              sort: q.sort ? String(q.sort) : null,
              dir: q.dir == null || q.dir === "" ? -1 : +q.dir,
            },
            sel
          )
        ),
        total: congress.congressFeedCount(sel),
        filers: qq ? congress.congressFilerSearch(qq, ch) : null,
        paper: ch === "H" ? [] : congress.congressPaper({ q: qq, starred: q.starred ? 1 : 0, limit: 12 }),
        watch: congress.congressWatchList(),
      };
    }
    return {
      ok: true,
      status: congress.congressStatus(ch),
      filings: congress.congressFilings({ type: q.type ? String(q.type) : null, limit: lim, chamber: ch }),
    };
  });

  fastify.post("/api/v1/congress", { bodyLimit: 4 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAdmin(req, reply)) return;
    const b = req.body || {};
    const op = String(b.op || "");
    if (op === "ingest") {
      congress.congressIngest(b.year ? +b.year : undefined).catch(() => {});
      return { ok: true, started: 1, note: "index ingest running in the background" };
    }
    if (op === "parse") {
      congress.congressParse(+b.n || undefined).catch(() => {});
      return { ok: true, started: 1, note: "parse run started" };
    }
    if (op === "ocr") {
      congress.congressOcr(+b.n || undefined).catch(() => {});
      return { ok: true, started: 1, note: "OCR run started in worker thread" };
    }
    if (op === "diag") return congress.congressDiag(String(b.doc || ""));
    if (op === "requeue") return congress.congressRequeue(b.all ? "all" : null);
    if (op === "reticker") return congress.congressReticker(+b.n || undefined);
    if (op === "watch") return congress.congressWatchSet(String(b.member || ""), b.on !== false, b.notify !== false);
    if (op === "backfill") {
      congress.congressBackfill(+b.years || undefined).catch(() => {});
      return { ok: true, started: 1, note: "backfill started" };
    }
    if (op === "status") return { ok: true, status: congress.congressStatus() };
    if (op === "senate") {
      congress.senateSync({ n: +b.n || undefined, days: +b.days || undefined }).catch(() => {});
      return { ok: true, started: 1, note: "Senate eFD sync started" };
    }
    return reply.code(400).send({ ok: false, error: "unknown op" });
  });

  // ---- Insiders (Form 4) ----
  fastify.get("/api/v1/insiders", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireRead(req, reply)) return;
    const q = req.query || {};
    if (q.ticker && !q.feed) {
      const tk = String(q.ticker).toUpperCase().slice(0, 16);
      const days = Math.max(1, Math.min(3650, +q.days || 90));
      const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      const cl = insiders.insidersClustersFor([tk], since);
      return {
        ok: true,
        roll: insiders.insidersTickerRoll(tk, days),
        cluster: (cl[tk] || [])[0] || null,
        clusterDef: { days: 10, min: 3 },
      };
    }
    const sel = {
      q: q.q ? String(q.q).slice(0, 60) : null,
      ticker: q.ticker ? String(q.ticker) : null,
      codes: q.codes ? String(q.codes).slice(0, 30) : null,
      role: q.role ? String(q.role).slice(0, 20) : null,
      plan: q.plan === "only" || q.plan === "excl" ? q.plan : null,
      kind: q.kind === "S" || q.kind === "D" ? q.kind : null,
      minValue: q.minValue ? +q.minValue : null,
      from: /^\d{4}-\d{2}-\d{2}$/.test(String(q.from || "")) ? String(q.from) : null,
      to: /^\d{4}-\d{2}-\d{2}$/.test(String(q.to || "")) ? String(q.to) : null,
      dateOn: q.dateOn === "filed" ? "filed" : "traded",
      cluster: q.cluster === "1",
    };
    const feed = insiders.insidersFeed(
      Object.assign(
        {
          limit: Math.min(200, +q.limit || 50),
          offset: +q.offset || 0,
          sort: q.sort ? String(q.sort) : null,
          dir: q.dir == null || q.dir === "" ? -1 : +q.dir,
        },
        sel
      )
    );
    const clusters = insiders.insidersClustersFor([...new Set(feed.map((r) => r.tk).filter(Boolean))]);
    return {
      ok: true,
      status: insiders.insidersStatus(),
      feed,
      clusters,
      clusterDef: { days: 10, min: 3 },
      total: insiders.insidersFeedCount(sel),
    };
  });

  fastify.post("/api/v1/insiders", { bodyLimit: 4 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAdmin(req, reply)) return;
    const b = req.body || {};
    const op = String(b.op || "");
    if (op === "parse") {
      insiders.insidersParseTick(Math.min(50, +b.n || 10)).catch(() => {});
      return { ok: true, started: 1, note: "parse run started" };
    }
    if (op === "edgar_tick") {
      insiders.edgarTick().catch(() => {});
      return { ok: true, started: 1, note: "EDGAR discovery tick started" };
    }
    if (op === "requeue") return insiders.insidersRequeue(!!b.all);
    if (op === "backfill") {
      insiders.insidersBackfill({ days: +b.days || undefined }).catch(() => {});
      return { ok: true, started: 1, note: "history walk started" };
    }
    if (op === "status") return { ok: true, status: insiders.insidersStatus() };
    return reply.code(400).send({ ok: false, error: "unknown op" });
  });

  // ---- Internal-cache hydration endpoints for xyz-monitor (report-enrich & scriptdata) ----
  fastify.get("/api/v1/ticker/:symbol/summary", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireRead(req, reply)) return;
    const tk = String((req.params && req.params.symbol) || "").toUpperCase().replace(/[^A-Z0-9.-]/g, "").slice(0, 16);
    if (!tk) return reply.code(400).send({ ok: false, error: "bad symbol" });
    const days = Math.max(1, Math.min(365, +((req.query && req.query.days) || 90)));
    const name = req.query && req.query.name ? String(req.query.name).slice(0, 80) : null;
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const clMap = insiders.insidersClustersFor([tk], since);
    return {
      ok: true,
      ticker: tk,
      days,
      at: Date.now(),
      insiderRoll: insiders.insidersTickerRoll(tk, days),
      insiderCluster: (clMap[tk] || [])[0] || null,
      whales: whale.smartMoneyWhales(tk, name),
      congressRoll: congress.congressTickerRoll(tk),
    };
  });

  fastify.get("/api/v1/scriptdata/events", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireRead(req, reply)) return;
    const q = req.query || {};
    const lane = String(q.lane || "insiders").toLowerCase();
    if (lane !== "insiders" && lane !== "congress") {
      return reply.code(400).send({ ok: false, error: "lane must be insiders or congress" });
    }
    const rawTickers = q.tickers
      ? String(q.tickers).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 100)
      : q.ticker
      ? [String(q.ticker).trim().toUpperCase()]
      : [];
    if (!rawTickers.length) return reply.code(400).send({ ok: false, error: "ticker or tickers required" });

    const out = {};
    for (const tk of rawTickers) {
      if (lane === "insiders") {
        const sinceMs = Math.max(0, +q.since || 0);
        out[tk] = {
          rows: insiders.insidersScript(tk, sinceMs),
          first: insiders.insidersFirst(tk),
        };
      } else {
        const sinceDay = /^\d{4}-\d{2}-\d{2}$/.test(String(q.since || "")) ? String(q.since) : "";
        out[tk] = {
          rows: congress.congressScript(tk, sinceDay),
          first: congress.congressFirst(tk),
        };
      }
    }
    return { ok: true, lane, at: Date.now(), tickers: out };
  });

  // ---- Admin: DB parity manifest & safe snapshot import ----
  fastify.get("/admin/db-manifest", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAdmin(req, reply)) return;
    return store.snapshotManifest({ hash: true });
  });

  fastify.register(async (impScope) => {
    // Preserve exact raw bytes for application/json uploads (e.g. whale.json) so x-expected-sha256 matches verbatim.
    impScope.removeContentTypeParser("application/json");
    impScope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });
    impScope.post("/admin/import/:name", { bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (!requireAdmin(req, reply)) return;
      const name = String((req.params && req.params.name) || "");
      if (!Object.hasOwn(SNAPSHOT_FILES, name)) {
        return reply.code(400).send({ ok: false, error: `unsupported snapshot "${name}"` });
      }
      if (ingest.enabled || anyLaneBusy()) {
        return reply.code(409).send({
          ok: false,
          error: "refusing snapshot import while INGEST_ENABLED=1 or pollers are active — set INGEST_ENABLED=0 first",
        });
      }
      const tmpPath = path.join(dataDir, `.${name}.import.${process.pid}.${Date.now()}.tmp`);
      try {
        if (req.body && typeof req.body.pipe === "function") {
          await pipeline(req.body, fs.createWriteStream(tmpPath));
        } else if (Buffer.isBuffer(req.body)) {
          fs.writeFileSync(tmpPath, req.body);
        } else {
          return reply.code(400).send({ ok: false, error: "expected application/octet-stream (or JSON for whale.json)" });
        }
        const expectedSha256 = req.headers["x-expected-sha256"] ? String(req.headers["x-expected-sha256"]).trim() : null;
        const res = store.importSnapshotFromTemp(name, tmpPath, { expectedSha256 });
        if (!res.ok) {
          try { fs.unlinkSync(tmpPath); } catch (_) {}
          return reply.code(422).send(res);
        }
        if (name === "whale.json") whale.hydrate();
        if (name === "insiders.db") insiders.resetClusterMemo();
        return res;
      } catch (e) {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
        return reply.code(500).send({ ok: false, error: String((e && e.message) || e) });
      }
    });
  });

  // One-shot server-to-server pull from xyz-monitor's VACUUM INTO exporter (ideal over Railway private network!)
  fastify.post("/admin/import/pull", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAdmin(req, reply)) return;
    if (ingest.enabled || anyLaneBusy()) {
      return reply.code(409).send({
        ok: false,
        error: "refusing snapshot pull while INGEST_ENABLED=1 or pollers are active — set INGEST_ENABLED=0 first",
      });
    }
    const b = req.body || {};
    const sourceUrl = String(b.sourceUrl || "").trim().replace(/\/+$/, "");
    const token = String(b.token || process.env.INTERNAL_AUTH_KEY || "").trim();
    if (!/^https?:\/\//i.test(sourceUrl)) {
      return reply.code(400).send({ ok: false, error: "sourceUrl (http/https) is required" });
    }
    const headers = token ? { authorization: "Bearer " + token, "x-internal-key": token } : {};
    const fetchFn = o.pullFetch || fetch;
    let mRes, sourceManifest;
    try {
      mRes = await fetchFn(sourceUrl + "/api/admin/filings-export/manifest", {
        headers,
        signal: AbortSignal.timeout(60 * 1000),
      });
      if (!mRes || !mRes.ok) {
        return reply.code(502).send({ ok: false, error: "source manifest HTTP " + (mRes ? mRes.status : "no response") });
      }
      sourceManifest = await mRes.json();
    } catch (e) {
      return reply.code(502).send({ ok: false, error: "source manifest failed: " + String((e && e.message) || e) });
    }
    const wanted = Array.isArray(b.files) && b.files.length
      ? b.files.filter((f) => Object.hasOwn(SNAPSHOT_FILES, f))
      : Object.keys(SNAPSHOT_FILES);
    const results = {};
    for (const name of wanted) {
      const srcInfo = sourceManifest && sourceManifest.files && sourceManifest.files[name];
      if (!srcInfo || !srcInfo.exists) {
        results[name] = { ok: true, skipped: true, reason: "not present on source" };
        continue;
      }
      const tmpPath = path.join(dataDir, `.${name}.pull.${process.pid}.${Date.now()}.tmp`);
      try {
        const fRes = await fetchFn(sourceUrl + "/api/admin/filings-export/" + encodeURIComponent(name), {
          headers,
          signal: AbortSignal.timeout(10 * 60 * 1000),
        });
        if (!fRes || !fRes.ok) {
          results[name] = { ok: false, error: "download HTTP " + (fRes ? fRes.status : "no response") };
          continue;
        }
        const expectedSha256 =
          (fRes.headers && fRes.headers.get && fRes.headers.get("x-snapshot-sha256")) || null;
        if (fRes.body && typeof fRes.body.getReader === "function") {
          await webBodyToFile(fRes.body, tmpPath, 2 * 1024 * 1024 * 1024);
        } else {
          fs.writeFileSync(tmpPath, Buffer.from(await fRes.arrayBuffer()));
        }
        const imp = store.importSnapshotFromTemp(name, tmpPath, {
          expectedSha256,
          expectedTables: srcInfo.tables || null,
        });
        if (!imp.ok) {
          try { fs.unlinkSync(tmpPath); } catch (_) {}
          results[name] = imp;
          continue;
        }
        if (name === "whale.json") whale.hydrate();
        if (name === "insiders.db") insiders.resetClusterMemo();
        results[name] = imp;
      } catch (e) {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
        results[name] = { ok: false, error: String((e && e.message) || e) };
      }
    }
    const allOk = Object.values(results).every((r) => r && r.ok);
    return {
      ok: allOk,
      parity: allOk ? "PASS" : "FAIL",
      results,
      manifest: store.snapshotManifest({ hash: false }),
    };
  });

  // ---- Admin: Roster & Webhooks ----
  fastify.post("/admin/roster", { bodyLimit: 512 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAdmin(req, reply)) return;
    const b = req.body || {};
    if (Array.isArray(b.stocks)) return roster.setRoster(b.stocks, "push");
    return roster.refresh();
  });

  fastify.get("/admin/webhooks", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAdmin(req, reply)) return;
    return { ok: true, webhooks: webhooks.status() };
  });

  fastify.post("/admin/webhooks/test", { bodyLimit: 4 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAdmin(req, reply)) return;
    return webhooks.emit("macro.ping", { service: "macro-service", version: pkg.version, at: Date.now() });
  });

  fastify.get("/admin/failure-buckets", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAdmin(req, reply)) return;
    const q = req.query || {};
    const minCount = q.min_count ? Number(q.min_count) : 1;
    const kind = typeof q.kind === "string" && q.kind.trim() ? q.kind.trim() : null;
    return {
      ok: true,
      summary: failureBuckets.summary(),
      buckets: failureBuckets.list({ minCount, kind }),
    };
  });

  fastify.post("/admin/failure-buckets/clear", { bodyLimit: 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAdmin(req, reply)) return;
    return failureBuckets.clear();
  });

  // ---- Background schedulers (strictly OFF when INGEST_ENABLED=0) ----
  const timers = [];
  function startSchedulers() {
    roster.start();
    if (!ingest.enabled) {
      log("INGEST_ENABLED=0 (safe mode) — background EDGAR/Congress/Senate pollers are PAUSED");
      return;
    }
    const addInterval = (fn, ms) => {
      const id = setInterval(() => { Promise.resolve().then(fn).catch((e) => log("tick error: " + (e && e.message))); }, ms);
      if (id && typeof id.unref === "function") id.unref();
      timers.push(id);
    };
    const addTimeout = (fn, ms) => {
      const id = setTimeout(() => { Promise.resolve().then(fn).catch((e) => log("boot tick error: " + (e && e.message))); }, ms);
      if (id && typeof id.unref === "function") id.unref();
      timers.push(id);
    };

    if (ingest.whale) {
      log("scheduler: whale 13F lane ENABLED");
      addInterval(() => whale.whaleTick(), 10 * 60 * 1000);
      addInterval(() => whale.whale13fTick(), 6 * HOUR);
      addTimeout(() => whale.whaleTick(), 20 * 1000);
      addTimeout(() => whale.whale13fTick(), 90 * 1000);
    }
    if (ingest.insiders) {
      log("scheduler: insiders Form 4 lane ENABLED");
      addInterval(() => insiders.edgarTick(), 60 * 1000);
      addInterval(() => insiders.insidersParseTick(), 45 * 1000);
      addTimeout(() => insiders.edgarTick(), 30 * 1000);
    }
    if (ingest.congress) {
      log("scheduler: congress House + Senate lane ENABLED");
      addInterval(() => congress.congressTick(), 6 * HOUR);
      addInterval(() => congress.senateTick(), HOUR);
      addTimeout(() => congress.congressTick(), 120 * 1000);
      addTimeout(() => congress.senateTick(), 4 * 60 * 1000);
    }
  }

  function stopSchedulers() {
    roster.stop();
    for (const id of timers.splice(0)) {
      clearInterval(id);
      clearTimeout(id);
    }
  }

  fastify.addHook("onClose", async () => {
    stopSchedulers();
    store.close();
  });

  return {
    fastify,
    store,
    roster,
    webhooks,
    whale,
    insiders,
    congress,
    ingest,
    startSchedulers,
    stopSchedulers,
  };
}

if (require.main === module) {
  const port = Math.max(1, +process.env.PORT || 8080);
  const host = process.env.HOST || "0.0.0.0";
  const app = createApp();
  app.startSchedulers();
  app.fastify
    .listen({ port, host })
    .then(() => {
      console.log(`[macro] listening on http://${host}:${port} (dataDir=${app.store.dataDir}, ingest=${app.ingest.enabled ? "ON" : "PAUSED"})`);
    })
    .catch((err) => {
      console.error("[macro] failed to start:", err);
      process.exit(1);
    });

  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      app.fastify.close().finally(() => process.exit(0));
    });
  }
}

module.exports = { createApp };
