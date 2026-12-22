# Architecture Decision Records (ADRs) — Tomato Live

Short, committed decisions. Every ADR states options, choice, rationale, and main risk.

---

## ADR-01: Language & HTTP Framework

- **Options:** Fastify + TypeScript · NestJS + TypeScript · Express + TypeScript · Python FastAPI
- **Choice:** **Node.js 22 LTS + TypeScript (strict) + Fastify 5 + Zod (`fastify-type-provider-zod`) + `@fastify/swagger` / `@fastify/swagger-ui`**
- **Why:** Matches Rahul's stated language preference (Node/TS). Fastify auto-generates OpenAPI 3.1 directly from Zod schemas and serves Swagger UI at `/docs`. It supports clean plugin encapsulation, fast JSON serialization, native `rawBody` capture for webhook HMAC verification (via `addContentTypeParser` override on the payments scope), and straightforward SSE response hijacking (`reply.hijack()`). Much leaner and faster to ship solo than NestJS.
- **Risk:** Small Zod v3 vs v4 compatibility nuance with `fastify-type-provider-zod`. *Mitigation:* pin exact compatible major versions (`zod@^3.23`, `fastify-type-provider-zod@^4`) during Stage 2 setup.

## ADR-02: Primary Data Store

- **Options:** PostgreSQL 16 · MySQL 8 · MongoDB
- **Choice:** **PostgreSQL 16** (via `pg` connection pool + parameterized SQL for critical transactions, `drizzle-orm` optional/lightweight for simple CRUD, plain numbered SQL migrations in `migrations/`).
- **Why:** Dispatch correctness depends on ACID transactions, row-level locking (`SELECT ... FOR UPDATE`), `CHECK` constraints, and **partial unique indexes** (`WHERE status = 'CREATED'`, `WHERE status = 'ACCEPTED'`). Plain SQL migrations ensure zero ORM impedance mismatch on constraints/enums.
- **Risk:** Connection pool exhaustion under burst tests if API + worker share a tiny `max_connections` DB. *Mitigation:* cap API pool (`max: 20`) and worker pool (`max: 15`) well under Postgres default `100`.

## ADR-03: Redis Usage

- **Options:** Redis only for cache · Redis for GEO + last-seen + Pub/Sub + Streams + Queue + Rate limiting · PostGIS + Postgres-only queue
- **Choice:** **Redis 7 (`ioredis`)** for hot-path state:
  1. Rider live positions (`GEOADD`/`GEOSEARCH`)
  2. Rider last-seen index (`ZADD`/`ZSCORE`) for 60s offline detection
  3. Rider latest position hash + metadata (`HSET`)
  4. SSE fan-out (`PUBLISH`/`SUBSCRIBE`) + short resume stream (`XADD`/`XRANGE`)
  5. BullMQ queues (`dispatch-order`, `offer-timeout`)
  6. Rate limiting (`@fastify/rate-limit`)
- **Why:** Absorbs 5-second location pings without hammering Postgres, handles sub-millisecond geo radius queries, and avoids adding a separate message broker. PostGIS adds heavy container/extension complexity with worse write throughput for 5s telemetry.
- **Risk:** Redis is volatile — a restart loses GEO positions and queued delayed jobs. *Mitigation:* Postgres remains the single source of truth for orders/offers/loads; a 5s worker sweeper re-enqueues un-dispatched `READY` orders and expires overdue `CREATED` offers directly from Postgres. Riders repopulate GEO on their next 5s ping (and we keep `last_lat`/`last_lng` on `riders` sampled every 30s).

## ADR-04: Queue Technology

- **Options:** BullMQ (Redis) · pg-boss (Postgres) · raw Redis Streams · in-memory `setTimeout`
- **Choice:** **BullMQ** backed by Redis 7.
- **Why:** Satisfies "dispatch is never inside the HTTP request" with proven at-least-once delivery, job deduplication via deterministic `jobId` (`dispatch:<orderId>` and `timeout:<offerId>`), exponential backoff retries when no rider is available, and native delayed jobs. Worker runs as a separate process consuming the queues.
- **Risk:** BullMQ uses Redis scripts and requires a dedicated Redis connection with `maxRetriesPerRequest: null`. *Mitigation:* configure a separate `ioredis` instance for BullMQ workers (never share the blocking connection with API `GET`/`SET`).

