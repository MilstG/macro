"use strict";
// ===== External fundamentals — SEC EDGAR XBRL companyfacts ==================================
// Pure shaping only: the poller fetches, this file decides what "the latest balance sheet"
// means. Every field is honest-null when the filer never tagged the concept — no zero-filling,
// no cross-concept guessing. Instant (point-in-time) concepts take the latest `end` date from
// a 10-K/10-Q; duration concepts (revenue, net income, eps) prefer the latest FULL fiscal year
// and fall back to the latest quarter, labeled so the card can say which one it is showing.
const XBRL_TAGS = {
  assets:      { tags: ["Assets"], unit: "USD" },
  liabilities: { tags: ["Liabilities"], unit: "USD" },
  equity:      { tags: ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"], unit: "USD" },
  cash:        { tags: ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"], unit: "USD" },
  debt:        { tags: ["LongTermDebtNoncurrent", "LongTermDebt", "LongTermDebtAndCapitalLeaseObligations"], unit: "USD" },
  revenue:     { tags: ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet"], unit: "USD", duration: true },
  netIncome:   { tags: ["NetIncomeLoss"], unit: "USD", duration: true },
  eps:         { tags: ["EarningsPerShareDiluted", "EarningsPerShareBasic"], unit: "USD/shares", duration: true },
};
const XBRL_FORMS = new Set(["10-K", "10-Q", "10-K/A", "10-Q/A", "20-F", "20-F/A", "6-K"]);
function xbrlBest(node, unit, duration) {
  // node: companyfacts concept object { units: { USD: [ {end, val, form, fy, fp, start?}, ... ] } }
  const arr = node && node.units && node.units[unit];
  if (!Array.isArray(arr) || !arr.length) return null;
  const usable = arr.filter((e) => e && Number.isFinite(+e.val) && e.end && XBRL_FORMS.has(String(e.form || "")));
  if (!usable.length) return null;
  const latest = (list) => list.reduce((a, b) => (String(a.end) >= String(b.end) ? a : b));
  if (!duration) return latest(usable);
  // Duration: an FY entry spans ~a year; a quarterly entry ~90 days. Companyfacts marks fiscal
  // period in `fp` ("FY" | "Q1".."Q4"). Prefer the latest FY; if the filer's latest data is a
  // newer quarter than the last FY, still show FY (comparable, un-annualized) — the quarter
  // fallback exists only for filers with no FY row at all (fresh listings).
  const fy = usable.filter((e) => e.fp === "FY" && e.start && dayDiffISO(e.start, e.end) > 300);
  if (fy.length) return latest(fy);
  const q = usable.filter((e) => e.start && dayDiffISO(e.start, e.end) < 120);
  return q.length ? latest(q) : latest(usable);
}
function dayDiffISO(a, b) { const ms = Date.parse(b) - Date.parse(a); return Number.isFinite(ms) ? ms / 864e5 : 0; }
function pickXbrlFacts(cf) {
  if (!cf || typeof cf !== "object") return null;
  const gaap = (cf.facts && (cf.facts["us-gaap"] || cf.facts["ifrs-full"])) || {};
  const dei = (cf.facts && cf.facts.dei) || {};
  const out = { name: cf.entityName || null, cik: cf.cik != null ? +cf.cik : null, fields: {}, asOf: null };
  for (const key of Object.keys(XBRL_TAGS)) {
    const spec = XBRL_TAGS[key]; let best = null;
    for (const tag of spec.tags) { best = xbrlBest(gaap[tag], spec.unit, !!spec.duration); if (best) break; }
    out.fields[key] = best ? { v: +best.val, end: best.end, form: best.form || null,
      period: spec.duration ? (best.fp === "FY" ? "FY" + (best.fy || String(best.end).slice(0, 4)) : (best.fp || "period") + " " + String(best.end).slice(0, 4)) : best.end } : null;
    if (best && (!out.asOf || String(best.end) > out.asOf)) out.asOf = best.end;
  }
  { const sh = xbrlBest(dei.EntityCommonStockSharesOutstanding, "shares", false);
    out.fields.shares = sh ? { v: +sh.val, end: sh.end, form: sh.form || null, period: sh.end } : null; }
  // Derived only when both legs exist AND share a currency — never synthesized from one side.
  const f = out.fields;
  out.fields.netCash = f.cash && f.debt ? { v: f.cash.v - f.debt.v, end: f.cash.end, form: null, period: f.cash.end } : null;
  const some = Object.keys(out.fields).some((k) => out.fields[k] != null);
  return some ? out : null;
}

// ===== ETF composition — SEC EDGAR N-PORT primary_doc.xml ==================================
// N-PORT is the only free, primary-source holdings disclosure: monthly portfolio filed with a
// 30–60 day lag. The parser is regex-over-XML on a document whose schema the SEC controls —
// each holding lives in an <invstOrSec> block with flat scalar children, so a full XML parser
// buys nothing here. Percent of value (`pctVal`) is the filing's own number, never recomputed.
// (build 2026.09.30-128) &amp; last: decoding it first turned an escaped "&amp;lt;" into "<"
// (build 2026.10.15-130) Hex character references (&#x26; — what EDGAR's generators emit for "&" in
// a fund name) were left raw, and a decimal one decoded through String.fromCharCode (no code points
// past U+FFFF). Now ONE pass over every reference: each is decoded exactly once, so &amp; is still
// in effect "last" — "&amp;lt;" and "&#x26;lt;" both stay "&lt;", never "<". An out-of-range or
// malformed reference is left as written rather than guessed.
const XML_NAMED = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
function xmlEnt(s) {
  return String(s || "").replace(/&(lt|gt|quot|apos|amp|#\d{1,7}|#x[0-9a-f]{1,6});/gi, (all, e) => {
    if (e[0] !== "#") { const v = XML_NAMED[e.toLowerCase()]; return v == null || e !== e.toLowerCase() ? all : v; }
    const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp > 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF) ? String.fromCodePoint(cp) : all;
  });
}
function xmlTag(block, tag) { const m = block.match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">")); return m ? xmlEnt(m[1].trim()) : null; }
function parseNportHoldings(xml, maxN) {
  const s = String(xml || ""); const cap = Math.max(1, maxN || 15);
  const gen = s.match(/<genInfo>[\s\S]*?<\/genInfo>/); const g = gen ? gen[0] : "";
  const out = { seriesName: xmlTag(g, "seriesName"), seriesId: xmlTag(g, "seriesId"),
    asOf: xmlTag(g, "repPdDate"), totAssets: null, holdings: [], n: 0 };
  { const fi = s.match(/<fundInfo>[\s\S]*?<\/fundInfo>/); const ta = fi ? xmlTag(fi[0], "totAssets") : null;
    if (ta != null && Number.isFinite(+ta)) out.totAssets = +ta; }
  const blocks = s.match(/<invstOrSec>[\s\S]*?<\/invstOrSec>/g) || [];
  const all = [];
  for (const b of blocks) {
    const name = xmlTag(b, "name") || xmlTag(b, "title"); if (!name) continue;
    const pct = +(xmlTag(b, "pctVal") || NaN), val = +(xmlTag(b, "valUSD") || NaN);
    all.push({ name: name.slice(0, 80), pct: Number.isFinite(pct) ? pct : null, val: Number.isFinite(val) ? val : null });
  }
  out.n = all.length;
  all.sort((a, b) => (b.pct != null ? b.pct : -1) - (a.pct != null ? a.pct : -1));
  out.holdings = all.slice(0, cap);
  return out.n ? out : null;
}
module.exports.pickXbrlFacts = pickXbrlFacts;
module.exports.parseNportHoldings = parseNportHoldings;
module.exports.xmlEnt = xmlEnt;

