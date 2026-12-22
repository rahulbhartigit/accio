# Tomato Live

Backend for restaurant order dispatch and live rider tracking. Built with Node 22, TypeScript (strict), Fastify 5, Zod, PostgreSQL 16, Redis 7, and BullMQ.

## Architecture

- **API process (`src/server.ts`)**: auth, orders & strict state machine, raw-body HMAC payment webhooks, Redis GEO location ingestion, SSE tracking hub (multiplexed Redis subscriber with `Last-Event-ID` resume), grounded AI support, admin metrics/delays, flag-gated eval actor hook, and Redis-backed rate limiting (bonus B1).
- **Worker process (`src/worker.ts`)**: BullMQ `dispatch-order` and `offer-timeout` processors plus a 5s Postgres safety sweeper (overdue offers, orphaned `READY` orders, offline rider cleanup, sampled location history flushing).
- **Source of truth**: PostgreSQL 16 enforces double-assignment prevention, capacity bounds (`CHECK (active_load >= 0 AND active_load <= capacity)`), partial unique indexes, idempotency keys, and webhook replay protection.

## Local Setup

```sh
cp .env.example .env
docker compose up --build -d
```

Services started by Compose:
- API: `http://localhost:3000` (Swagger UI at `/docs`, OpenAPI JSON at `/docs/json`, probes at `/health` and `/ready`)
- Worker: BullMQ dispatch worker + 5s sweeper
- Postgres 16: `localhost:5433`
- Redis 7: `localhost:6381`

## Key Endpoints

- `POST /api/auth/register`, `POST /api/auth/login`
- `POST /api/orders` (`Idempotency-Key` required), `GET /api/orders/:id`, `POST /api/orders/:id/status`
- `POST /api/payments/webhook` (raw-body HMAC-SHA256 `X-Signature`)
- `POST /api/riders/:id/location`
- `GET /api/riders/:id/offers` (exact `{"offers": [{"offer_id", "order_id"}]}`)
- `POST /api/riders/:id/offers/:offerId/accept`, `POST /api/riders/:id/offers/:offerId/decline`
- `GET /api/orders/:id/track` (SSE; customer owner or admin; Bearer or `?token=`)
- `POST /api/support/ask` (grounded tool outputs; `LLM_PROVIDER=none|gemini|bedrock` with deterministic fallback)
- `GET /api/admin/orders/:id/delays`, `GET /api/admin/metrics/dispatch`
- `POST /api/eval/actors` (enabled only when `ENABLE_EVAL_ENDPOINTS=true`, else `404`)

## Verification & Simulator

```sh
npm ci
npm run lint
npm run typecheck
npm run build
npm test
sh scripts/smoke.sh
```

Run the simulator on an isolated evaluation stack. The simulator creates synthetic actors and orders. Other online riders near the test location can receive offers, including riders from a previous smoke test. Allow 60 seconds of inactivity between runs or use fresh test storage.

```sh
ENABLE_EVAL_ENDPOINTS=true docker compose up -d --wait api worker
npm run simulator -- --base-url http://127.0.0.1:3000 --orders 300 --riders 100 --duration-sec 120
ENABLE_EVAL_ENDPOINTS=false docker compose up -d --wait api
```

For a full smoke flow, run `CHECK_FLOW=true sh scripts/smoke.sh` while evaluation is enabled. To check simulator results against PostgreSQL, export the target stack's `DATABASE_URL` and append `--verify-db` to the simulator command. The HTTP-only mode works without database credentials.

Each rider polls offers every 1.5 seconds and sends GPS updates every 5 seconds. Delivery spans pickup, halfway and dropoff updates. After order creation ends, the simulator allows up to 75 seconds for pending deliveries. Adjust this with `--drain-sec` for smaller fleets. Check `SIMULATOR_SUMMARY.passed` and the process exit code. Unexpected rate limits, failed requests, unfinished orders, tracking failures and invariant violations fail the run.

See [`docs/`](docs/) for detailed contracts, architecture diagrams, dispatch invariants, and test strategy.
