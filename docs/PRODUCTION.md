# cra_harvester — production wiring

## What it does
Hourly CRA harvest cycle, plus one run at boot:
- **Input:** live Arweave `/tx/<txid>/status` for the 4 manifest TXIDs.
- **Work:** cascade metrics + reflexion score from verified proofs only.
- **Output:** one `yield_reports` row in Postgres per cycle; optional
  Telegram notification to `TELEGRAM_CHAT_ID`. No simulated seizure,
  payment, tx hash, or bank reference is generated.

## Proof endpoints
- `GET /healthz` — process liveness.
- `GET /readyz` — 200 only when Postgres is reachable.
- `GET /api/status` — DB state, row counts, latest report, job state.
  `production: true` requires DB ok **and** at least one stored report.
- `GET /api/yield/latest`, `GET /api/yield/history`, `GET /api/items`.

## Required env (Koyeb service)
- `DATABASE_URL` — cra-harvester-db connection string. Without it the
  scheduler does not start and `/api/status` returns 503 with the reason.
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` — notifications + bot commands.
- `ADMIN_TOKEN` — enables mutating endpoints
  (`POST /api/yield/audit`, `POST/DELETE /api/items`, `POST /api/decode`,
  `POST /api/derive`) via `Authorization: Bearer <token>`. Unset = disabled.
- `HARVESTER_ROLE=standby` on duplicate services so only one polls
  Telegram. Report writing is additionally single-flight via a Postgres
  advisory lock + 55-minute idempotency gap, safe across duplicates.
- `CASCADE_ENABLED=true` arms the derived-address threshold monitor
  (records a cycle on threshold; never moves funds).

## Boot sequence
Idempotent migrations (`CREATE TABLE IF NOT EXISTS`) → routes + seed →
harvest scheduler (boot run + hourly). DB failure is logged and surfaced
on `/readyz`/`/api/status`; requests fail fast with 503, never hang.
