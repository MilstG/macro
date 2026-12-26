"use strict";

// Bounded, redacted JSON failure-bucket store persisted atomically under DATA_DIR/failure-buckets.json.
// Zero SQLite migration risk: tracks recurring OCR parse misses and Form 4 noSym issuers so weekly
// deterministic RSI checks can prioritize regex/alias improvements.

const fs = require("node:fs");
const path = require("node:path");

const MAX_BUCKETS = 50;
const MAX_SAMPLES = 5;
const MAX_SAMPLE_LEN = 240;

function redactText(value) {
  return String(value == null ? "" : value)
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***")
    .replace(/([?&](?:api_key|apiKey|key|token|secret)=)[^&\s]+/gi, "$1***")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
}

function normKey(kind, key) {
  const k = redactText(kind || "other").toLowerCase().slice(0, 40) || "other";
  const sub = redactText(key || "unknown").toLowerCase().slice(0, 100) || "unknown";
  return `${k}:${sub}`;
}

function createFailureBuckets(opts) {
  const o = opts || {};
  const maxBuckets = Math.max(1, Math.min(200, Math.round(o.maxBuckets || MAX_BUCKETS)));
  const maxSamples = Math.max(1, Math.min(20, Math.round(o.maxSamples || MAX_SAMPLES)));
  const file = o.dataDir ? path.join(o.dataDir, "failure-buckets.json") : null;
  const now = typeof o.now === "function" ? o.now : Date.now;
  let buckets = {};
  let dirty = false;

  function load() {
    if (!file) return;
    try {
      if (!fs.existsSync(file)) return;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.buckets && typeof parsed.buckets === "object") {
        buckets = parsed.buckets;
      }
    } catch (_) {
      buckets = {};
    }
  }

  function flush() {
    if (!file || !dirty) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, updatedAt: now(), buckets }, null, 2));
      fs.renameSync(tmp, file);
      dirty = false;
    } catch (_) {
      // Never break scraping/OCR lanes due to telemetry persistence failures
    }
  }

  function prune() {
    const entries = Object.entries(buckets);
    if (entries.length <= maxBuckets) return;
    entries.sort((a, b) => (b[1].lastSeenAt || 0) - (a[1].lastSeenAt || 0) || (b[1].count || 0) - (a[1].count || 0));
    const next = {};
    for (const [id, val] of entries.slice(0, maxBuckets)) next[id] = val;
    buckets = next;
  }

  function record(kind, key, sample) {
    try {
      const ts = now();
      const id = normKey(kind, key);
      const cleanKind = redactText(kind || "other").toLowerCase().slice(0, 40) || "other";
      const cleanKey = redactText(key || "unknown").slice(0, 100) || "unknown";
      const cleanSample = sample != null ? redactText(sample).slice(0, MAX_SAMPLE_LEN) : "";
      const existing = buckets[id];
      if (!existing) {
        buckets[id] = {
          id,
          kind: cleanKind,
          key: cleanKey,
          count: 1,
          firstSeenAt: ts,
          lastSeenAt: ts,
          samples: cleanSample ? [cleanSample] : [],
        };
      } else {
        existing.count = (Number(existing.count) || 0) + 1;
        existing.lastSeenAt = ts;
        if (cleanSample && !existing.samples.includes(cleanSample)) {
          existing.samples.push(cleanSample);
          if (existing.samples.length > maxSamples) {
            existing.samples.splice(0, existing.samples.length - maxSamples);
          }
        }
      }
      prune();
      dirty = true;
      flush();
    } catch (_) {
      // Telemetry must never throw into callers
    }
  }

  function list(options) {
    const opt = options || {};
    const minCount = Math.max(1, Math.round(opt.minCount || 1));
    const filterKind = opt.kind ? String(opt.kind).toLowerCase() : null;
    return Object.values(buckets)
      .filter((b) => b && b.count >= minCount && (!filterKind || b.kind === filterKind))
      .sort((a, b) => b.count - a.count || b.lastSeenAt - a.lastSeenAt);
  }

  function summary() {
    const all = Object.values(buckets);
    const byKind = {};
    let totalEvents = 0;
    for (const b of all) {
      byKind[b.kind] = (byKind[b.kind] || 0) + b.count;
      totalEvents += b.count;
    }
    return { bucketCount: all.length, maxBuckets, totalEvents, byKind };
  }

  function clear() {
    buckets = {};
    dirty = true;
    flush();
    return { ok: true };
  }

  load();
  return { record, list, summary, clear, flush };
}

module.exports = { createFailureBuckets, MAX_BUCKETS, MAX_SAMPLES, redactText };
