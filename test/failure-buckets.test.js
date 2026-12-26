"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createFailureBuckets, MAX_SAMPLES } = require("../src/lib/failure-buckets");
const { createApp } = require("../src/server");

describe("failure-buckets", () => {
  it("persists atomically, redacts tokens, caps samples, and prunes to maxBuckets", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "macro-fb-"));
    try {
      let t = 1000;
      const fb = createFailureBuckets({ dataDir: tmp, maxBuckets: 3, now: () => ++t });
      for (let i = 0; i < MAX_SAMPLES + 3; i++) {
        fb.record("insiders-no-sym", "ACME PRIVATE CORP", `0001-26-00000${i} Bearer secret_tok_${i}`);
      }
      const rows = fb.list();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].count, MAX_SAMPLES + 3);
      assert.equal(rows[0].samples.length, MAX_SAMPLES);
      assert.ok(rows[0].samples.every((s) => !s.includes("secret_tok_")));

      // Verify persistence across reload and minCount filtering before pruning evicts ACME
      const fb2 = createFailureBuckets({ dataDir: tmp, maxBuckets: 3, now: () => ++t });
      assert.equal(fb2.list()[0].count, MAX_SAMPLES + 3);
      assert.equal(fb2.list({ minCount: 3 }).length, 1);

      // Verify recency pruning cap (3 newer distinct buckets evict oldest ACME)
      fb2.record("congress-ocr-empty", "reason-1", "doc1");
      fb2.record("congress-ocr-empty", "reason-2", "doc2");
      fb2.record("congress-ocr-fail", "timeout", "doc3");
      assert.equal(fb2.list().length, 3);
      assert.equal(fb2.list({ kind: "congress-ocr-fail" }).length, 1);
      assert.equal(fb2.list({ minCount: 3 }).length, 0);

      fb2.clear();
      assert.equal(fb2.list().length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exposes /admin/failure-buckets behind MACRO_SERVICE_ADMIN_KEY", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "macro-fb-http-"));
    const app = await createApp({
      dataDir: tmp,
      adminKey: "adm_secret_test_key_123456",
      apiKey: "read_secret_test_key_123456",
      ingestEnabled: false,
      log: () => {},
    });
    try {
      const denied = await app.fastify.inject({ method: "GET", url: "/admin/failure-buckets" });
      assert.equal(denied.statusCode, 403);

      const ok = await app.fastify.inject({
        method: "GET",
        url: "/admin/failure-buckets?min_count=3",
        headers: { "x-api-key": "adm_secret_test_key_123456" },
      });
      assert.equal(ok.statusCode, 200);
      const body = ok.json();
      assert.equal(body.ok, true);
      assert.deepEqual(body.buckets, []);
      assert.equal(body.summary.bucketCount, 0);
    } finally {
      await app.fastify.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