// ===== 13F whale lane — SEC EDGAR 13F-HR infotable (build 2026.08.16-01) ========================
// Institutional quarter-end books for the FUNDS tab + `whale` terminal family. Everything here is
// pure: XML in, shaped objects out — poller.js owns fetching/caching, app.js owns rendering.
// Honesty contract, stated once and enforced below:
//   • Every number is the FILING's own number, read verbatim AT PARSE. The one correction ever
//     applied is the thousands-convention scale fix (whale13FScale below): rule-based, sample-
//     floored, flagged on the stored filing and disclosed on every card — never a silent guess,
//     never a re-price.
//   • A share delta is only claimed when BOTH legs report sshPrnamtType SH; principal-amount rows
//     and mixed aggregates get a value delta only, with the share column an honest null.
//   • put/call rows are a DIFFERENT position from the common line and are never merged into it.
//   • 13F is quarter-end, filed up to 45 days late, long US-listed equity + listed options only.
//     The caller's card must say so; these functions just refuse to blur it.
// Namespace-tolerant tag reads: filers ship infotables both bare (<nameOfIssuer>) and prefixed
// (<ns1:nameOfIssuer>); one regex serves both. Same regex-over-XML rationale as N-PORT above —
// the SEC controls the schema, blocks are flat, a full XML parser buys nothing.
function xmlTag13(block, tag) {
  const m = block.match(new RegExp("<(?:[A-Za-z0-9]+:)?" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?" + tag + ">"));
  return m ? xmlEnt(m[1].trim()) : null;
}
function parse13FInfotable(xml) {
  const s = String(xml || "");
  const blocks = s.match(/<(?:[A-Za-z0-9]+:)?infoTable(?:\s[^>]*)?>[\s\S]*?<\/(?:[A-Za-z0-9]+:)?infoTable>/g) || [];
  const rows = [];
  for (const b of blocks) {
    const name = xmlTag13(b, "nameOfIssuer");
    const cusip = xmlTag13(b, "cusip");
    if (!name || !cusip) continue;   // an infoTable without issuer+cusip is malformed — skip, never guess
    const vRaw = xmlTag13(b, "value");
    const shRaw = xmlTag13(b, "sshPrnamt");
    const put = String(xmlTag13(b, "putCall") || "").trim().toLowerCase();   // "" | "put" | "call"
    rows.push({
      name: String(name).replace(/\s+/g, " ").slice(0, 80),
      cls: String(xmlTag13(b, "titleOfClass") || "").replace(/\s+/g, " ").slice(0, 24) || null,
      cusip: String(cusip).replace(/\s+/g, "").toUpperCase().slice(0, 9),
      value: vRaw != null && Number.isFinite(+vRaw) ? +vRaw : null,
      shares: shRaw != null && Number.isFinite(+shRaw) ? +shRaw : null,
      shType: String(xmlTag13(b, "sshPrnamtType") || "").trim().toUpperCase() || null,   // SH | PRN
      put: put === "put" ? "put" : put === "call" ? "call" : null,
    });
  }
  return rows.length ? { rows, n: rows.length } : null;
}
// Reporting-scale detector (build 2026.08.16-04). The 2023 13F amendments moved values to WHOLE
// dollars, but a nontrivial share of filers still submit in the pre-2023 THOUSANDS convention —
// EDGAR accepts both, silently. Read verbatim, a thousands filing shows a $290B book as $290M and
// every position 1000x small. This is not fixed by guessing: for SH rows (no options, no
// principal-amount), value / shares is an implied per-share price, and the two hypotheses sit
// three orders of magnitude apart — dollars-reporting implies normal share prices, thousands-
// reporting implies a book of sub-dollar stocks, which does not exist at 13F filer scale. Rule,
// stated once and testable: across >= 3 usable rows, median implied price < $1 -> the filing is in
// thousands, multiply by 1000 and FLAG it (the flag rides the stored filing and every card
// discloses the correction). Below the sample floor, or median >= $1: verbatim, no claim. Options
// rows are excluded (their value is option premium, not underlying price); PRN/mixed rows have no
// honest share count and exclude themselves.
function whale13FScale(rows) {
  const ratios = [];
  for (const r of (rows || [])) {
    if (!r || r.put || !(r.shares > 0) || !(r.value > 0)) continue;
    if (r.shType != null && r.shType !== "SH") continue;
    ratios.push(r.value / r.shares);
  }
  if (ratios.length < 3) return { mult: 1, n: ratios.length, med: null };   // sample floor — verbatim, nothing claimed
  ratios.sort((a, b) => a - b);
  const med = ratios[Math.floor(ratios.length / 2)];
  return med < 1 ? { mult: 1000, n: ratios.length, med } : { mult: 1, n: ratios.length, med };
}
// Aggregate raw infotable rows into the book. 13F filers commonly split one position across many
// rows (per-manager discretion, sole/shared voting splits) — the book view joins them on
// cusip|putCall. Shares sum only while every constituent row is SH; one PRN row poisons the
// aggregate's share count to null (value still sums — value is always USD).
function whaleBook(parsed) {
  if (!parsed || !Array.isArray(parsed.rows) || !parsed.rows.length) return null;
  const agg = new Map();   // cusip|put -> position
  let total = 0;
  for (const r of parsed.rows) {
    if (r.value == null) continue;   // a row the filer priced as nothing cannot enter a value-ranked book
    total += r.value;
    const k = r.cusip + "|" + (r.put || "");
    let p = agg.get(k);
    if (!p) { p = { cusip: r.cusip, put: r.put, name: r.name, cls: r.cls, value: 0, shares: 0, shOk: true }; agg.set(k, p); }
    p.value += r.value;
    if (r.shType === "SH" && r.shares != null && p.shOk) p.shares += r.shares;
    else p.shOk = false;
    if (r.name && r.name.length < p.name.length) p.name = r.name;   // shortest variant reads cleanest; identity is the cusip
  }
  const positions = [...agg.values()].map((p) => ({
    cusip: p.cusip, put: p.put, name: p.name, cls: p.cls, value: p.value,
    shares: p.shOk ? p.shares : null,                       // honest null: PRN or mixed rows — no share count is claimed
    pct: total > 0 ? (p.value / total) * 100 : null,        // % of 13F total value — computed here, disclosed as such
  })).sort((a, b) => b.value - a.value);
  return { total, n: positions.length, nRaw: parsed.n, positions };
}
// QoQ join on cusip|put. Classes: opened (no prior leg), exited (no current leg), added/trimmed
// (value moved ≥0.5% of the position or any share change — a pure mark-to-market drift with
// unchanged shares is NOT a trade and reads as flat), flat.
function whaleDelta(cur, prev) {
  const key = (p) => p.cusip + "|" + (p.put || "");
  const pm = new Map(); if (prev) for (const p of prev.positions) pm.set(key(p), p);
  const lanes = { opened: [], added: [], trimmed: [], exited: [] };
  const flows = { opened: 0, added: 0, trimmed: 0, exited: 0 };
  const rows = [];
  const seen = new Set();
  for (const p of (cur ? cur.positions : [])) {
    const k = key(p); seen.add(k);
    const q = pm.get(k);
    let d = null;
    if (!prev) d = { cls: "na" };                              // no prior filing held — no delta is claimed, not "all new"
    else if (!q) { d = { cls: "new", dVal: p.value }; lanes.opened.push({ ...p, dVal: p.value }); flows.opened += p.value; }
    else {
      const dSh = p.shares != null && q.shares != null ? p.shares - q.shares : null;
      const dVal = p.value - q.value;
      // dTr — the TRADED-dollar estimate (build 2026.08.19-02): shares traded x the filing's own
      // implied quarter-end price (value / shares of the current leg). dVal is the polluted layer
      // — marks, flows and trades all mixed — and summing it into a lane labeled "bought" let a
      // mark-only rally masquerade as buying: MU sat atop MOST BOUGHT at +$6.5B while four of the
      // five legs SOLD shares and the crowding grid said "4 cutting" two panels down. One panel,
      // two answers. dTr prices only the share CHANGE, from filed numbers alone — an estimate at
      // the quarter-end mark, disclosed as such, and null exactly where shares aren't comparable
      // (options / PRN legs), where the caller falls back to dVal and says so.
      const dTr = dSh != null && p.shares > 0 && p.value > 0 ? dSh * (p.value / p.shares) : null;
      const moved = dSh != null ? dSh !== 0 : Math.abs(dVal) >= Math.max(1, q.value) * 0.005;
      if (!moved) d = { cls: "flat", dSh: dSh != null ? 0 : null, dVal };
      else {
        const up = dSh != null ? dSh > 0 : dVal > 0;
        d = { cls: up ? "add" : "trim", dSh, dVal, dTr };
        (up ? lanes.added : lanes.trimmed).push({ ...p, dSh, dVal, dTr });
        // Flows sum TRADED dollars where shares are comparable, value change only where they are
        // not — so the modal's delta strip and the season lanes stop counting mark drift as flow.
        if (up) flows.added += (dTr != null ? dTr : dVal); else flows.trimmed += (dTr != null ? dTr : dVal);
      }
    }
    rows.push({ ...p, d });
  }
  if (prev && cur) for (const [k, q] of pm) if (!seen.has(k)) {
    lanes.exited.push({ cusip: q.cusip, put: q.put, name: q.name, prevVal: q.value });
    flows.exited -= q.value;
  }
  for (const l of Object.keys(lanes)) lanes[l].sort((a, b) => Math.abs((b.dVal != null ? b.dVal : b.prevVal) || 0) - Math.abs((a.dVal != null ? a.dVal : a.prevVal) || 0));
  return { rows, lanes, flows, hasPrev: !!prev };
}
// Issuer-name normalization for the conservative name→ticker match against the SEC company map.
// Both sides pass through the SAME function, so equality is symmetric. Trailing tokens in the
// suffix set (and trailing single letters — share classes in filing names) strip repeatedly;
// "THE " strips once at the head. Deliberately conservative: a miss renders the filed name,
// a false match would chart the wrong company. No fuzzy matching, ever.
const WHALE_NAME_SUFFIX = new Set(["INC", "INCORPORATED", "CORP", "CORPORATION", "CO", "COM", "COS", "LTD", "LIMITED",
  "PLC", "LLC", "LP", "SA", "NV", "AG", "SE", "ADR", "ADS", "SHS", "CL", "CLASS", "NEW", "HLDG", "HLDGS", "HOLDING",
  "HOLDINGS", "GROUP", "GRP", "TR", "TRUST", "FD", "FUND", "ETF", "DEL", "COMPANY", "COMPANIES", "PETE", "PETROLEUM"]);
function whaleNameKey(name) {
  let t = String(name || "").toUpperCase().replace(/&/g, " AND ").replace(/[^A-Z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  if (t.startsWith("THE ")) t = t.slice(4);
  const w = t.split(" ");
  while (w.length > 1 && (WHALE_NAME_SUFFIX.has(w[w.length - 1]) || w[w.length - 1].length === 1)) w.pop();
  return w.join(" ");
}
// Issuer IDENTITY, which is a different question from issuer NAME. A reverse lookup that groups
// on the matched name unions two companies the moment one spells like the other: "AMD" resolves
// to Advanced Micro Devices by ticker AND appears inside "AMDOCS LTD" by substring, and the -06
// panel rendered both under one header, one basis and one combined total. A CUSIP's first six
// characters ARE the issuer (the next two are the issue, the last is a check digit), so every
// share class, every options line and every filer's spelling of the same company collapse to one
// key and two different companies can never collapse into each other. No CUSIP on the row (it
// happens: malformed filings) falls back to the normalized name, which is weaker but still an
// identity rather than a coincidence of letters — and the fallback is marked so a caller can
// tell the two apart.
function whaleIssuerKey(cusip, name) {
  const c = String(cusip || "").trim().toUpperCase();
  if (/^[A-Z0-9]{9}$/.test(c)) return "C:" + c.slice(0, 6);
  const k = whaleNameKey(name);
  return k ? "N:" + k : null;
}
// Filing-window arithmetic. 13F-HR is due 45 days after quarter end; a weekend due date rolls to
// the next business day (holiday rolls are NOT modeled — a ±1-day deadline error costs one extra
// poll day, and a curated holiday table for one date a quarter is not worth its drift risk; the
// roll rule is disclosed here so the simplification is testable, not silent).
function whaleQLabel(y, qi) { return "Q" + (qi + 1) + " " + y; }
function whaleWindow(nowMs) {
  const d = new Date(nowMs);
  const qi = Math.floor(d.getUTCMonth() / 3);                       // current calendar quarter index
  const qEnd = (y, i) => Date.UTC(y, i * 3 + 3, 0, 23, 59, 59);     // last day of quarter i
  const roll = (ts) => { const g = new Date(ts).getUTCDay(); return g === 6 ? ts + 2 * 864e5 : g === 0 ? ts + 864e5 : ts; };
  const win = (y, i) => { const e = qEnd(y, i); return { q: whaleQLabel(y, i), end: e, opens: e + 1, deadline: roll(e + 45 * 864e5) }; };
  // The season being filed NOW is the last COMPLETED quarter; if its deadline (+3d grace for
  // laggards/amendments) has passed, the active season rolls forward to the quarter in progress.
  let y = d.getUTCFullYear(), i = qi - 1; if (i < 0) { i = 3; y--; }
  let cur = win(y, i);
  if (nowMs > cur.deadline + 3 * 864e5) { i = qi; y = d.getUTCFullYear(); cur = win(y, i); }
  const next = win(i === 3 ? y + 1 : y, (i + 1) % 4);
  return { cur, next,
    state: nowMs < cur.opens ? "upcoming" : nowMs <= cur.deadline ? "open" : "closed" };
}
function whaleQOfPeriod(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})/); if (!m) return null;
  return whaleQLabel(+m[1], Math.floor((+m[2] - 1) / 3));
}
// Cross-fund season aggregation. Input: [{ key, cur: whaleBook, prev: whaleBook|null }].
// Issuer identity stays cusip|put — the same key every delta uses; blending an issuer's common
// line with its option lines would fabricate a flow nobody filed. Each lane row carries its
// per-fund legs verbatim and domPct — the largest single leg's share of the gross flow — because
// with a single-digit watchlist one whale can BE the consensus and the row must say so.
function whaleSeason(funds) {
  const byKey = new Map();   // cusip|put -> { name, put, legs:[], holdSet, addSet, trimSet, newSet, exitSet }
  const ent = (p) => {
    const k = p.cusip + "|" + (p.put || "");
    let e = byKey.get(k);
    if (!e) { e = { cusip: p.cusip, put: p.put, name: p.name, cls: p.cls || null, legs: [], hold: [], add: [], trim: [], opened: [], exit: [], state: {} }; byKey.set(k, e); }
    if (p.name && p.name.length < e.name.length) e.name = p.name;
    if (!e.cls && p.cls) e.cls = p.cls;   // share-class label (titleOfClass) — two cusips of one issuer normalize to the SAME display name (GOOG/GOOGL); cls is how the rows tell apart on screen
    return e;
  };
  for (const f of funds) {
    if (!f || !f.cur) continue;
    const dd = whaleDelta(f.cur, f.prev);
    for (const r of dd.rows) {
      const e = ent(r);
      const c = r.d && r.d.cls;
      if (c === "new") { e.opened.push({ key: f.key, val: r.value }); e.legs.push({ key: f.key, dVal: r.value, dTr: r.value, opened: 1 }); e.hold.push(f.key); e.state[f.key] = "new"; }
      else if (c === "add") { e.add.push(f.key); e.legs.push({ key: f.key, dVal: r.d.dVal, dTr: r.d.dTr != null ? r.d.dTr : null, dSh: r.d.dSh }); e.hold.push(f.key); e.state[f.key] = "add"; }
      else if (c === "trim") { e.trim.push(f.key); e.legs.push({ key: f.key, dVal: r.d.dVal, dTr: r.d.dTr != null ? r.d.dTr : null, dSh: r.d.dSh }); e.hold.push(f.key); e.state[f.key] = "trim"; }
      else { e.hold.push(f.key); e.state[f.key] = "hold"; }   // flat or no-prior: a holder, not a flow
    }
    for (const x of dd.lanes.exited) { const e = ent(x); e.exit.push({ key: f.key, prevVal: x.prevVal }); e.legs.push({ key: f.key, dVal: -x.prevVal, dTr: -x.prevVal, exited: 1 }); e.state[f.key] = "exit"; }
  }
  // Every dollar readout below runs on the TRADED basis: a leg's flow is dTr (share change x the
  // filing's implied quarter-end price) where shares were comparable, dVal only where they were
  // not. The lanes now agree with the crowding grid by construction — both read share changes.
  const flowOf = (l) => (l.dTr != null ? l.dTr : (l.dVal || 0));
  const dom = (legs) => { const g = legs.reduce((s, l) => s + Math.abs(flowOf(l)), 0);
    return g > 0 ? Math.max(...legs.map((l) => Math.abs(flowOf(l)))) / g * 100 : null; };
  const rows = [...byKey.values()].map((e) => ({ cusip: e.cusip, put: e.put, name: e.name, cls: e.cls,
    net: e.legs.reduce((s, l) => s + flowOf(l), 0), legs: e.legs, domPct: dom(e.legs),
    estN: e.legs.filter((l) => l.dTr == null && l.dVal).length,   // legs where only the polluted value delta existed — disclosed on the row
    held: new Set(e.hold).size, adding: e.add.length + e.opened.length, cutting: e.trim.length + e.exit.length,
    opened: e.opened, exited: e.exit, state: e.state }));
  const bought = rows.filter((r) => r.net > 0 && r.legs.some((l) => l.dVal)).sort((a, b) => b.net - a.net).slice(0, 12);
  const sold = rows.filter((r) => r.net < 0 && r.legs.some((l) => l.dVal)).sort((a, b) => a.net - b.net).slice(0, 12);
  const opens = rows.filter((r) => r.opened.length).map((r) => ({ cusip: r.cusip, put: r.put, name: r.name,
    n: r.opened.length, tot: r.opened.reduce((s, o) => s + o.val, 0), funds: r.opened }))
    .sort((a, b) => b.n - a.n || b.tot - a.tot).slice(0, 12);
  const exits = rows.filter((r) => r.exited.length).map((r) => ({ cusip: r.cusip, put: r.put, name: r.name,
    n: r.exited.length, tot: r.exited.reduce((s, o) => s + o.prevVal, 0), funds: r.exited }))
    .sort((a, b) => b.n - a.n || b.tot - a.tot).slice(0, 12);
  const crowd = rows.filter((r) => r.held >= 2).sort((a, b) => b.held - a.held ||
    (b.adding + b.cutting) - (a.adding + a.cutting)).slice(0, 10)
    .map((r) => ({ cusip: r.cusip, put: r.put, name: r.name, cls: r.cls, held: r.held, adding: r.adding, cutting: r.cutting, state: r.state }));
  // The ROSTER is the aggregate's own account of which funds it consumed — identity by CIK, the
  // label alongside for display. Everything downstream (the crowding grid's cells, the N/M
  // denominator) reads THIS, never the live watchlist: a build describes the funds it was built
  // from, and a roster change after the fact is a rebuild, not a re-render. nFunds derives from
  // the roster rather than recounting, so the count and the cells cannot disagree by construction.
  const roster = funds.filter((f) => f && f.cur).map((f) => ({ key: f.key, cik: f.cik != null ? +f.cik : null }));
  return { bought, sold, opens, exits, crowd, roster, nFunds: roster.length };
}
module.exports.parse13FInfotable = parse13FInfotable;
module.exports.whale13FScale = whale13FScale;
module.exports.whaleBook = whaleBook;
module.exports.whaleDelta = whaleDelta;
module.exports.whaleNameKey = whaleNameKey;
module.exports.whaleIssuerKey = whaleIssuerKey;
module.exports.whaleWindow = whaleWindow;
module.exports.whaleQOfPeriod = whaleQOfPeriod;
module.exports.whaleSeason = whaleSeason;

