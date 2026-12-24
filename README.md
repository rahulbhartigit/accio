# Tomato Live

Backend for restaurant order dispatch and live rider tracking. Built with Node 22, TypeScript (strict), Fastify 5, Zod, PostgreSQL, Redis 7, and BullMQ.

## Automated evaluation

**Submit this base URL** `https://eval.3-85-197-99.sslip.io` · [Swagger](https://eval.3-85-197-99.sslip.io/docs) · [OpenAPI](https://eval.3-85-197-99.sslip.io/docs/json) · [Readiness](https://eval.3-85-197-99.sslip.io/ready)

Use synthetic data only. This public sandbox has its own PostgreSQL, Redis and JWT key. It enables `POST /api/eval/actors`, uses the prescribed mock payment secret `whsec_aiopen_r2_test` and offers each READY order to the nearest eligible rider. See the [evaluation guide](docs/EVALUATION.md) for the exact contract and walkthrough.

From a clean checkout with Node.js 22.12+, Docker Compose and curl, run the full flow on a fresh local stack.

```sh
npm ci
npm run evaluate
```

## Production demo

API base URL `https://3-85-197-99.sslip.io` · [Swagger UI](https://3-85-197-99.sslip.io/docs) · [OpenAPI JSON](https://3-85-197-99.sslip.io/docs/json)

- [Health](https://3-85-197-99.sslip.io/health) checks the API process. [Readiness](https://3-85-197-99.sslip.io/ready) also checks PostgreSQL, Redis and the dispatch worker heartbeat.
- [Dispatch dashboard](https://3-85-197-99.sslip.io/ops) requires an admin token for live data. After signing in through `POST /api/auth/login`, paste the token without the Bearer prefix and choose **Refresh snapshot**.
- See [monitoring, backups and recovery](docs/OPERATIONS.md) and the [production read test](docs/OPERATIONS.md#production-read-test). Actor creation and the public test key are disabled here. The production worker uses weighted matching.

## Architecture

```mermaid
flowchart LR
    Clients --> API
    API --> PostgreSQL
    API --> Redis
    Worker --> PostgreSQL
    Worker --> Redis
    Redis -->|Tracking events| API
    API -->|SSE| Clients
    Worker -->|Optional road estimates| OSRM
```

- **API process (`src/server.ts`)**: auth, orders & strict state machine, raw-body HMAC payment webhooks, Redis GEO location ingestion, SSE tracking hub (multiplexed Redis subscriber with `Last-Event-ID` resume), grounded AI support, admin metrics/delays, flag-gated eval actor hook, and Redis-backed rate limiting (bonus B1).
- **Worker process (`src/worker.ts`)**: BullMQ `dispatch-order` and `offer-timeout` processors plus a 5s Postgres safety sweeper (overdue offers, orphaned `READY` orders, offline rider cleanup, sampled location history flushing).
- **Source of truth**: PostgreSQL enforces double-assignment prevention, capacity bounds (`CHECK (active_load >= 0 AND active_load <= capacity)`), partial unique indexes, idempotency keys, and webhook replay protection.

## Local development

Use Node 22.12 or later in the 22 series and Docker Compose. For a new checkout, copy `.env.example` to `.env` and set a private `JWT_SECRET` of at least 32 characters. Leave `NEON_DATABASE_URL` blank for local work.

```sh
docker compose up -d --build --wait
sh scripts/smoke.sh
```

The API serves [Swagger UI](http://localhost:3000/docs), OpenAPI at `/docs/json` and probes at `/health` and `/ready`. Compose waits for PostgreSQL before migrating, then starts the API and worker. The named `postgres_data` volume preserves development orders across restarts.

| Environment | PostgreSQL | Redis |
|---|---|---|
| Development | Docker database `tomato`, host port 5433 | Local port 6381, database 0 |
| Tests and simulator | Disposable `tomato_test`, host port 55432 | Separate server on port 56379 |
| AWS demo | EC2 Docker PostgreSQL or paid Neon with direct migrations | Deployment server, database 1 |

Host commands such as `npm run dev` and `npm run migrate` use the local `DATABASE_URL` in `.env`. Compose uses its internal service names. Neither local workflow polls Neon.

## AWS deployment

For automatic deployment on pushes to main, follow the [one-time GitHub Actions setup](docs/CONTINUOUS_DEPLOYMENT.md).

Follow the [AWS deployment and recovery guide](docs/DEPLOYMENT_PLAN.md) to package the API and worker, configure HTTPS, set a budget and test readiness. For the January demo, the default stack runs PostgreSQL and Redis privately on EC2. The optional `--neon` mode uses a separate Neon database. The five-second worker sweep keeps Neon compute active. No records are copied between environments.

## Key Endpoints

- `POST /api/auth/register`, `POST /api/auth/login`
- `POST /api/orders` (`Idempotency-Key` required), `GET /api/orders/:id`, `POST /api/orders/:id/status`
- `POST /api/payments/webhook` (raw-body HMAC-SHA256 `X-Signature`)
- `POST /api/riders/:id/location`
- `GET /api/riders/:id/offers` (exact `{"offers": [{"offer_id", "order_id"}]}`)
- `POST /api/riders/:id/offers/:offerId/accept`, `POST /api/riders/:id/offers/:offerId/decline`
- `GET /api/orders/:id/track` (SSE; customer owner or admin; Bearer or `?token=`)
- `POST /api/support/ask` (Gemini selects the most relevant tool. Server-side facts supply the answer. Use `LLM_PROVIDER=none` for offline answers)
- `GET /api/admin/orders/:id/delays`, `GET /api/admin/metrics/dispatch`
- `POST /api/eval/actors` (enabled only when `ENABLE_EVAL_ENDPOINTS=true`, else `404`)

### Evaluation and tracking

On an isolated evaluation stack, send `{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}` to `POST /api/eval/actors`. Use the issued bearer tokens for the matching roles. The [smoke script](scripts/smoke.sh) shows signing the exact webhook body and sending `X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>`.

The customer owner or admin can open the [SSE stream](docs/API_CONTRACT.md#44-live-tracking-sse). A new session receives a snapshot, followed by status, payment, offer and location updates and a heartbeat every 15 seconds by default. Send the previous Redis stream ID as `Last-Event-ID` to resume. When no replay is sent, the server sends a fresh snapshot.

## Verification & Simulator

```sh
npm ci
npm audit --omit=dev
npm audit
npm run lint
npm run typecheck
npm run build
npm run test:services
npm test
npm run test:stop
```

Vitest ignores the application database, Redis URL and Gemini credentials. The test stack uses disposable PostgreSQL 16 and Redis 7 on loopback ports 55432 and 56379. CI can set `TEST_DATABASE_URL` and `TEST_REDIS_URL` for dedicated, migrated test services. Never point those variables at the application. The integration tests create and remove rows and process queued jobs.

### Isolated simulator

Each invocation starts disposable PostgreSQL and Redis services, runs migrations and binds an evaluation API to loopback. No application .env is needed. Use one command at a time.

```sh
npm run evaluate -- serve     # interactive API until Ctrl+C
npm run evaluate -- simulate  # 300 orders over 120 seconds, 100 riders, DB checks
```

By default riders poll offers every 1.5 seconds and send GPS updates every 5 seconds. Add `--stream-offers` to simulate instant inbox updates with polling fallback. Delivery spans pickup, halfway and dropoff updates. After order creation ends, the simulator allows up to 75 seconds for pending deliveries. Adjust this with `--drain-sec` for smaller fleets. Check `SIMULATOR_SUMMARY.passed` and the process exit code. Unexpected rate limits, failed requests, unfinished orders, tracking failures and invariant violations fail the run.

### Live offers and routing

Riders can subscribe to [their own offer stream](docs/API_CONTRACT.md#rider-offer-stream) at `GET /api/riders/:id/offers/stream`. Adaptive batching is enabled by default. See [Phase 11 settings and local OSRM setup](docs/DISPATCH_ROADMAP.md#phase-11--faster-rider-notification-and-load-testing). Run `npm run benchmark:phase11` for a paired end-to-end comparison or `npm run benchmark:stress` for first-pass overload through 10,000 orders. See [results and methodology](docs/PHASE11_BENCHMARK.md).

Use `npm run benchmark:shortage` for three repeated comparisons with Phase 11. See [shortage results](docs/SHORTAGE_BENCHMARK.md) for first-pass throughput, capacity and retries.

### Dispatch operations

Open `/ops` with an admin token for live dispatch metrics, the H3 capacity map and allocation history by order. Phase 10 keeps one queue by default. See [partition settings and rollout](docs/DISPATCH_ROADMAP.md#implementation-and-rollout) before enabling dedicated workers. Run `npm run benchmark:phase10` for the larger fleet and `npm run benchmark:zones` for a worker outage. See the [Phase 9 comparison](docs/PHASE10_BENCHMARK.md).

### Advanced matching

Phase 9 batches competing paid READY orders, checks combined trips and updates ETAs during rider shortages. Set `DISPATCH_BATCH_ENABLED=false` on the worker for greedy selection. See [the worker settings](docs/DISPATCH_ROADMAP.md#phase-9--advanced-matching) and [the Phase 8 comparison](docs/PHASE9_BENCHMARK.md). Use `npm run benchmark:phase9` for bursts or `npm run benchmark:matching` for constrained supply.

### Reliability and recovery

Phase 8 adds a transactional order outbox, replayable sampled GPS history and a rider dropout watchdog. Admins can inspect open incidents at `GET /api/admin/delivery-alerts`. See [recovery settings and deployment](docs/DISPATCH_ROADMAP.md#phase-8--reliability-and-recovery) and [benchmark results](docs/PHASE8_BENCHMARK.md). Run `npm run benchmark:phase8` for the load comparison or `npm run benchmark:recovery` for fault injection on disposable services.

### Dispatch and location quality

Phase 7 validates GPS movement, uses H3 with Redis GEO fallback, and checks food wait and detour limits. The worker uses local distance estimates until you configure a trusted OSRM Table endpoint via `OSRM_URL`. See [configuration and rollout](docs/DISPATCH_ROADMAP.md#phase-7--geospatial-intelligence) and [the Phase 6 versus Phase 7 benchmark](docs/PHASE7_BENCHMARK.md). Run `npm run benchmark:phase7` with Git history available.

Dispatch uses `weighted_greedy` by default. Set `DISPATCH_STRATEGY=nearest_available` to restore distance ordering. See the [Phase 6–10 plan and scoring rules](docs/DISPATCH_ROADMAP.md) and run `npm run benchmark:dispatch` to [compare both strategies](docs/DISPATCH_BENCHMARK.md) on disposable Docker services.

See [`docs/`](docs/) for detailed contracts, architecture diagrams, dispatch invariants, and test strategy.
