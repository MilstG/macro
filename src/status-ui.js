"use strict";

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b >= 1e9) return (b / 1e9).toFixed(2) + " GB";
  if (b >= 1e6) return (b / 1e6).toFixed(1) + " MB";
  if (b >= 1e3) return (b / 1e3).toFixed(1) + " KB";
  return b + " B";
}

function fmtAgo(ms) {
  if (!ms) return "never";
  const d = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (d < 60) return d + "s ago";
  if (d < 3600) return Math.floor(d / 60) + "m ago";
  if (d < 86400) return Math.floor(d / 3600) + "h ago";
  return Math.floor(d / 86400) + "d ago";
}

function renderStatusHtml(snap) {
  const ingest = snap.ingest || {};
  const files = (snap.db && snap.db.files) || {};
  const whale = snap.whale || {};
  const ins = snap.insiders || {};
  const cong = snap.congress || {};
  const roster = snap.roster || {};
  const hooks = snap.webhooks || {};

  const badge = (on, okLabel, offLabel) =>
    `<span class="badge ${on ? "ok" : "warn"}">${esc(on ? okLabel : offLabel)}</span>`;

  const fileRows = Object.entries(files)
    .map(([name, info]) => {
      let detail = "—";
      if (info.kind === "sqlite" && info.tables) {
        detail = Object.entries(info.tables)
          .map(([t, c]) => `${t}: ${c == null ? "—" : Number(c).toLocaleString()}`)
          .join(" · ");
      } else if (info.counts) {
        detail = `watch: ${info.counts.watch} · books: ${info.counts.filingBooks} · seasons: ${info.counts.seasons}`;
      } else if (info.exists) {
        if (name === "whale13f.db") detail = `quarters: ${(whale.quarters || []).join(", ") || "none"}`;
        else if (name === "insiders.db") detail = `done: ${ins.done} · tx: ${ins.tx}`;
        else if (name === "congress.db") detail = `filings: ${cong.filings} · tx: ${cong.tx}`;
        else if (name === "whale.json") detail = `watched: ${whale.watchedFunds} funds`;
      }
      return `<tr>
        <td class="mono">${esc(name)}</td>
        <td>${info.exists ? badge(info.ok, "OK", "ERR") : '<span class="badge dim">empty</span>'}</td>
        <td class="mono">${fmtBytes(info.bytes)}</td>
        <td class="mono">${esc(detail)}</td>
      </tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>macro-service · status</title>
<style>
  :root { color-scheme: dark; --bg:#0b0f14; --card:#121821; --bd:#222c3a; --fg:#e6edf3; --dim:#8b949e; --ok:#3fb950; --warn:#d29922; --accent:#58a6ff; }
  * { box-sizing:border-box; }
  body { margin:0; padding:24px; background:var(--bg); color:var(--fg); font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .wrap { max-width:980px; margin:0 auto; }
  header { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:20px; }
  h1 { margin:0; font-size:20px; letter-spacing:-0.01em; }
  .sub { color:var(--dim); font-size:12px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:14px; margin-bottom:16px; }
  .card { background:var(--card); border:1px solid var(--bd); border-radius:10px; padding:16px; }
  .card h2 { margin:0 0 10px; font-size:13px; text-transform:uppercase; letter-spacing:0.06em; color:var(--dim); }
  .kv { display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px solid #1b222d; }
  .kv:last-child { border-bottom:0; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:600; }
  .badge.ok { background:rgba(63,185,80,.15); color:var(--ok); border:1px solid rgba(63,185,80,.35); }
  .badge.warn { background:rgba(210,153,34,.15); color:var(--warn); border:1px solid rgba(210,153,34,.35); }
  .badge.dim { background:rgba(139,148,158,.15); color:var(--dim); border:1px solid rgba(139,148,158,.3); }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid #1b222d; }
  th { font-size:11px; text-transform:uppercase; letter-spacing:0.05em; color:var(--dim); }
  a { color:var(--accent); text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>macro-service <span class="sub">v${esc(snap.version)} · Headless Corporate Filings &amp; OCR API</span></h1>
      <div class="sub">Uptime ${Math.floor((snap.uptimeSec || 0) / 60)}m · RSS ${esc(snap.rssMb)} MB · <a href="/health">/health</a></div>
    </div>
    <div>
      ${badge(ingest.enabled, "INGEST ON", "INGEST PAUSED (SAFE MODE)")}
    </div>
  </header>

  <div class="grid">
    <div class="card">
      <h2>13F Funds (Whales)</h2>
      <div class="kv"><span>Poller</span>${badge(ingest.whale, "ACTIVE", "PAUSED")}</div>
      <div class="kv"><span>Watched Funds</span><span class="mono">${esc(whale.watchedFunds)}</span></div>
      <div class="kv"><span>13F Quarters</span><span class="mono">${esc((whale.quarters || []).join(", ") || "none")}</span></div>
      <div class="kv"><span>Season Window</span><span class="mono">${esc(whale.windowState || "—")}</span></div>
    </div>
    <div class="card">
      <h2>Insiders (Form 4)</h2>
      <div class="kv"><span>Poller</span>${badge(ingest.insiders, "ACTIVE", "PAUSED")}</div>
      <div class="kv"><span>Filings (done / queued)</span><span class="mono">${esc(ins.done)} / ${esc(ins.queued)}</span></div>
      <div class="kv"><span>Transactions</span><span class="mono">${esc(ins.tx)} (${esc(ins.names)} names)</span></div>
      <div class="kv"><span>Roster Scope</span><span class="mono">${esc(roster.count)} (${esc(roster.source)})</span></div>
    </div>
    <div class="card">
      <h2>Congress (House + Senate)</h2>
      <div class="kv"><span>Poller</span>${badge(ingest.congress, "ACTIVE", "PAUSED")}</div>
      <div class="kv"><span>Filings / PTRs</span><span class="mono">${esc(cong.filings)} / ${esc(cong.ptr)}</span></div>
      <div class="kv"><span>Parsed TX (OCR)</span><span class="mono">${esc(cong.tx)} (${esc(cong.ocr)} OCR)</span></div>
      <div class="kv"><span>Last Sync (H / S)</span><span class="mono">${fmtAgo(cong.lastSync)} / ${fmtAgo(cong.senateLastSync)}</span></div>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <h2>Storage &amp; Parity Manifest (${esc(snap.dataDir)})</h2>
    <table>
      <thead><tr><th>File</th><th>Status</th><th>Size</th><th>Row Counts</th></tr></thead>
      <tbody>${fileRows}</tbody>
    </table>
  </div>

  <div class="card">
    <h2>Webhooks &amp; Auth</h2>
    <div class="kv"><span>Webhook Target</span>${badge(hooks.configured, hooks.signed ? "SIGNED" : "UNSIGNED", "NOT SET")}</div>
    <div class="kv"><span>Read API Key</span>${badge(snap.auth && snap.auth.readKeySet, "REQUIRED", "OPEN (DEV)")}</div>
    <div class="kv"><span>Admin API Key</span>${badge(snap.auth && snap.auth.adminKeySet, "REQUIRED", "OPEN (DEV)")}</div>
  </div>
</div>
</body>
</html>`;
}

module.exports = { renderStatusHtml };
