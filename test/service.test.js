"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createApp } = require("../src/server");
const { sha256File } = require("../src/store");
const { verifySignature } = require("../src/webhooks");

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "macro-svc-test-"));
}

describe("macro-service API, auth, lanes, webhooks & safe DB import", () => {
  let dir;
  let app;

  beforeEach(() => {
    dir = mkTmp();
  });

  afterEach(async () => {
    if (app) {
      await app.fastify.close();
      app = null;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("defaults INGEST_ENABLED=0 and serves /health and /status publicly", async () => {
    app = createApp({ dataDir: dir, apiKey: "read-secret", adminKey: "admin-secret" });
    assert.equal(app.ingest.enabled, false);
    assert.equal(app.ingest.whale, false);
    assert.equal(app.ingest.insiders, false);
    assert.equal(app.ingest.congress, false);

    const h = await app.fastify.inject({ method: "GET", url: "/health" });
    assert.equal(h.statusCode, 200);
    const body = h.json();
    assert.equal(body.ok, true);
    assert.equal(body.ingest.enabled, false);
    assert.equal(body.auth.readKeySet, true);
    assert.equal(body.auth.adminKeySet, true);

    const st = await app.fastify.inject({ method: "GET", url: "/status" });
    assert.equal(st.statusCode, 200);
    assert.match(st.body, /INGEST PAUSED/);
  });

  it("enforces read and admin API key isolation", async () => {
    app = createApp({ dataDir: dir, apiKey: "read-key", adminKey: "admin-key" });

    // Unauthenticated read -> 401
    const r0 = await app.fastify.inject({ method: "GET", url: "/api/v1/whale" });
    assert.equal(r0.statusCode, 401);

    // Read key works on GET
    const r1 = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/whale",
      headers: { "x-api-key": "read-key" },
    });
    assert.equal(r1.statusCode, 200);
    assert.ok(Array.isArray(r1.json().watch));

    // Read key denied on admin route -> 403
    const a0 = await app.fastify.inject({
      method: "GET",
      url: "/admin/db-manifest",
      headers: { "x-api-key": "read-key" },
    });
    assert.equal(a0.statusCode, 403);

    // Admin key succeeds on admin route and read route
    const a1 = await app.fastify.inject({
      method: "GET",
      url: "/admin/db-manifest",
      headers: { "x-api-key": "admin-key" },
    });
    assert.equal(a1.statusCode, 200);
    assert.equal(a1.json().ok, true);
  });

  it("serves 13F whale watchlist, Insiders feed/clusters, Congress feed/watch, summary, and scriptdata", async () => {
    app = createApp({ dataDir: dir, apiKey: "rk", adminKey: "ak" });

    // Add a watched 13F fund
    const addRes = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/whale/watch",
      headers: { "x-api-key": "ak" },
      payload: { op: "add", cik: 1067983, name: "BERKSHIRE HATHAWAY INC" },
    });
    assert.equal(addRes.statusCode, 200);
    assert.equal(addRes.json().ok, true);
    assert.equal(addRes.json().fund.key, "BERKSHIRE");

    const wRes = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/whale",
      headers: { "x-api-key": "rk" },
    });
    assert.equal(wRes.statusCode, 200);
    assert.equal(wRes.json().watch.length, 1);
    const etag = wRes.headers.etag;
    assert.ok(etag);
    const w304 = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/whale",
      headers: { "x-api-key": "rk", "if-none-match": etag },
    });
    assert.equal(w304.statusCode, 304);

    // Seed insiders cluster (3 distinct buyers within 10 days)
    const today = new Date().toISOString().slice(0, 10);
    const now = Date.now();
    for (let i = 1; i <= 3; i++) {
      const acc = `0000000001-26-00000${i}`;
      app.store.insidersQueue([{ acc, tk: "NVDA", form: "4", filed: now - i * 1000, url: "https://www.sec.gov/Archives/edgar/data/1/x" }]);
      app.store.insidersSave(
        acc,
        { tk: "NVDA", issuer: "NVIDIA CORP", period: today, owner: `INSIDER ${i}`, role: "officer", title: "Chief Officer", nDeriv: 0 },
        [{ ln: 0, kind: "S", txDate: today, code: "P", act: "buy", ad: "A", shares: 1000, price: 100, value: 100000, own: 5000, dir: "D", plan: 0, sec: "Common Stock" }]
      );
    }

    const insFeed = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/insiders?codes=P&cluster=1",
      headers: { "x-api-key": "rk" },
    });
    assert.equal(insFeed.statusCode, 200);
    assert.equal(insFeed.json().feed.length, 3);
    assert.ok(insFeed.json().clusters.NVDA);
    assert.equal(insFeed.json().clusters.NVDA[0].n, 3);

    // Seed Congress filing + transaction + watch
    app.store.congressUpsertFilings([
      {
        id: "H:20026001", chamber: "H", docId: "20026001", yr: 2026,
        member: "Pelosi, Nancy", lname: "Pelosi", fname: "Nancy", suffix: "",
        state: "CA", dist: "11", type: "ptr", typeRaw: "P", filed: today,
        url: "https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20026001.pdf",
        amends: null, parsed: 0, nTx: null,
      },
    ]);
    app.store.congressSaveTx("H:20026001", [
      { owner: "SP", asset: "NVIDIA Corp", ticker: "NVDA", act: "buy", txDate: today, notified: today, loAmt: 1000001, hiAmt: 5000000, tkSrc: "form", atype: "ST", src: "pdf" },
    ]);
    const cw = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/congress",
      headers: { "x-api-key": "ak" },
      payload: { op: "watch", member: "Pelosi, Nancy", on: true, notify: true },
    });
    assert.equal(cw.statusCode, 200);
    assert.equal(cw.json().watched, true);

    const cFeed = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/congress?feed=1&starred=1",
      headers: { "x-api-key": "rk" },
    });
    assert.equal(cFeed.statusCode, 200);
    assert.equal(cFeed.json().feed.length, 1);
    assert.equal(cFeed.json().feed[0].ticker, "NVDA");

    // Combined ticker summary endpoint for report-enrich
    const sum = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/ticker/NVDA/summary",
      headers: { "x-api-key": "rk" },
    });
    assert.equal(sum.statusCode, 200);
    assert.equal(sum.json().insiderRoll.nBuy, 3);
    assert.equal(sum.json().insiderCluster.n, 3);
    assert.equal(sum.json().congressRoll.buys, 1);

    // Scriptdata events endpoint
    const sdIns = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/scriptdata/events?lane=insiders&tickers=NVDA&since=0",
      headers: { "x-api-key": "rk" },
    });
    assert.equal(sdIns.statusCode, 200);
    assert.equal(sdIns.json().tickers.NVDA.rows.length, 3);

    const sdCg = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/scriptdata/events?lane=congress&tickers=NVDA",
      headers: { "x-api-key": "rk" },
    });
    assert.equal(sdCg.statusCode, 200);
    assert.equal(sdCg.json().tickers.NVDA.rows.length, 1);
  });

  it("safely validates & imports SQLite snapshots and refuses corrupt files, hash mismatch, or active ingestion", async () => {
    // Build a valid source congress.db snapshot in a separate temp dir
    const srcDir = mkTmp();
    try {
      const srcDbPath = path.join(srcDir, "congress.db");
      const db = new DatabaseSync(srcDbPath);
      db.exec(`
        CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
        CREATE TABLE filing(
          id TEXT PRIMARY KEY, chamber TEXT, docId TEXT, yr INTEGER,
          member TEXT, lname TEXT, fname TEXT, suffix TEXT, state TEXT, dist TEXT,
          type TEXT, typeRaw TEXT, filed TEXT, url TEXT, amends TEXT,
          parsed INTEGER, nTx INTEGER, tries INTEGER, pnote TEXT) WITHOUT ROWID;
        CREATE TABLE tx(
          fid TEXT, ln INTEGER, owner TEXT, asset TEXT, ticker TEXT, act TEXT,
          txDate TEXT, notified TEXT, loAmt REAL, hiAmt REAL,
          tkSrc TEXT, atype TEXT, src TEXT, cmt TEXT, PRIMARY KEY(fid, ln)) WITHOUT ROWID;
        CREATE TABLE watch(member TEXT PRIMARY KEY, at INTEGER, notify INTEGER) WITHOUT ROWID;
        INSERT INTO filing(id,chamber,docId,yr,member,lname,fname,suffix,state,dist,type,typeRaw,filed,url,amends,parsed,nTx,tries,pnote)
          VALUES('H:99999','H','99999',2026,'Test, Rep','Test','Rep','','NY','01','ptr','P','2026-12-20','https://example.com',NULL,1,1,0,NULL);
        INSERT INTO tx(fid,ln,owner,asset,ticker,act,txDate,notified,loAmt,hiAmt,tkSrc,atype,src,cmt)
          VALUES('H:99999',0,'SP','Apple Inc','AAPL','buy','2026-12-18','2026-12-19',15001,50000,'form','ST','pdf',NULL);
      `);
      db.close();
      const sha = sha256File(srcDbPath);
      const rawBytes = fs.readFileSync(srcDbPath);

      // 1. Refuse when INGEST_ENABLED=1
      const activeApp = createApp({ dataDir: dir, adminKey: "ak", ingestEnabled: true });
      const blocked = await activeApp.fastify.inject({
        method: "POST",
        url: "/admin/import/congress.db",
        headers: { "x-api-key": "ak", "content-type": "application/octet-stream", "x-expected-sha256": sha },
        payload: rawBytes,
      });
      assert.equal(blocked.statusCode, 409);
      await activeApp.fastify.close();

      // 2. Safe mode (INGEST_ENABLED=0): reject bad SHA-256 and corrupt payload
      app = createApp({ dataDir: dir, adminKey: "ak", ingestEnabled: false });
      const badSha = await app.fastify.inject({
        method: "POST",
        url: "/admin/import/congress.db",
        headers: { "x-api-key": "ak", "content-type": "application/octet-stream", "x-expected-sha256": "deadbeef" },
        payload: rawBytes,
      });
      assert.equal(badSha.statusCode, 422);

      const corrupt = await app.fastify.inject({
        method: "POST",
        url: "/admin/import/congress.db",
        headers: { "x-api-key": "ak", "content-type": "application/octet-stream" },
        payload: Buffer.from("not a sqlite file"),
      });
      assert.equal(corrupt.statusCode, 422);

      // 3. Valid upload succeeds, atomically swaps, and serves imported rows immediately
      const okImp = await app.fastify.inject({
        method: "POST",
        url: "/admin/import/congress.db",
        headers: { "x-api-key": "ak", "content-type": "application/octet-stream", "x-expected-sha256": sha },
        payload: rawBytes,
      });
      assert.equal(okImp.statusCode, 200);
      assert.equal(okImp.json().ok, true);
      assert.equal(okImp.json().inspection.tables.filing, 1);
      assert.equal(okImp.json().inspection.tables.tx, 1);

      const feed = await app.fastify.inject({
        method: "GET",
        url: "/api/v1/congress?feed=1",
        headers: { "x-api-key": "ak" },
      });
      assert.equal(feed.statusCode, 200);
      assert.equal(feed.json().feed.length, 1);
      assert.equal(feed.json().feed[0].ticker, "AAPL");
    } finally {
      fs.rmSync(srcDir, { recursive: true, force: true });
    }
  });

  it("signs outbound webhooks with HMAC-SHA256", async () => {
    const received = [];
    app = createApp({
      dataDir: dir,
      adminKey: "ak",
      webhookUrl: "https://example.test/api/webhooks/macro-service",
      webhookSecret: "top-secret-hmac",
      webhookFetch: async (url, init) => {
        received.push({ url, headers: init.headers, body: init.body });
        return { ok: true, status: 200 };
      },
    });

    const res = await app.fastify.inject({
      method: "POST",
      url: "/admin/webhooks/test",
      headers: { "x-api-key": "ak" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().ok, true);
    assert.equal(received.length, 1);
    assert.equal(
      verifySignature("top-secret-hmac", received[0].body, received[0].headers["x-macro-signature"]),
      true
    );
    assert.equal(
      verifySignature("wrong-secret", received[0].body, received[0].headers["x-macro-signature"]),
      false
    );
  });

  it("supports server-to-server /admin/import/pull with SHA-256 + row-count parity verification and /admin/roster", async () => {
    const srcDir = mkTmp();
    try {
      const whaleJsonPath = path.join(srcDir, "whale.json");
      fs.writeFileSync(
        whaleJsonPath,
        JSON.stringify({
          ts: Date.now(),
          watch: [{ key: "BERKSHIRE", name: "BERKSHIRE HATHAWAY INC", cik: 1067983, notify: 1, addedAt: Date.now() }],
          filings: {},
          unseen: {},
          seasons: {},
        })
      );
      const whaleSha = sha256File(whaleJsonPath);
      const whaleBuf = fs.readFileSync(whaleJsonPath);

      app = createApp({
        dataDir: dir,
        adminKey: "ak",
        ingestEnabled: false,
        pullFetch: async (url) => {
          if (url.endsWith("/manifest")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                files: {
                  "whale.json": { exists: true, kind: "json", sha256: whaleSha },
                  "whale13f.db": { exists: false },
                  "insiders.db": { exists: false },
                  "congress.db": { exists: false },
                },
              }),
            };
          }
          if (url.endsWith("/whale.json")) {
            return {
              ok: true,
              status: 200,
              headers: { get: (k) => (k.toLowerCase() === "x-snapshot-sha256" ? whaleSha : null) },
              arrayBuffer: async () => whaleBuf.buffer.slice(whaleBuf.byteOffset, whaleBuf.byteOffset + whaleBuf.byteLength),
            };
          }
          return { ok: false, status: 404 };
        },
      });

      const pullRes = await app.fastify.inject({
        method: "POST",
        url: "/admin/import/pull",
        headers: { "x-api-key": "ak" },
        payload: { sourceUrl: "http://xyz-monitor.railway.internal:3000", token: "internal-tok" },
      });
      assert.equal(pullRes.statusCode, 200);
      assert.equal(pullRes.json().ok, true);
      assert.equal(pullRes.json().parity, "PASS");
      assert.equal(app.whale.getWhale().watch.length, 1);
      assert.equal(app.whale.getWhale().watch[0].key, "BERKSHIRE");

      const rPush = await app.fastify.inject({
        method: "POST",
        url: "/admin/roster",
        headers: { "x-api-key": "ak" },
        payload: { stocks: [{ key: "NVDA", ticker: "NVDA" }, { key: "AAPL", ticker: "AAPL" }] },
      });
      assert.equal(rPush.statusCode, 200);
      assert.equal(rPush.json().count, 2);
      assert.deepEqual(app.roster.tickers().sort(), ["AAPL", "NVDA"]);

      // Direct application/json upload with pretty whitespace must preserve exact SHA-256 bytes
      const prettyPath = path.join(srcDir, "whale-pretty.json");
      const prettyJson = JSON.stringify({ ts: Date.now(), watch: [], filings: {}, unseen: {}, seasons: {} }, null, 2) + "\n";
      fs.writeFileSync(prettyPath, prettyJson);
      const prettySha = sha256File(prettyPath);
      const directImp = await app.fastify.inject({
        method: "POST",
        url: "/admin/import/whale.json",
        headers: { "x-api-key": "ak", "content-type": "application/json", "x-expected-sha256": prettySha },
        payload: prettyJson,
      });
      assert.equal(directImp.statusCode, 200);
      assert.equal(directImp.json().ok, true);
      assert.equal(directImp.json().sha256, prettySha);
    } finally {
      fs.rmSync(srcDir, { recursive: true, force: true });
    }
  });
});