## ADR-05: 30-Second Offer Timeout Mechanism

- **Options:** BullMQ delayed job only · Postgres polling sweeper only · **Both (BullMQ delayed job + Postgres sweeper + lazy check on accept)**
- **Choice:** **Three-layer defense:**
  1. Primary: BullMQ delayed job (`delay: 30000`, `jobId: "timeout:" + offerId`) for crisp ~30s cascade.
  2. Safety net: Worker periodic sweeper every 5s queries `offers WHERE status='CREATED' AND expires_at <= NOW()` and expires them using the exact same transactional function.
  3. Authoritative guard: `POST /api/riders/:id/offers/:offerId/accept` always checks `offer.expires_at <= clock_timestamp()` inside the Postgres transaction.
- **Why:** A delayed job alone fails if Redis drops the job or lags; a sweeper alone adds 0–5s jitter. Combining them gives sub-second timeout accuracy **and** zero reliance on Redis clock/job survival for correctness.
- **Risk:** Duplicate expiry invocation (delayed job + sweeper + late accept). *Mitigation:* expiry function is strictly idempotent (`if offer.status !== 'CREATED' return noop`).

## ADR-06: Realtime Transport & Cross-Process Fan-Out

- **Options:** Server-Sent Events (SSE) · WebSocket (`ws` / Socket.IO) · HTTP polling
- **Choice:** **SSE** (`GET /api/orders/:id/track`) with **Redis Pub/Sub** for live fan-out and a **Redis Stream** (`MAXLEN ~ 100`, TTL 2h) for `Last-Event-ID` resume.
- **Why:** Tracking is strictly server -> customer unidirectional; SSE works over standard HTTP/1.1 & HTTP/2, plays nicely with reverse proxies (Caddy `flush_interval -1` + `X-Accel-Buffering: no`), natively supports `Last-Event-ID` reconnection, and is trivial for automated tests to consume with `fetch`/streaming readers.
- **Risk:** Reverse proxy buffering or idle timeouts dropping connections. *Mitigation:* send `: ping\n\n` every 15s, disable buffering headers (`X-Accel-Buffering: no`, `Cache-Control: no-cache, no-transform`), configure Caddy `flush_interval -1`.

## ADR-07: Auth & JWT Strategy

- **Options:** Opaque DB sessions · Stateless HS256 JWT (`jose`) · RS256 JWT with JWKS
- **Choice:** **Stateless HS256 JWT** via `jose` (`JWT_SECRET`, min 32 chars in prod, `24h` expiry). Claims: `{ sub: "<uuid>", role: "customer|restaurant|rider|admin", iss: "tomato-live", iat, exp }`.
- **Why:** Eval actors can be minted immediately in `POST /api/eval/actors` without extra session lookups, and every API request validates auth + role in microseconds with zero DB round-trip. Ownership checks compare `jwt.sub` against row owner columns (`order.customer_id`, `order.restaurant_id`, `order.assigned_rider_id`, `:id` param).
- **Risk:** No instant token revocation on compromise. *Mitigation:* acceptable for hackathon scope; `24h` expiry limits blast radius, and users are still checked against DB existence on mutations.

## ADR-08: ETA Calculation

- **Options:** External routing API (Google Maps/OSRM) · Straight-line Haversine + assumed city speed · ML model
- **Choice:** **Phase-aware Haversine distance with road-factor multiplier (1.3x) and constant urban speed (25 km/h), EMA-smoothed per order, clamped to sensible bounds.**
  - Before pickup (`PLACED`, `ACCEPTED`, `READY` with rider assigned): `rider -> restaurant` + remaining prep time (if not `READY`) + `restaurant -> customer`.
  - After pickup (`PICKED_UP`): `rider -> customer`.
  - Clamped to `[1, 120]` minutes (or `0` when `DELIVERED`, `null` when `CANCELLED` or no rider/no coords).
- **Why:** Zero external API keys/quotas/latency, deterministic for tests, monotonically decreases as rider approaches, and genuinely updates on every 5s ping.
- **Risk:** Straight-line ignores traffic/one-ways. *Mitigation:* 1.3x road detour factor approximates urban street distance; transparently documented in `LOCATION_AND_TRACKING_DESIGN.md`.

