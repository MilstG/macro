"use strict";

// Signed outbound webhook emitter for macro.ts9.tools -> xyz-monitor (/api/webhooks/macro-service).
// Signs every delivery with HMAC-SHA256 (X-Macro-Signature: sha256=<hex>) and attaches a stable
// event_id so the receiver can safely deduplicate retries.

const crypto = require("node:crypto");

const MAX_RECENT = 50;
const RETRY_DELAYS_MS = [1000, 3000];

function signPayload(secret, rawBody) {
  return "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

function verifySignature(secret, rawBody, headerVal) {
  if (!secret || typeof secret !== "string") return false;
  const sig = String(headerVal || "").trim();
  if (!sig.startsWith("sha256=")) return false;
  const expected = signPayload(secret, rawBody);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function createWebhookEmitter(opts) {
  const o = opts || {};
  const fetchFn = o.fetch || ((...a) => fetch(...a));
  const log = typeof o.log === "function" ? o.log : () => {};
  const recent = [];

  function targetUrl() {
    return String(o.url != null ? o.url : process.env.WEBHOOK_URL || "").trim();
  }
  function secret() {
    return String(o.secret != null ? o.secret : process.env.MACRO_SERVICE_WEBHOOK_SECRET || "").trim();
  }

  function record(entry) {
    recent.unshift(entry);
    if (recent.length > MAX_RECENT) recent.length = MAX_RECENT;
  }

  async function emit(event, payload, eventId) {
    const url = targetUrl();
    const sec = secret();
    const id = String(eventId || crypto.randomUUID());
    const at = Date.now();
    const envelope = {
      event: String(event),
      event_id: id,
      at,
      payload: payload || {},
    };
    if (!url) {
      record({ event, event_id: id, at, ok: false, skipped: true, reason: "WEBHOOK_URL not configured" });
      return { ok: false, skipped: true, event_id: id };
    }
    const raw = JSON.stringify(envelope);
    const headers = {
      "content-type": "application/json",
      "x-macro-event": String(event),
      "x-macro-delivery": id,
    };
    if (sec) headers["x-macro-signature"] = signPayload(sec, raw);

    let lastStatus = null;
    let lastError = null;
    const attempts = RETRY_DELAYS_MS.length + 1;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[i - 1]));
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 8000);
      try {
        const res = await fetchFn(url, { method: "POST", headers, body: raw, signal: ac.signal });
        lastStatus = res ? res.status : 0;
        if (res && res.ok) {
          record({ event, event_id: id, at, ok: true, status: lastStatus, attempts: i + 1 });
          return { ok: true, status: lastStatus, event_id: id, attempts: i + 1 };
        }
        lastError = "HTTP " + lastStatus;
        // Do not retry 4xx client errors (except 429)
        if (lastStatus >= 400 && lastStatus < 500 && lastStatus !== 429) break;
      } catch (e) {
        lastError = String((e && e.message) || e).slice(0, 120);
      } finally {
        clearTimeout(timer);
      }
    }
    log(`webhooks: delivery failed for ${event} (${id}) -> ${lastError}`);
    record({ event, event_id: id, at, ok: false, status: lastStatus, error: lastError, attempts });
    return { ok: false, status: lastStatus, error: lastError, event_id: id };
  }

  function status() {
    return {
      configured: !!targetUrl(),
      signed: !!secret(),
      recent: recent.slice(0, 20),
    };
  }

  return {
    emit,
    status,
    signPayload,
    verifySignature,
  };
}

module.exports = {
  createWebhookEmitter,
  signPayload,
  verifySignature,
};
