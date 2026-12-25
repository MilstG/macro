"use strict";

const fs = require("node:fs");
const { whaleNameKey } = require("../compute");

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const FUND_TTL = 24 * HOUR;
const EXT_TIMEOUT_MS = 25 * 1000;

function sleep(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function cikPad(cik) {
  return String(cik).padStart(10, "0");
}

function secUserAgent(version) {
  const contact = String(process.env.SEC_CONTACT || "ops@macro-service.local").trim();
  return `macro-service/${version || "1.0.0"} (${contact})`;
}

async function webBodyBuf(res, maxBytes, label) {
  const cl = res && res.headers && res.headers.get ? +res.headers.get("content-length") : 0;
  if (cl > maxBytes) throw new Error(`${label || "response"} exceeds ${maxBytes} bytes`);
  if (!res || !res.body || typeof res.body.getReader !== "function") {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error(`${label || "response"} exceeds ${maxBytes} bytes`);
    return Buffer.from(ab);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const b = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += b.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new Error(`${label || "response"} exceeds ${maxBytes} bytes`);
      }
      chunks.push(b);
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  return Buffer.concat(chunks, total);
}

async function webBodyText(res, maxBytes, label) {
  const buf = await webBodyBuf(res, maxBytes, label);
  return buf.toString("utf8");
}

async function webBodyToFile(body, destPath, maxBytes) {
  const reader = body.getReader();
  const ws = fs.createWriteStream(destPath);
  let total = 0;
  let failed = null;
  ws.on("error", (err) => { failed = err; });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (failed) throw failed;
      const b = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += b.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new Error(`download exceeds ${maxBytes} bytes`);
      }
      if (!ws.write(b)) {
        await new Promise((resolve, reject) => {
          ws.once("drain", resolve);
          ws.once("error", reject);
        });
      }
    }
    await new Promise((resolve, reject) => {
      ws.end((err) => (err ? reject(err) : resolve()));
    });
    return total;
  } catch (err) {
    try { ws.destroy(); } catch (_) {}
    try { fs.unlinkSync(destPath); } catch (_) {}
    throw err;
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
}

function createSecClient(opts) {
  const o = opts || {};
  const extFetch = o.extFetch || ((...a) => fetch(...a));
  const ua = o.userAgent || secUserAgent(o.version);
  let cikMaps = null;
  let cikMapsAt = 0;
  let cikMapsInflight = null;
  let whaleNameMap = null;
  let whaleNameMapAt = 0;
  let whaleSymSet = null;

  async function extGet(url, kind, extraHeaders) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), EXT_TIMEOUT_MS);
    try {
      const res = await extFetch(url, {
        headers: Object.assign(
          {
            "user-agent": ua,
            accept: kind === "xml" ? "application/xml" : "application/json",
          },
          extraHeaders || {}
        ),
        signal: ac.signal,
      });
      if (!res || !res.ok) return { ok: false, error: "HTTP " + (res ? res.status : "no response") };
      let text;
      try {
        text = await webBodyText(res, 64 * 1024 * 1024, "SEC response");
      } catch (_) {
        return { ok: false, error: "response too large" };
      }
      return { ok: true, body: kind === "xml" ? text : JSON.parse(text) };
    } catch (e) {
      return { ok: false, error: "fetch failed: " + (e && e.message) };
    } finally {
      clearTimeout(t);
    }
  }

  async function ensureCikMapsRun() {
    const now = Date.now();
    const co = new Map();
    const mf = new Map();
    const a = await extGet("https://www.sec.gov/files/company_tickers.json", "json");
    if (a.ok && a.body && typeof a.body === "object") {
      for (const k of Object.keys(a.body)) {
        const e = a.body[k];
        if (e && e.ticker && e.cik_str != null) {
          co.set(String(e.ticker).toUpperCase(), { cik: +e.cik_str, name: e.title || null });
        }
      }
    }
    const b = await extGet("https://www.sec.gov/files/company_tickers_mf.json", "json");
    if (b.ok && b.body && Array.isArray(b.body.data) && Array.isArray(b.body.fields)) {
      const fi = {};
      b.body.fields.forEach((f, i) => {
        fi[String(f).toLowerCase()] = i;
      });
      for (const row of b.body.data) {
        const sym = String(row[fi.symbol] || "").toUpperCase();
        if (sym && !mf.has(sym) && row[fi.cik] != null) {
          mf.set(sym, { cik: +row[fi.cik], seriesId: row[fi.seriesid] || null, name: null });
        }
      }
    }
    if (!co.size && !mf.size) return null;
    cikMaps = { co, mf };
    cikMapsAt = now;
    return cikMaps;
  }

  function ensureCikMaps() {
    if (cikMaps && Date.now() - cikMapsAt < FUND_TTL) return Promise.resolve(cikMaps);
    if (!cikMapsInflight) {
      cikMapsInflight = ensureCikMapsRun().finally(() => {
        cikMapsInflight = null;
      });
    }
    return cikMapsInflight;
  }

  async function whaleTickerMap() {
    const now = Date.now();
    if (whaleNameMap && now - whaleNameMapAt < FUND_TTL) return whaleNameMap;
    const maps = await ensureCikMaps();
    if (!maps) return whaleNameMap;
    whaleSymSet = new Set(maps.co.keys());
    const m = new Map();
    const dead = new Set();
    for (const [sym, e] of maps.co) {
      if (!e || !e.name) continue;
      const k = whaleNameKey(e.name);
      if (!k || dead.has(k)) continue;
      if (m.has(k) && m.get(k) !== sym) {
        m.delete(k);
        dead.add(k);
        continue;
      }
      m.set(k, sym);
    }
    whaleNameMap = m;
    whaleNameMapAt = now;
    return m;
  }

  function whaleTickerOf(name, tmap) {
    if (!tmap) return null;
    return tmap.get(whaleNameKey(name)) || null;
  }

  return {
    extFetch,
    userAgent: ua,
    extGet,
    ensureCikMaps,
    whaleTickerMap,
    whaleTickerOf,
    getWhaleSymSet: () => whaleSymSet,
    getCikMaps: () => cikMaps,
  };
}

module.exports = {
  HOUR,
  DAY,
  sleep,
  cikPad,
  secUserAgent,
  webBodyBuf,
  webBodyText,
  webBodyToFile,
  createSecClient,
};
