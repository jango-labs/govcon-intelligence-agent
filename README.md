# GovCon Intelligence Agent: Federal Intelligence Hub

A locally hosted GovCon intelligence application: pipeline discovery with keyword management, a daily Excel report, research screens (opportunities, awards, agencies, companies), Ask Intelligence, watchlists and briefings.

> Not affiliated with or endorsed by any government agency or data vendor. Verify dates and values at the original source.

## Status
Release candidate. It is derived from a privately operated Hub; this public copy has passed its automated tests and a single pipeline run on public sources, and has not been run day to day. Earlier releases of this repository were a smaller SQLite edition with no upgrade path to this one.

## Sources
| Source | What you need |
|---|---|
| GovWin IQ (standard pipeline source) | Your own GovWin subscription and API credentials. Discovery stays off until the connection test succeeds; licensed rows are withheld from Excel exports until you confirm your licence allows them. |
| SAM.gov | A free API key |
| GSA Acquisition Gateway, DHS APFS, USAspending, GAO | Nothing |
| G2X | Optional: your own account (`npx govcon login`). Company and contract-holder research is much weaker without it. |
| G2X and OSAI (Orange Slices) email newsletters | Optional: each feed is switched on and configured separately under Settings, Data sources. Reads a Yahoo mailbox over IMAP. |

No vendor data, credentials or customer information ships with this repository.

## Install
Needs Node.js 24+ and Postgres 17 (`initdb`, `pg_ctl`, `psql` on PATH, or set `FIH_PG_BIN`).

```bash
npm install
npx playwright-core install chromium   # for PDF and image exports
export FIH_PG_PASSWORD='choose-a-password'
ops/local-db.sh
npm run db:migrate
node scripts/hub.ts create-user admin
npm start
```
Open http://127.0.0.1:8790. In a second terminal, with the same `FIH_PG_PASSWORD`, run `npm run worker` for scheduled runs.

On macOS secrets are kept in the Keychain; elsewhere in an owner-only file in the state directory (`FIH_STATE_DIR`, default `~/FedIntelState`). `ops/install.sh` installs macOS background services.

## Make it yours
- `config/company.json` (copy `config/company.example.json`): your capability areas and target agencies.
- Pipeline, Keywords: edit the starting list in `config/keywords.example.txt`.

## Tests
`npm test` uses the `fih_test` database and resets it.

## Limits
Single user with password sign-in; no roles or single sign-on. The server listens on loopback only.
