# Tomato Live

Tomato Live assigns paid restaurant orders to riders and streams delivery progress to customers. A Fastify API validates requests, a BullMQ worker makes offers asynchronously, and PostgreSQL enforces assignment and capacity limits. Redis handles rider positions, queues and live updates.

[Evaluator guide](docs/EVALUATION.md) · [Postman collection](postman/Tomato-Live.postman_collection.json) · [Architecture diagrams](ARCHITECTURE.md) · [Operations](docs/OPERATIONS.md) · [API contract](docs/API_CONTRACT.md)

## Automated evaluation

**Submit this base URL** `https://eval.3-85-197-99.sslip.io` · [Swagger](https://eval.3-85-197-99.sslip.io/docs) · [OpenAPI](https://eval.3-85-197-99.sslip.io/docs/json) · [Readiness](https://eval.3-85-197-99.sslip.io/ready)

Use synthetic data only. This public sandbox has its own PostgreSQL, Redis and JWT key. It enables `POST /api/eval/actors`, uses the prescribed mock payment secret `whsec_aiopen_r2_test` and offers each READY order to the nearest eligible rider. See the [evaluation guide](docs/EVALUATION.md) for the exact contract and walkthrough.

### Try one delivery

- **Postman** — Import the [collection](postman/Tomato-Live.postman_collection.json) and [public evaluator environment](postman/Public-evaluator.postman_environment.json). Select **Tomato Live public evaluator** and run **Order lifecycle** once. It creates fresh accounts, signs the payment, waits for an offer and checks delivery and support. Without an environment the collection targets a [local evaluator](docs/EVALUATION.md#postman-walkthrough).
- **Command line** — From a clean checkout with Node.js 22.12+, Docker Compose and curl, run the full flow on a fresh local stack.

```sh
npm ci
npm run evaluate
```

To watch ETA updates, follow the [live tracking walkthrough](docs/EVALUATION.md#watch-live-tracking). For the local concurrency scenario run `npm run evaluate -- simulate`. The [recorded run](docs/EVALUATION.md#verification-evidence) delivered 300 orders with 100 riders, zero double assignments and zero capacity violations. The observed p95 time from READY submission to accepted assignment was 1.43 seconds. Production throughput remains unmeasured by this test.

## Test logins

Use the [live Swagger UI](https://eval.3-85-197-99.sslip.io/docs) in a private browser window. No sign-in is needed to view the documentation or generate test users. The evaluator issues fresh JWTs instead of shared test passwords. The [Postman walkthrough](docs/EVALUATION.md#postman-walkthrough) manages the tokens automatically.

For manual testing, run this once or send the same body from Swagger using **POST /api/eval/actors → Try it out**.

```sh
curl -fsS https://eval.3-85-197-99.sslip.io/api/eval/actors \
  -H 'Content-Type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}'
```

In Swagger, select **Authorize** and paste the raw token. Switch tokens as you change roles. For direct HTTP requests, use `Authorization: Bearer <token>`.

| Role | Token from the response | Actions |
|---|---|---|
| Customer | `customers[0].token` | Place an order with `restaurants[0].id`, track it and ask support |
| Restaurant | `restaurants[0].token` | Accept the paid order and mark it READY |
| Rider | `riders[i].token` | Send GPS for the matching rider ID, accept its offer, pick up and deliver |

Admin access is restricted to operators. The public generator only creates the three test roles above. Keep issued tokens private.

## Feature status

| Brief | Status and verification |
|---|---|
| M1–M2 | JWT roles, validation, consistent errors, idempotent creation, payment gate and cancellation rules implemented |
| M3–M4 | GPS ingestion, 60-second offline cutoff, queued nearest-eligible dispatch, 30-second expiry and transactional capacity reservations enabled on the evaluator |
| M5–M6 | Customer SSE with ETA and replay, signed payment events and duplicate handling verified in the [walkthrough](docs/EVALUATION.md#judging-walkthrough) |
| M7 | Tool-backed order and delay answers enabled. The evaluator runs in deterministic fallback mode |
| G1–G2 | [Dispatch race tests](tests/integration/dispatch-race.test.ts) and [moving-rider simulator](scripts/simulator.ts) included |
| Bonus | Rate limiting enabled. Weighted matching and combined-trip checks are available in the production demo. No surge pricing |

## AI usage log

| Work area | AI assistance | Checks |
|---|---|---|
| Design and implementation | OpenAI Codex assisted with API design, dispatch, tracking, support tools and reliability changes | Reviewed against the brief, exercised with integration tests and synthetic deliveries |
| Testing and operations | Codex helped write simulator scenarios, regression tests, Docker and AWS deployment scripts | Local load runs, CI, rollback checks and live smoke tests |
| Submission | Codex helped prepare diagrams, the evaluator guide, Postman scripts and repository cleanup | Link checks, Mermaid parsing, Newman and signed-out browser checks |

At runtime, `POST /api/support/ask` reads authorized order facts through `get_order_status`, `get_rider_location_and_eta`, `get_order_timeline` and `get_delay_signals`. The evaluator uses `LLM_PROVIDER=none`. Optional Gemini tool selection is tested with mocked responses. Server-side code supplies the order facts and renders the answer.

## Production demo

API base URL `https://3-85-197-99.sslip.io` · [Swagger UI](https://3-85-197-99.sslip.io/docs) · [OpenAPI JSON](https://3-85-197-99.sslip.io/docs/json)

- [Health](https://3-85-197-99.sslip.io/health) checks the API process. [Readiness](https://3-85-197-99.sslip.io/ready) also checks PostgreSQL, Redis and the dispatch worker heartbeat.
- [Dispatch dashboard](https://3-85-197-99.sslip.io/ops) requires an admin token for live data. After signing in through `POST /api/auth/login`, paste the token without the Bearer prefix and choose **Refresh snapshot**.
- See [monitoring, backups and recovery](docs/OPERATIONS.md) and the [production read test](docs/OPERATIONS.md#production-read-test). Actor creation and the public test key are disabled here. The production worker uses weighted matching.

## Architecture

```mermaid
flowchart LR
    Client[Customer and restaurant] --> API[Fastify API]
    Rider -->|GPS and decisions| API
    API -->|Order and event in one transaction| PG[(PostgreSQL)]
    PG --> Relay[Outbox relay]
    Relay --> Queue[BullMQ]
    Queue --> Worker[Dispatch worker]
    API -->|GPS| Geo[(Redis GEO and H3)]
    Geo -->|Nearby riders| Worker
    Worker -->|Reserve capacity and write offer| PG
    API -->|Offer inbox| Rider
    Relay --> Events[Redis Streams and Pub/Sub]
    API -->|Position and ETA| Events
    Events --> Hub[SSE gateway]
    Hub -->|Order updates| Client
```

A customer creates a `PLACED` order. A signed payment unlocks restaurant acceptance. Marking it `READY` triggers dispatch. The worker reserves one capacity slot during a 30-second offer. Accepting assigns the rider while the order stays `READY` until pickup. The assigned rider sends `PICKED_UP` and `DELIVERED`.

The [architecture guide](ARCHITECTURE.md) shows the transaction boundaries, expiry race, GPS path and reconnect behavior. The [state machine](src/modules/orders/state-machine.ts) defines role-specific cancellation rules.

## Local development

Use Node 22.12 or later in the 22 series and Docker Compose. For a new checkout, copy [`.env.example`](.env.example) to `.env` and set a private `JWT_SECRET` of at least 32 characters. Leave `NEON_DATABASE_URL` blank for local work.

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

The [isolated evaluator](evaluation/compose.yml) has a separate release. For automatic production deployment on relevant pushes to main, follow the [one-time GitHub Actions setup](docs/CONTINUOUS_DEPLOYMENT.md).

Follow the [AWS deployment and recovery guide](docs/DEPLOYMENT_PLAN.md) to package the API and worker, configure HTTPS, set a budget and test readiness. For the January demo, the default stack runs PostgreSQL and Redis privately on EC2. The optional `--neon` mode uses a separate Neon database. The five-second worker sweep keeps Neon compute active. No records are copied between environments.

## Key Endpoints

- `POST /api/auth/register`, `POST /api/auth/login`
- `POST /api/orders` (`Idempotency-Key` required), `GET /api/orders/:id`, `POST /api/orders/:id/status`
- `POST /api/payments/webhook` (raw-body HMAC-SHA256 `X-Signature`)
- `POST /api/riders/:id/location`
- `GET /api/riders/:id/offers` (exact `{"offers": [{"offer_id", "order_id"}]}`)
- `POST /api/riders/:id/offers/:offerId/accept`, `POST /api/riders/:id/offers/:offerId/decline`
- `GET /api/orders/:id/track` (SSE; customer owner or admin; Bearer or `?token=`)
- `POST /api/support/ask` (The evaluator uses deterministic tools. Optional Gemini integration selects tools while the server supplies order facts)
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

### Dispatch and routing

The evaluator uses `nearest_available`. The production demo uses weighted matching. See [dispatch settings and road routing](ARCHITECTURE.md#dispatch-settings) and the [rider offer stream](docs/API_CONTRACT.md#rider-offer-stream).

For a local strategy comparison run `npm run benchmark:dispatch`. The [evaluation guide](docs/EVALUATION.md#verification-evidence) records the 300-order test results and limitations.

### Repository layout

| Path | Purpose |
|---|---|
| [src/modules](src/modules/) | Order, payment, dispatch, tracking and support code |
| [migrations](migrations/) | PostgreSQL schema and constraints |
| [tests](tests/) and [scripts](scripts/) | Regression tests, simulator and release checks |
| [docker-compose.yml](docker-compose.yml) | Default local stack |
| [compose](compose/) | Test services, AWS, Neon and optional OSRM routing |
| [deploy](deploy/) and [evaluation](evaluation/) | Production releases and the isolated evaluator |
| [postman](postman/) | Runnable collection and public environment |
