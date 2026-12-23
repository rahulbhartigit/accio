# Architecture — Tomato Live

One modular TypeScript codebase, one Docker image, two runtime processes (`api` and `worker`), backed by Docker PostgreSQL during development and Neon PostgreSQL on deployment. Each environment has separate Redis storage.

## 1. Module Boundaries

| Module | Path | Responsibility | Owns / Touches |
|---|---|---|---|
| `common` | `src/common/` | Config (Zod env parser), structured logger (`pino`), error envelope & error codes, DB pool, Redis clients, Fastify plugins (Swagger `/docs`, rate limiter, CORS, request ID), health/readiness probes | Env, HTTP plumbing |
| `auth` | `src/modules/auth/` | `scrypt` password hashing, JWT sign/verify (`jose`), `authenticate` + `requireRole` hooks, `/api/auth/register`, `/api/auth/login` | `users` |
| `orders` | `src/modules/orders/` | Order creation with `Idempotency-Key`, state machine transitions, cancellation rules, `GET /api/orders/:id`, emits `order.status_changed` & enqueues `dispatch-order` on `READY` | `orders`, `order_items`, `order_status_history`, `idempotency_keys` |
| `payments` | `src/modules/payments/` | Raw-body capture, HMAC-SHA256 verification (`X-Signature`), timestamp skew check, replay protection (`payment_events`), marks `orders.payment_status = 'SUCCEEDED'` | `payments`, `payment_events`, `orders` (payment cols) |
| `locations` | `src/modules/locations/` | `POST /api/riders/:id/location` ingestion, Redis GEO/ZSET pipeline, online/offline detection (60s threshold), sampled history flush to Postgres, ETA calculator | Redis `riders:geo`, `riders:last_seen`, `rider:pos:*`, `rider:active_orders:*`, `loc:history:stream`, `rider_location_history` |
| `dispatch` | `src/modules/dispatch/` | BullMQ queues (`dispatch-order`, `offer-timeout`), worker processor, 5s sweeper, candidate lookup, atomic Postgres offer claim/accept/expire/decline, `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept` | `offers`, `riders.active_load`, `orders.assigned_rider_id`, `orders.dispatch_state` |
| `tracking` | `src/modules/tracking/` | Event publisher (`XADD` stream + `PUBLISH` pub/sub), multiplexed Redis subscriber per API process, `GET /api/orders/:id/track` SSE handler with `Last-Event-ID` resume and 15s heartbeat | Redis `track:order:*`, `track:stream:*` |
| `support-ai` | `src/modules/support-ai/` | `POST /api/support/ask`, grounded read-only tools, `LLMProvider` (`bedrock` / `gemini` / `none`), deterministic fallback, rule-based delay classifier + `GET /api/admin/orders/:id/delays` | `delay_classifications`, reads `orders`/`offers`/`locations` |
| `eval` | `src/modules/eval/` | `POST /api/eval/actors` guarded by `ENABLE_EVAL_ENDPOINTS=true` (returns `404` when false); seeds customers/restaurants/riders + initial Redis GEO pings + JWTs | `users`, `restaurants`, `riders`, Redis GEO |

**Dependency rule:** Modules talk through exported service functions or events/queues — never reach into another module's SQL queries directly. Only `common` is imported by everyone.

## 2. Component Diagram

```mermaid
graph TD
    Client[Clients / Eval Harness / Simulator] --> Caddy[Caddy Reverse Proxy<br/>HTTPS + flush_interval -1]
    Caddy --> API[Fastify API Process<br/>server.ts]

    API --> Auth[auth]
    API --> Orders[orders]
    API --> Payments[payments]
    API --> Locations[locations]
    API --> Tracking[tracking SSE]
    API --> Support[support-ai]
    API --> Eval[eval flag-gated]

    Orders -->|enqueue dispatch-order| Redis[(Redis 7<br/>GEO / ZSET / PubSub / Streams / BullMQ)]
    Locations -->|GEOADD + ZADD + publish| Redis
    Tracking -->|SUBSCRIBE + XRANGE| Redis
    Support -->|tool selection| LLM[Gemini API<br/>+ Fallback]

    Orders --> PG[(PostgreSQL<br/>Source of Truth)]
    Payments --> PG
    Auth --> PG
    Eval --> PG
    Support --> PG

    Worker[Dispatch Worker Process<br/>worker.ts] -->|consume dispatch-order & offer-timeout| Redis
    Worker --> PG
    Worker -->|5s safety sweeper| PG
    Worker -->|publish offer/assign events| Redis
    Worker -->|flush sampled location history| PG
```

