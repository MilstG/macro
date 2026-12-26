"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildEftsUrl, normForms, normalizeHit, createEftsLane } = require("../src/lanes/efts");

test("efts: URL building, form allowlisting, and hit normalization", () => {
  const forms = normForms("8-K, evil-form, sc 13d, s-3");
  assert.deepEqual(forms, ["8-K", "SC 13D", "S-3"]);

  const url = buildEftsUrl({ q: "guidance", forms, from: "2026-01-01", to: "2026-12-01", limit: 100, cik: 1045810 });
  assert.ok(url.startsWith("https://efts.sec.gov/LATEST/search-index?"));
  assert.ok(url.includes("ciks=0001045810"));
  assert.ok(url.includes("size=25"));
  assert.ok(url.includes("startdt=2026-01-01"));

  const h = normalizeHit({
    _id: "0001045810-26-000123:nvda-20261201.htm",
    _source: {
      form: "8-K",
      file_date: "2026-12-02",
      ciks: ["0001045810"],
      adsh: "0001045810-26-000123",
      display_names: ["NVIDIA CORP  (NVDA)  (CIK 0001045810)"],
      items: ["2.02", "9.01"],
      file_description: "Earnings release",
    },
  });
  assert.equal(h.form, "8-K");
  assert.equal(h.url, "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000123/nvda-20261201.htm");
  assert.deepEqual(h.items, ["2.02", "9.01"]);
});

test("efts: resolves CIK via maps.co, parses res.body, caches identical searches, and validates inputs", async () => {
  let calls = 0;
  const lane = createEftsLane({
    sec: {
      ensureCikMaps: async () => ({ co: new Map([["NVDA", { cik: 1045810, name: "NVIDIA" }]]), mf: new Map() }),
      extGet: async (url) => {
        calls++;
        assert.ok(url.includes("ciks=0001045810"));
        return {
          ok: true,
          body: {
            hits: {
              total: { value: 1 },
              hits: [{ _id: "0001045810-26-000001:doc.htm", _source: { form: "8-K", file_date: "2026-12-10", ciks: ["0001045810"], adsh: "0001045810-26-000001", display_names: ["NVIDIA CORP"] } }],
            },
          },
        };
      },
    },
  });

  const bad = await lane.searchFilings({});
  assert.equal(bad.ok, false);
  assert.equal(bad.statusCode, 400);

  const r1 = await lane.searchFilings({ ticker: "nvda", q: "data center", forms: "8-K" });
  assert.equal(r1.ok, true);
  assert.equal(r1.cached, false);
  assert.equal(r1.cik, 1045810);
  assert.equal(r1.hits.length, 1);

  const r2 = await lane.searchFilings({ ticker: "NVDA", q: "data center", forms: "8-K" });
  assert.equal(r2.ok, true);
  assert.equal(r2.cached, true);
  assert.equal(calls, 1);

  // Reversed form order hits the same cache entry
  const r3 = await lane.searchFilings({ ticker: "NVDA", q: "data center", forms: "8-K,10-Q" });
  const r4 = await lane.searchFilings({ ticker: "NVDA", q: "data center", forms: "10-Q,8-K" });
  assert.equal(r3.cached, false);
  assert.equal(r4.cached, true);
  assert.equal(calls, 2);

  // Path-traversal docPart falls back to directory URL (never leaks ../)
  const badHit = normalizeHit({
    _id: "0001045810-26-000123:../secret.htm",
    _source: { ciks: ["0001045810"], adsh: "0001045810-26-000123" },
  });
  assert.equal(badHit.url, "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000123/");
});

test("efts: resolves dual-class dot ticker (BRK.B) via hyphenated maps.co entry (BRK-B)", async () => {
  const lane = createEftsLane({
    sec: {
      ensureCikMaps: async () => ({ co: new Map([["BRK-B", { cik: 1067983, name: "BERKSHIRE" }]]), mf: new Map() }),
      extGet: async (url) => {
        assert.ok(url.includes("ciks=0001067983"));
        return { ok: true, body: { hits: { total: { value: 0 }, hits: [] } } };
      },
    },
  });
  const r = await lane.searchFilings({ ticker: "BRK.B", q: "insurance" });
  assert.equal(r.ok, true);
  assert.equal(r.cik, 1067983);
});
