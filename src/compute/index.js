"use strict";

const edgar = require("./edgar");
const initFilings = require("./filings");

function fomcIso(y, m, d) {
  const t = Date.UTC(y, m - 1, d);
  const x = new Date(t);
  if (!(y >= 1990 && y <= 2100) || x.getUTCFullYear() !== y || x.getUTCMonth() !== m - 1 || x.getUTCDate() !== d) return null;
  return x.toISOString().slice(0, 10);
}

const fomcText = (s) =>
  String(s == null ? "" : s)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const filings = initFilings({ fomcIso, fomcText });

const SEC_MATERIAL = new Set([
  "8-K", "8-K/A", "10-K", "10-K/A", "10-Q", "10-Q/A", "S-1", "S-1/A",
  "S-3", "S-3/A", "SC 13D", "SC 13D/A", "6-K", "20-F", "DEF 14A", "425",
]);
const SEC_OWNERSHIP = new Set(["3", "3/A", "4", "4/A", "5", "5/A", "144", "SC 13G", "SC 13G/A"]);

function parseEdgarAtom(xml, ticker) {
  const items = [];
  if (typeof xml !== "string" || !xml) return { items, entries: 0 };
  const entries = xml.split("<entry>").slice(1);
  const deent = (s) =>
    s
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/&amp;/g, "&");
  for (const e of entries) {
    const title = e.match(/<title[^>]*>([\s\S]*?)<\/title>/);
    const upd = e.match(/<updated>([^<]+)<\/updated>/);
    const link = e.match(/<link[^>]*href="([^"]+)"/);
    const acc =
      e.match(/accession[^:>]*[:>][^0-9]*([0-9]{10}-[0-9]{2}-[0-9]{6})/i) ||
      e.match(/([0-9]{10}-[0-9]{2}-[0-9]{6})/);
    if (!title || !upd || !acc) continue;
    const pub = Date.parse(upd[1]);
    if (!Number.isFinite(pub)) continue;
    const tRaw = deent(title[1]).trim();
    const dash = tRaw.indexOf(" - ");
    const form = (dash > 0 ? tRaw.slice(0, dash) : tRaw).trim();
    let desc = dash > 0 ? tRaw.slice(dash + 3).trim() : "";
    const sum = e.match(/<summary[^>]*>([\s\S]*?)<\/summary>/);
    if (sum) {
      const its = [...deent(sum[1]).matchAll(/Item\s+[0-9]+\.[0-9]+[^<\n.]*(?:\.[^<\n]*)?/g)].map((m) =>
        m[0].replace(/\s+/g, " ").trim()
      );
      if (its.length) desc = its.slice(0, 4).join(" \u00b7 ");
    }
    items.push({
      id: "sec:" + acc[1],
      tk: String(ticker).toUpperCase(),
      fl: 1,
      form,
      h: (desc || form).slice(0, 220),
      src: "EDGAR",
      url: link ? link[1] : null,
      pub,
      mat: SEC_MATERIAL.has(form) ? 1 : undefined,
      own: SEC_OWNERSHIP.has(form) ? 1 : undefined,
    });
  }
  return { items, entries: entries.length };
}

module.exports = Object.assign({}, edgar, filings, {
  fomcIso,
  fomcText,
  parseEdgarAtom,
  SEC_MATERIAL,
  SEC_OWNERSHIP,
});