## 3. Sequence Diagrams

### (a) Happy Path: Order -> Payment -> Accept -> Ready -> Dispatch -> Offer -> Accept -> Pickup -> Deliver

```mermaid
sequenceDiagram
    participant C as Customer
    participant P as Payment Provider
    participant R as Restaurant
    participant API as Fastify API
    participant PG as Postgres
    participant Q as Redis / BullMQ
    participant W as Dispatch Worker
    participant D as Rider

    C->>API: POST /api/orders (Idempotency-Key)
    API->>PG: Tx: save idempotency_key + order (PLACED, payment=PENDING)
    API-->>C: 201 {id, status: PLACED, total}

    P->>API: POST /api/payments/webhook (X-Signature)
    API->>API: Verify HMAC-SHA256 over t.rawBody & skew
    API->>PG: Tx: insert payment_events + payment + order payment_status=SUCCEEDED
    API-->>P: 200 {received: true}

    R->>API: POST /api/orders/:id/status {status: ACCEPTED}
    API->>PG: Tx: check payment_status=SUCCEEDED -> PLACED->ACCEPTED
    API->>Q: XADD + PUBLISH order.status_changed
    API-->>R: 200 {id, status: ACCEPTED}

    R->>API: POST /api/orders/:id/status {status: READY}
    API->>PG: Tx: ACCEPTED->READY, dispatch_state=SEARCHING
    API->>Q: Enqueue dispatch-order (dispatch-orderId)
    API-->>R: 200 {id, status: READY}

    W->>Q: Pop dispatch-order
    W->>Q: GEOSEARCH + ZSCORE online riders in radius
    W->>PG: Tx: lock order -> lock nearest free rider -> active_load++ -> insert offer (CREATED, +30s)
    W->>Q: Enqueue offer-timeout (delay 30s, timeout-offerId)
    W->>Q: Publish offer.created

    D->>API: GET /api/riders/:id/offers
    API-->>D: 200 {offers: [{offer_id, order_id}]}

    D->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>PG: Tx: lock order -> rider -> offer -> check not expired -> ACCEPTED, assigned_rider_id=D
    API->>Q: Cancel timeout job (best-effort) + publish order.assigned
    API-->>D: 200 {offer_id, order_id, status: ACCEPTED}

    D->>API: POST /api/orders/:id/status {status: PICKED_UP}
    API->>PG: READY->PICKED_UP
    D->>API: POST /api/orders/:id/status {status: DELIVERED}
    API->>PG: PICKED_UP->DELIVERED + rider.active_load--
```

### (b) Offer Timeout & Reassignment Cascade

```mermaid
sequenceDiagram
    participant Q as Redis / BullMQ
    participant W as Dispatch Worker
    participant PG as Postgres

    Note over Q,W: 30s after offer created (or 5s sweeper catches overdue)
    Q->>W: Pop offer-timeout (offerId)
    W->>PG: Tx: lock order -> rider -> offer
    alt offer.status == CREATED and expires_at <= clock_timestamp()
        W->>PG: offer -> EXPIRED, rider.active_load--
        W->>Q: Enqueue dispatch-order (next attempt)
        W->>Q: Publish offer.expired
        W->>Q: Pop dispatch-order
        W->>Q: GEOSEARCH excluding already-offered riders (round)
        W->>PG: Create new offer for next nearest rider (active_load++)
    else already ACCEPTED / DECLINED / CANCELLED
        W->>PG: No-op, commit
    end
```

### (c) Rider Late Accept After Timeout

