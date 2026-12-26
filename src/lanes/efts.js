"use strict";
// Read-only SEC EDGAR Full-Text Search lane (efts.sec.gov) with 15-minute in-memory caching.
// Reuses the service's shared SEC client (User-Agent, timeout, body cap) — zero API keys required.

const EFTS_BASE = "https://efts.sec.gov/LATEST/search-index";
const CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE = 120;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_FORMS_RE = /^(8-K|8-K\/A|10-K|10-K\/A|10-Q|10-Q\/A|SC 13D|SC 13D\/A|SC 13G|SC 13G\/A|SCHEDULE 13D|SCHEDULE 13G|S-1|S-3|S-3ASR|424B2|424B5|DEF 14A|DEFA14A|6-K|20-F|4|13F-HR)$/;
const DEFAULT_FORMS = ["8-K", "10-Q", "10-K", "SC 13D", "SC 13G", "S-3", "424B5", "DEF 14A"];

function buildEftsUrl({ q, forms, from, to, limit = 15, cik = null }) {
  const params = new URLSearchParams();
  if (q) params.set("q", String(q).trim().slice(0, 200));
  if (Array.isArray(forms) && forms.length) params.set("forms", forms.join(","));
  if (from && ISO_DATE_RE.test(from)) params.set("startdt", from);
  if (to && ISO_DATE_RE.test(to)) params.set("enddt", to);
  if (from || to) params.set("dateRange", "custom");
  if (cik) params.set("ciks", String(cik).padStart(10, "0"));
  params.set("from", "0");
  params.set("size", String(Math.max(1, Math.min(25, Math.round(Number(limit) || 15)))));
  return `${EFTS_BASE}?${params.toString()}`;
}

function normForms(raw) {
  if (!raw) return DEFAULT_FORMS;
  const arr = Array.isArray(raw) ? raw : String(raw).split(",");
  const out = [];
  for (const f of arr) {
    const u = String(f || "").trim().toUpperCase();
    if (u && ALLOWED_FORMS_RE.test(u) && !out.includes(u)) out.push(u);
  }
  return out.length ? out.slice(0, 12) : DEFAULT_FORMS;
}

function normalizeHit(hit) {
  const src = (hit && hit._source) || {};
  const rawId = String((hit && hit._id) || "");
  const [adshPart, docPart] = rawId.split(":");
  const adsh = src.adsh || adshPart || null;
  const cikRaw = Array.isArray(src.ciks) && src.ciks[0] ? String(src.ciks[0]).replace(/^0+/, "") : null;
  const adshNoDash = adsh ? String(adsh).replace(/-/g, "") : null;
  const safeCik = cikRaw && /^\d+$/.test(cikRaw) ? cikRaw : null;
  const safeAdsh = adshNoDash && /^\d+$/.test(adshNoDash) ? adshNoDash : null;
  const safeDoc = docPart && /^[A-Za-z0-9._-]+$/.test(docPart) && !docPart.includes("..") ? docPart : null;
  const url = safeCik && safeAdsh && safeDoc
    ? `https://www.sec.gov/Archives/edgar/data/${safeCik}/${safeAdsh}/${safeDoc}`
    : (safeCik && safeAdsh ? `https://www.sec.gov/Archives/edgar/data/${safeCik}/${safeAdsh}/` : null);
  const displayNames = Array.isArray(src.display_names) ? src.display_names.slice(0, 3) : [];
  const items = Array.isArray(src.items) ? src.items.slice(0, 8) : [];
  return {
    form: src.form || src.root_form || null,
    filedAt: src.file_date || null,
    periodEnding: src.period_ending || null,
    entity: displayNames[0] || null,
    entities: displayNames,
    adsh,
    items,
    snippet: src.file_description ? String(src.file_description).slice(0, 220) : null,
    url,
  };
}

function createEftsLane({ sec }) {
  const cache = new Map();

  function pruneCache(now) {
    if (cache.size <= MAX_CACHE) return;
    for (const [k, v] of cache.entries()) {
      if (!v || now - v.at > CACHE_TTL_MS) cache.delete(k);
    }
    while (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  async function searchFilings({ q = "", ticker = "", forms = null, from = "", to = "", limit = 15 } = {}) {
    const cleanQ = String(q || "").trim().slice(0, 200);
    const cleanTk = String(ticker || "").trim().toUpperCase().replace(/[^A-Z0-9.-]/g, "").slice(0, 12);
    if (!cleanQ && !cleanTk) {
      return { ok: false, statusCode: 400, error: "provide q or ticker" };
    }
    const cleanForms = normForms(forms);
    const cleanFrom = from && ISO_DATE_RE.test(from) ? from : "";
    const cleanTo = to && ISO_DATE_RE.test(to) ? to : "";
    const cleanLimit = Math.max(1, Math.min(25, Math.round(Number(limit) || 15)));

    const key = JSON.stringify([cleanQ, cleanTk, cleanForms.slice().sort(), cleanFrom, cleanTo, cleanLimit]);
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && now - hit.at < CACHE_TTL_MS) {
      return Object.assign({}, hit.val, { cached: true });
    }

    let cik = null;
    if (cleanTk && sec && typeof sec.ensureCikMaps === "function") {
      try {
        const maps = await sec.ensureCikMaps();
        const hyph = cleanTk.replace(/\./g, "-");
        const found = maps && maps.co
          ? (maps.co.get(cleanTk) || maps.co.get(hyph))
          : (maps && maps.byTicker ? (maps.byTicker.get(cleanTk) || maps.byTicker.get(hyph)) : null);
        if (found && found.cik != null) cik = found.cik;
      } catch (_) {}
    }

    const queryText = cleanQ || (cik ? "" : cleanTk);
    const url = buildEftsUrl({ q: queryText, forms: cleanForms, from: cleanFrom, to: cleanTo, limit: cleanLimit, cik });
    const res = await sec.extGet(url, "json");
    if (!res || !res.ok) {
      return { ok: false, statusCode: 502, error: (res && res.error) || "EFTS request failed" };
    }
    let data = res.body !== undefined ? res.body : res.data;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch (_) { data = null; }
    }
    const rawHits = data && data.hits && Array.isArray(data.hits.hits) ? data.hits.hits : [];
    const total = data && data.hits && data.hits.total ? (typeof data.hits.total === "object" ? data.hits.total.value : data.hits.total) : rawHits.length;

    const val = {
      ok: true,
      source: "efts.sec.gov",
      query: cleanQ || null,
      ticker: cleanTk || null,
      cik: cik || null,
      forms: cleanForms,
      total: Number.isFinite(Number(total)) ? Number(total) : rawHits.length,
      hits: rawHits.slice(0, cleanLimit).map(normalizeHit),
      at: new Date(now).toISOString(),
    };
    cache.set(key, { at: now, val });
    pruneCache(now);
    return Object.assign({}, val, { cached: false });
  }

  return { searchFilings };
}

module.exports = {
  EFTS_BASE,
  DEFAULT_FORMS,
  buildEftsUrl,
  normForms,
  normalizeHit,
  createEftsLane,
};
