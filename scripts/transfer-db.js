#!/usr/bin/env node
"use strict";

// One-command safe DB transfer & parity verification tool.
// Triggers macro-service's POST /admin/import/pull to stream VACUUM INTO snapshots from
// xyz-monitor, verifies SHA-256 + PRAGMA integrity_check + exact row counts, and prints PASS/FAIL.
//
// Usage:
//   MACRO_URL=https://macro.ts9.tools \
//   MACRO_ADMIN_KEY=... \
//   SOURCE_URL=https://terminal.ts9.tools \
//   SOURCE_TOKEN=... \
//   node scripts/transfer-db.js

async function main() {
  const macroUrl = String(process.env.MACRO_URL || "").trim().replace(/\/+$/, "");
  const macroAdminKey = String(process.env.MACRO_ADMIN_KEY || process.env.MACRO_SERVICE_ADMIN_KEY || "").trim();
  const sourceUrl = String(process.env.SOURCE_URL || "").trim().replace(/\/+$/, "");
  const sourceToken = String(process.env.SOURCE_TOKEN || process.env.INTERNAL_AUTH_KEY || "").trim();

  if (!macroUrl || !macroAdminKey || !sourceUrl || !sourceToken) {
    console.error("Usage: MACRO_URL=... MACRO_ADMIN_KEY=... SOURCE_URL=... SOURCE_TOKEN=... node scripts/transfer-db.js");
    process.exit(2);
  }

  console.log(`Triggering safe VACUUM INTO pull: ${sourceUrl} -> ${macroUrl}`);
  const res = await fetch(`${macroUrl}/admin/import/pull`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": macroAdminKey,
    },
    body: JSON.stringify({ sourceUrl, token: sourceToken }),
    signal: AbortSignal.timeout(15 * 60 * 1000),
  });

  const body = await res.json().catch(() => null);
  if (!res.ok || !body) {
    console.error(`FAIL (HTTP ${res.status}):`, body || "empty response");
    process.exit(1);
  }

  console.log(JSON.stringify(body, null, 2));
  if (!body.ok || body.parity !== "PASS") {
    console.error("Parity check FAILED — keep INGEST_ENABLED=0 and inspect errors above.");
    process.exit(1);
  }
  console.log("PASS — all snapshots transferred and verified with exact row-count & integrity parity.");
}

main().catch((err) => {
  console.error("Transfer error:", err && err.message ? err.message : err);
  process.exit(1);
});