```mermaid
sequenceDiagram
    participant D as Rider 1
    participant API as Fastify API
    participant PG as Postgres
    participant Q as Redis / BullMQ

    D->>API: POST /api/riders/:id/offers/:offerId/accept (t = +31s)
    API->>PG: Tx: lock order -> rider -> offer
    API->>PG: Sees status=CREATED & expires_at <= clock_timestamp() (or status=EXPIRED)
    alt still CREATED in DB
        API->>PG: Transition offer -> EXPIRED, rider.active_load--
        API->>PG: COMMIT expiry (do NOT rollback!)
        API->>Q: Enqueue dispatch-order (trigger next rider)
    else already EXPIRED by worker/sweeper
        API->>PG: Commit read
    end
    API-->>D: 409 Conflict {error: {code: "OFFER_EXPIRED"}}
```

### (d) Live Tracking Subscription (SSE)

```mermaid
sequenceDiagram
    participant C as Customer
    participant API as Fastify API
    participant PG as Postgres
    participant R as Redis
    participant D as Rider

    C->>API: GET /api/orders/:id/track (Bearer JWT, optional Last-Event-ID)
    API->>PG: Verify order exists & caller authorized
    API-->>C: 200 text/event-stream (X-Accel-Buffering: no)
    API->>R: Subscribe and buffer live events
    alt Last-Event-ID retained
        API->>R: XRANGE track:stream:{orderId} (lastId +
        API-->>C: Replay missed events
    else fresh connect or lost cursor
        API->>PG: Load current order state
        API->>R: Read rider GEO + ETA
        API-->>C: event: snapshot
    end
    API->>API: Drain buffered events and continue live delivery
    loop every 5s
        D->>API: POST /api/riders/:id/location
        API->>R: GEOADD + ZADD + compute ETA + XADD + PUBLISH track:order:{orderId}
        R-->>API: Pub/Sub message
        API-->>C: event: location {lat, lng, eta_minutes, ...}
    end
    loop every 15s
        API-->>C: : ping
    end
```

## 4. Repository Structure (Stage 2 Target)

```text
tomato-live/
├── docker-compose.yml              # local & prod compose (api, worker, postgres, redis, caddy)
├── docker-compose.prod.yml         # AWS EC2 overrides (Caddy, memory limits, restart policies)
├── Dockerfile                      # multi-stage Node 22 build (single image for api + worker)
├── Caddyfile                       # HTTPS + SSE flush_interval -1
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── migrations/
│   ├── 001_init.sql                # enums, tables, indexes, constraints
│   └── 002_seed_dev.sql            # optional local dev seed (never run in prod eval)
├── scripts/
│   ├── migrate.ts                  # runs numbered SQL migrations transactionally
│   ├── simulator.ts                # G2: 200 orders + 100 moving riders load/race simulator
│   └── smoke.sh                    # post-deploy smoke test (used in Stage 5)
├── src/
│   ├── server.ts                   # API process entrypoint
│   ├── worker.ts                   # Worker process entrypoint (BullMQ + sweepers)
│   ├── app.ts                      # Fastify builder (exported for tests via app.inject())
│   ├── common/
│   │   ├── config.ts               # Zod-validated env config
│   │   ├── db.ts                   # pg Pool + withTransaction helper
│   │   ├── redis.ts                # ioredis clients (general, subscriber, bullmq)
│   │   ├── errors.ts               # AppError, ErrorCode enum, Fastify error handler
│   │   ├── logger.ts               # pino logger with secret/token redaction
│   │   ├── plugins/
│   │   │   ├── swagger.ts          # /docs & /docs/json
│   │   │   ├── rate-limit.ts       # Redis-backed bonus rate limiter
│   │   │   └── health.ts           # /health & /ready
│   │   └── types.ts                # shared IDs, Role, OrderStatus, OfferStatus
│   └── modules/
│       ├── auth/                   # routes, service, jwt, password, guards
│       ├── orders/                 # routes, service, state-machine, idempotency
│       ├── payments/               # routes (rawBody), signature, service
│       ├── locations/              # routes, service, eta, history-flusher
│       ├── dispatch/               # routes, queues, worker, sweeper, claim-service
│       ├── tracking/               # routes (SSE), publisher, hub (multiplexed sub)
│       ├── support-ai/             # routes, tools, llm-provider (bedrock/gemini/fallback), delay-classifier
│       └── eval/                   # routes (flag-gated), service
├── tests/
│   ├── unit/                       # state-machine, eta, signature, delay-classifier
│   └── integration/                # auth, idempotency, locations, dispatch-race, payments, sse, support-ai, eval, rate-limit
└── docs/                           # Stage 1 planning artifacts (this folder)
```

