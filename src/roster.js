"use strict";

// Non-blocking equity roster puller from xyz-monitor (/api/internal/roster).
// Persists the last good roster to DATA_DIR/roster-cache.json so macro.ts9.tools
// boots cleanly even if xyz-monitor is restarting or unreachable.

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_REFRESH_MS = 15 * 60 * 1000;

function normalizeEntry(e) {
  if (!e) return null;
  if (typeof e === "string") {
    const tk = e.trim().toUpperCase();
    return tk ? { key: tk, ticker: tk, name: null } : null;
  }
  if (typeof e === "object") {
    const tk = String(e.ticker || e.symbol || e.key || "").trim().toUpperCase();
    const key = String(e.key || e.coin || tk).trim().toUpperCase();
    if (!tk) return null;
    return {
      key: key || tk,
      ticker: tk,
      name: e.name ? String(e.name) : null,
      preipo: !!e.preipo,
      foreign: !!e.foreign,
    };
  }
  return null;
}

function createRosterManager(opts) {
  const o = opts || {};
  const dataDir = o.dataDir;
  const cacheFile = path.join(dataDir, "roster-cache.json");
  const fetchFn = o.fetch || ((...a) => fetch(...a));
  const log = typeof o.log === "function" ? o.log : () => {};

  let state = {
    stocks: [],
    updatedAt: null,
    source: "empty",
    lastError: null,
    lastAttemptAt: null,
  };

  function hydrate() {
    try {
      if (!fs.existsSync(cacheFile)) return;
      const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (raw && Array.isArray(raw.stocks)) {
        state.stocks = raw.stocks.map(normalizeEntry).filter(Boolean);
        state.updatedAt = raw.updatedAt || null;
        state.source = state.stocks.length ? "cache" : "empty";
      }
    } catch (_) {}
  }

  function persist() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = cacheFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ stocks: state.stocks, updatedAt: state.updatedAt }, null, 2));
      fs.renameSync(tmp, cacheFile);
    } catch (_) {}
  }

  function setRoster(stocks, source) {
    const clean = (Array.isArray(stocks) ? stocks : []).map(normalizeEntry).filter(Boolean);
    const seen = new Set();
    const dedup = [];
    for (const s of clean) {
      const k = s.key + "|" + s.ticker;
      if (seen.has(k)) continue;
      seen.add(k);
      dedup.push(s);
    }
    state.stocks = dedup;
    state.updatedAt = Date.now();
    state.source = source || "manual";
    state.lastError = null;
    persist();
    return { ok: true, count: dedup.length, updatedAt: state.updatedAt };
  }

  async function refresh() {
    const url = String(o.url || process.env.ROSTER_URL || "").trim();
    const key = String(o.internalKey || process.env.INTERNAL_AUTH_KEY || "").trim();
    state.lastAttemptAt = Date.now();
    if (!url) {
      return { ok: false, skipped: true, reason: "ROSTER_URL not configured", count: state.stocks.length };
    }
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 10 * 1000);
    try {
      const headers = { accept: "application/json" };
      if (key) headers["x-internal-key"] = key;
      const res = await fetchFn(url, { headers, signal: ac.signal });
      if (!res || !res.ok) {
        const err = "HTTP " + (res ? res.status : "no response");
        state.lastError = err;
        return { ok: false, error: err, count: state.stocks.length };
      }
      const body = await res.json();
      const list = Array.isArray(body && body.stocks) ? body.stocks : Array.isArray(body) ? body : null;
      if (!list) {
        state.lastError = "invalid roster payload";
        return { ok: false, error: state.lastError, count: state.stocks.length };
      }
      const r = setRoster(list, "remote");
      log(`roster: synced ${r.count} equity name(s) from ${url}`);
      return r;
    } catch (e) {
      state.lastError = String((e && e.message) || e).slice(0, 140);
      return { ok: false, error: state.lastError, count: state.stocks.length };
    } finally {
      clearTimeout(t);
    }
  }

  function entries() {
    return state.stocks;
  }

  function tickers() {
    const out = new Set();
    for (const e of state.stocks) {
      if (e.key) out.add(e.key);
      if (e.ticker) out.add(e.ticker);
    }
    return [...out];
  }

  function status() {
    return {
      count: state.stocks.length,
      updatedAt: state.updatedAt,
      source: state.source,
      configured: !!String(o.url || process.env.ROSTER_URL || "").trim(),
      lastAttemptAt: state.lastAttemptAt,
      lastError: state.lastError,
    };
  }

  let timer = null;
  function start(intervalMs) {
    if (timer) return;
    // Non-blocking startup pull; falls back to disk cache if remote is restarting.
    refresh().catch(() => {});
    timer = setInterval(() => {
      refresh().catch(() => {});
    }, Math.max(60 * 1000, +intervalMs || DEFAULT_REFRESH_MS));
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  hydrate();

  return {
    entries,
    tickers,
    setRoster,
    refresh,
    status,
    start,
    stop,
  };
}

module.exports = { createRosterManager };
