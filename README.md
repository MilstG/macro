# macro-service (`macro.ts9.tools`)

Headless Corporate Filings & OCR microservice extracted from `MilstG/xyz-monitor`:
- **13F Funds (Whales)**: institutional watchlist, EDGAR submissions/holdings, quarterly 300 MB bulk 13F data-set ingest (worker-thread SQL finalize), season aggregation, and reverse "who holds" lookup (`whale13f.db` + `whale.json`).
- **Insiders (Form 4)**: SEC EDGAR Atom discovery, Form 4 XML parser, 365-day submissions backfill, and cluster-buy detection (`insiders.db`).
- **Congress (House + Senate PTRs)**: House Clerk annual ZIP index, PDF text extraction, isolated `worker_threads` `tesseract.js` OCR (`concurrency = 1`), and Senate eFD / FMP fallback (`congress.db`).

## Safety Default: `INGEST_ENABLED=0`

By default, all background SEC/Congress/Senate pollers are **PAUSED** (`INGEST_ENABLED=0`). This guarantees zero duplicate EDGAR scraping while migrating existing SQLite databases (`whale13f.db`, `insiders.db`, `congress.db`, `whale.json`) from `xyz-monitor`.

Only flip `INGEST_ENABLED=1` (or per-lane `INGEST_WHALE`, `INGEST_INSIDERS`, `INGEST_CONGRESS`) after database import & row-count parity verification pass.

## Railway Deployment

1. Create a new Railway service from `MilstG/macro` (uses `Dockerfile` + `railway.toml`).
2. Attach a persistent Volume mounted at `/data`.
3. Add custom domain `macro.ts9.tools`.
4. Configure environment variables (see `.env.example`):
   - `DATA_DIR=/data`
   - `INGEST_ENABLED=0` (keep `0` until DB transfer passes!)
   - `MACRO_SERVICE_API_KEY` and `MACRO_SERVICE_ADMIN_KEY`
   - `MACRO_SERVICE_WEBHOOK_SECRET` and `WEBHOOK_URL`
   - `ROSTER_URL` and `INTERNAL_AUTH_KEY`
   - `SEC_CONTACT` (and optional `FMP_API_KEY`)
5. Run the safe `VACUUM INTO` snapshot transfer (`scripts/transfer-db.js` or `POST /admin/import/pull`), confirm `parity: "PASS"`, and cut over lanes one at a time in `xyz-monitor`.

## Local Development

```bash
npm install
npm test
npm run lint
npm start
```