## 5. Environment Variables

| Variable | Default | Required (Prod) | Purpose |
|---|---|---|---|
| `PORT` | `3000` | No | HTTP listen port |
| `HOST` | `0.0.0.0` | No | Bind host |
| `NODE_ENV` | `development` | Yes (`production`) | Runtime mode |
| `LOG_LEVEL` | `info` | No | Pino log level |
| `DATABASE_URL` | — | **Yes** | Local PostgreSQL URL for host commands. Compose uses the internal PostgreSQL service. |
| `NEON_DATABASE_URL` | — | Deployment only | Pooled Neon URL mapped to the runtime database URL by the deployment override. Migrations derive the direct endpoint. |
| `REDIS_URL` | — | **Yes** | Redis connection URI |
| `JWT_SECRET` | — | **Yes** (min 32 chars) | HS256 signing key |
| `JWT_EXPIRES_IN` | `24h` | No | JWT TTL |
| `PAYMENT_WEBHOOK_SECRET` | — | **Yes** (`whsec_aiopen_r2_test`) | HMAC secret for `POST /api/payments/webhook` |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | No | Max allowed clock skew for webhook `t=` |
| `ENABLE_EVAL_ENDPOINTS` | `false` | **Yes** (`true` for eval) | Gates `POST /api/eval/actors` |
| `RUN_WORKER_IN_PROCESS` | `false` | No | Dev-only convenience to embed worker in API |
| `OFFER_TTL_SECONDS` | `30` | No | Time rider has to accept an offer |
| `DISPATCH_INITIAL_RADIUS_KM` | `3` | No | First GEO search radius |
| `DISPATCH_RADIUS_STEPS_KM` | `3,6,10,15` | No | Expanding search radii (km) |
| `DISPATCH_MAX_ATTEMPTS` | `8` | No | Max offer attempts before escalation/backoff |
| `DISPATCH_RETRY_BASE_MS` | `2000` | No | Base backoff when no candidate rider found |
| `RIDER_OFFLINE_THRESHOLD_SECONDS` | `60` | No | Silence cutoff for rider availability |
| `RIDER_AVG_SPEED_KMH` | `25` | No | Assumed city speed for ETA |
| `RIDER_DEFAULT_CAPACITY` | `2` | No | Default max concurrent orders/offers per rider |
| `RESTAURANT_PREP_ETA_MIN` | `10` | No | Prep estimate added to ETA before `READY` |
| `SWEEPER_INTERVAL_MS` | `5000` | No | Safety-net DB sweep period |
| `LOCATION_HISTORY_SAMPLE_SECONDS` | `30` | No | Sampling window for Postgres history writes |
| `LLM_PROVIDER` | `none` | No (`bedrock` or `gemini`) | Gemini tool selection. Both `none` and the reserved `bedrock` setting use fallback. |
| `BEDROCK_REGION` | `us-east-1` | If `bedrock` | AWS Bedrock region |
| `BEDROCK_MODEL_ID` | `amazon.nova-lite-v1:0` | If `bedrock` | Bedrock Converse model ID |
| `GEMINI_API_KEY` | — | If `gemini` | Google AI Studio API key |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | If `gemini` | Gemini model ID |
| `LLM_TIMEOUT_MS` | `8000` | No | Hard timeout before deterministic fallback |
| `RATE_LIMIT_ENABLED` | `true` | No | Toggle bonus rate limiter |
| `RATE_LIMIT_DEFAULT_PER_MIN` | `120` | No | General per-IP/user limit |
| `RATE_LIMIT_LOCATION_PER_MIN` | `30` | No | Per-rider ping limit (5s = 12/min, generous headroom) |
| `RATE_LIMIT_SUPPORT_PER_MIN` | `20` | No | AI support per-user limit |
| `CORS_ORIGIN` | `*` | No | CORS allowed origins |