## ADR-09: API & Worker Process Model + Hosting

- **Options:** Single combined Node process · Separate `api` and `worker` containers built from one repo/image · Serverless Lambda + SQS
- **Choice:** **One repo, one Docker image, two processes** (`api`: `node dist/server.js`, `worker`: `node dist/worker.js`) deployed via **Docker Compose on a single AWS Free Tier EC2 instance** behind **Caddy** (automatic HTTPS via `<elastic-ip>.sslip.io` or custom domain). Also support `RUN_WORKER_IN_PROCESS=true` for quick single-process local debugging.
- **Why:** Clearly proves "dispatch worker is separate from HTTP API", shares all domain modules cleanly ("one deployable with clear modules"), avoids Lambda cold starts and SSE timeout limits (API Gateway/Lambda are hostile to long-lived SSE), and fits inside AWS Free Tier with zero cross-service networking surprises.
- **Risk:** Free-tier `t2.micro`/`t3.micro` has only 1 GiB RAM. *Mitigation:* add a 2 GiB swap file, tune Postgres `shared_buffers=128MB`, Redis `maxmemory 128mb`, and set Docker memory limits so nothing OOMs during the 300-order/100-rider eval burst.

## ADR-11: Contract and Lock-Order Consistency Resolution

- **Options:** Preserve conflicting wording in individual docs · Resolve each conflict toward the strictest automated-test/security contract and one global transaction lock order
- **Choice:** Apply these consistency rules throughout the code and docs:
  1. `GET /api/riders/:id/offers` returns exactly `{"offers":[{"offer_id":"...","order_id":"..."}]}` (no additive fields), since the test-hook response shape is explicit.
  2. `GET /api/orders/:id/track` allows only the order's customer and `admin`, following the stricter Stage 2 gate; omit restaurant/rider access even though earlier API docs allowed it.
  3. Every transaction locking multiple entities uses `orders -> riders (ascending UUID order) -> offers`. Cancellation first reads the active offer's rider ID without locking it, then locks the order, relevant rider(s), and finally the offer; re-validate all values after locks.
  4. `payment_events` are inserted only after a known order and matching amount have been confirmed, so rejected unknown-order/amount-mismatch events do not permanently consume an event ID; successful, ignored-type, and cancelled-order events remain uniquely recorded.
- **Why:** Exact hooks are brittle, narrower tracking authorization prevents unnecessary data exposure, and a single lock order avoids cancellation/dispatch deadlocks. Recording invalid payment data as consumed would make a corrected provider retry with the same event ID impossible.
- **Risk:** Restricting offers to the two required fields removes useful debugging metadata; operators can inspect Postgres or admin metrics. Provider retries for rejected payment events remain possible by design.

## ADR-10: AI Support LLM Provider

- **Options:** AWS Bedrock only · Gemini API only · Hardcoded rules only · **Provider interface (`bedrock` | `gemini` | `none`) with deterministic fallback**
- **Choice:** Thin `LLMProvider` adapter configured by `LLM_PROVIDER`:
  - `bedrock`: AWS SDK `@aws-sdk/client-bedrock-runtime` Converse API with tool use (default `amazon.nova-lite-v1:0` in `us-east-1`, authenticated via EC2 IAM Instance Profile — zero static secrets!).
  - `gemini`: Google AI Studio API (`GEMINI_API_KEY`, default `gemini-3.5-flash-lite`) with function calling.
  - `none` (and automatic fallback on timeout/error/rate-limit): deterministic rule-based synthesizer over the **exact same tool outputs**.
- **Why:** Rahul has AWS Free Tier (Bedrock) and a Gemini Pro consumer subscription (note: consumer subscription != API billing, so AI Studio free key may be needed). Provider abstraction + deterministic fallback guarantees M7 works reliably 100% of the time with grounded data.
- **Risk:** Bedrock model access may not be enabled in Rahul's account/region yet, or IAM call may time out. *Mitigation:* enable model access on Day 1; hard `LLM_TIMEOUT_MS=8000` with automatic fallback to deterministic response (tagged `mode: "fallback"` in response metadata).
