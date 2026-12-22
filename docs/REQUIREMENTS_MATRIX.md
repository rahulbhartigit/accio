# Requirements Traceability Matrix — Tomato Live

Canonical mapping of every brief requirement, test hook, required endpoint, walkthrough question, and evaluation rubric item.

**Priority legend:** `P0` mandatory · `P1` good-to-have · `P2` bonus  
**Status legend:** `PLANNED` (Stage 1 complete; Stage 2 not started)

## 1. Core Requirements (M1–M7), Good-to-Have (G1–G2), Bonus

| ID | Requirement | Points | Module | Endpoint(s) | Test that proves it | Priority | Status |
|---|---|---:|---|---|---|---|---|
| M1 | Auth & roles (`customer`, `restaurant`, `rider`, `admin` via JWT), input validation, one consistent error format, OpenAPI at `/docs` | 10 | `auth`, `common` | `/api/auth/register`, `/api/auth/login`, `/docs`, `/docs/json`, all `/api/*` | `auth.integration.test.ts`: 401 missing/invalid token, 403 wrong role/ownership, 400 Zod validation matches error envelope, `/docs/json` returns valid OpenAPI 3.x | P0 | PLANNED |
| M2 | Order state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, cancellation rules), idempotent order creation (`Idempotency-Key`) | 15 | `orders` | `POST /api/orders`, `POST /api/orders/:id/status`, `GET /api/orders/:id` | `state-machine.test.ts` + `idempotency.test.ts`: all legal transitions pass, illegal transitions return `409 INVALID_TRANSITION`, same key + same body returns same order ID (including concurrent burst), same key + different body returns `409 IDEMPOTENCY_CONFLICT` | P0 | PLANNED |
| M3 | High-frequency rider location pings (every 5s) stored efficiently (Redis GEO); silent >60s goes offline | 10 | `locations` | `POST /api/riders/:id/location` | `locations.integration.test.ts`: ping updates Redis GEO + `last_seen` ZSET, nearest query excludes silent >60s riders, wrong rider token gets 403, invalid lat/lng gets 400 | P0 | PLANNED |
| M4 | Async dispatch when order is `READY`: offer to nearest available rider in radius, 30s timeout cascades to next rider, zero double assignment, never exceed `capacity` | 20 | `dispatch` | `POST /api/orders/:id/status` (trigger), `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept` | `dispatch-race.integration.test.ts` + `simulator.ts`: 300 concurrent `READY` orders / 100 riders (cap 2) -> 0 orders with >1 rider, 0 riders with `active_load > capacity`, 30s timeout cascades, late accept returns `409 OFFER_EXPIRED` | P0 | PLANNED |
| M5 | Live tracking via SSE with real-time rider location, order status updates, and updating ETA | 15 | `tracking`, `locations` | `GET /api/orders/:id/track` | `tracking-sse.integration.test.ts`: initial `snapshot`, live `status` and `location` events with monotonic numeric ETA (never negative/NaN), `Last-Event-ID` resume, 403 for other customer's order, `: ping` heartbeat | P0 | PLANNED |
| M6 | Payment webhook signature verification (`HMAC-SHA256`), replay protection, idempotency, accept blocked until payment succeeds | 10 | `payments`, `orders` | `POST /api/payments/webhook`, `POST /api/orders/:id/status` | `payments.integration.test.ts`: valid signature succeeds & sets `payment_status=SUCCEEDED`, forged signature -> 401, stale timestamp -> 401, replayed event ID -> 200 duplicate no-op, amount mismatch -> 400/422, accept before payment -> `409 PAYMENT_REQUIRED` | P0 | PLANNED |
| M7 | AI support `POST /api/support/ask` grounded via tool calls (never invents status) + delay-reason classification for ops | 10 | `support-ai` | `POST /api/support/ask`, `GET /api/admin/orders/:id/delays` | `support-ai.test.ts`: unknown order refuses to invent status, real order matches DB status/ETA, prompt injection ignored, LLM disabled uses deterministic fallback, delay reasons classified into fixed enum | P0 | PLANNED |
| G1 | Integration tests for dispatch races | 10 (eng) | `dispatch` | N/A (`tests/integration/`) | `dispatch-race.integration.test.ts` runs against real Postgres + Redis in CI/local and passes deterministically | P1 | PLANNED |
| G2 | Simulator script: 200 orders + 100 moving riders (extensible to 300 orders / 2 min for eval scale) | 10 (eng) | `eval` (client) | Uses `/api/eval/actors`, `/api/orders`, `/api/payments/webhook`, `/api/orders/:id/status`, `/api/riders/:id/location`, `/api/riders/:id/offers`, `/api/riders/:id/offers/:offerId/accept` | `scripts/simulator.ts` outputs p50/p95/p99 assignment latency, double-assignment count (0), capacity violations (0), completed deliveries | P1 | PLANNED |
| B1 | **Bonus (Selected):** Distributed Redis-backed rate limiting with `429` + `Retry-After` + `X-RateLimit-*` headers | +30 (any) | `common` | Global Fastify plugin (with exemptions for `/health`, `/api/payments/webhook`, `/api/eval/*`) | `rate-limit.integration.test.ts`: burst past threshold returns `429 RATE_LIMITED` with `Retry-After`; simulator & eval routes not throttled | P2 | PLANNED |
| B2 | Bonus (Deferred): Surge-aware assignment (fee/score multiplier by demand/supply ratio in radius) | +30 (any) | `dispatch` | `GET /api/admin/metrics/dispatch` | Not in primary commit; documented in `ROADMAP.md` as stretch | P2 | DEFERRED |
| B3 | Bonus (Deferred): Order batching (2 orders on one route to one rider) | +30 (any) | `dispatch` | N/A | Not in primary commit; high risk to M4 invariants; see `ROADMAP.md` | P2 | DEFERRED |

## 2. Exact Test Hooks & Contract Anchors (Verbatim from Brief)

| ID | Brief Requirement (Exact) | Points | Module | Endpoint / Config | Test that proves it | Priority | Status |
|---|---|---:|---|---|---|---|---|
| H1 | `POST /api/eval/actors` with `{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}` returns `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}` enabled by env flag | Critical (unblocks all eval tests) | `eval` | `POST /api/eval/actors`, `ENABLE_EVAL_ENDPOINTS=true` | `eval.integration.test.ts`: returns 404 when flag is `false`; exact JSON shape when `true`; seeded riders positioned near `near.{lat,lng}` and immediately online in Redis GEO | P0 | PLANNED |
| H2 | `GET /api/riders/:id/offers` returns `{"offers": [{"offer_id", "order_id"}]}` for that rider | 20 | `dispatch` | `GET /api/riders/:id/offers` | `dispatch-race.integration.test.ts`: returns active (`CREATED`) offers with exactly `offer_id` and `order_id` keys | P0 | PLANNED |
| H3 | Payment webhook at `POST /api/payments/webhook`, body `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`, header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, secret `whsec_aiopen_r2_test` | 10 | `payments` | `POST /api/payments/webhook`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` | `payments.integration.test.ts` + `scripts/smoke.sh` against live URL | P0 | PLANNED |
| H4 | Order JSON includes `id`, `status`, and `total` | 15 | `orders` | `POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status` | Schema assertion in `orders.integration.test.ts` and `smoke.sh` | P0 | PLANNED |
| H5 | Public GitHub repo created **after** brief unlocks | 10 (eng) | repo | GitHub | Manual check before submission | P0 | PLANNED |
| H6 | OpenAPI docs at `/docs` | 10 (eng) | `common` | `GET /docs`, `GET /docs/json` | `smoke.sh`: HTTP 200 on `/docs` and valid OpenAPI JSON at `/docs/json` | P0 | PLANNED |

## 3. Required Endpoints

| ID | Endpoint | Module | Auth / Role | Covered By | Priority | Status |
|---|---|---|---|---|---|---|
| E1 | `POST /api/orders` (`Idempotency-Key` header) | `orders` | `customer` | M2, H4 | P0 | PLANNED |
| E2 | `POST /api/orders/:id/status` | `orders` | `restaurant`, `rider`, `customer`, `admin` (per transition) | M2, M4, M6 | P0 | PLANNED |
| E3 | `POST /api/riders/:id/location` | `locations` | `rider` (own `:id`) / `admin` | M3 | P0 | PLANNED |
| E4 | `POST /api/riders/:id/offers/:offerId/accept` | `dispatch` | `rider` (own `:id`) | M4 | P0 | PLANNED |
| E5 | `GET /api/orders/:id` | `orders` | `customer` (own), `restaurant` (own), `rider` (assigned), `admin` | M1, M2, H4 | P0 | PLANNED |
| E6 | `GET /api/orders/:id/track` (SSE) | `tracking` | `customer` (own), `admin` (Stage 2 strict gate) | M5 | P0 | PLANNED |
| E7 | `POST /api/eval/actors` | `eval` | Public when `ENABLE_EVAL_ENDPOINTS=true`, else `404` | H1 | P0 | PLANNED |
| E8 | `GET /api/riders/:id/offers` | `dispatch` | `rider` (own `:id`) / `admin` | H2, M4 | P0 | PLANNED |
| E9 | `POST /api/payments/webhook` | `payments` | HMAC-SHA256 `X-Signature` | H3, M6 | P0 | PLANNED |
| E10 | `POST /api/support/ask` | `support-ai` | `customer` (own orders), `admin` (any) | M7 | P0 | PLANNED |
| E11 | `GET /docs` & `GET /docs/json` | `common` | Public | H6 | P0 | PLANNED |
| E12 | `GET /health` & `GET /ready` | `common` | Public | Deployment | P0 | PLANNED |

## 4. Walkthrough Questions

| ID | Walkthrough Question | Where Answered | Core Proof Point | Priority | Status |
|---|---|---|---|---|---|
| W1 | How do you prevent double assignment? | `docs/DISPATCH_DESIGN.md` §9 | Lock ordering (`orders -> riders -> offers`) in Postgres tx + partial unique indexes (`uq_offers_one_active_per_order`, `uq_offers_one_accepted_per_order`) + single `orders.assigned_rider_id` + `CHECK (active_load <= capacity)` | P0 | PLANNED |
| W2 | What happens when a rider accepts after the timeout? | `docs/DISPATCH_DESIGN.md` §9 | Accept handler checks `offer.expires_at <= clock_timestamp()` inside tx; commits `CREATED -> EXPIRED`, decrements `active_load`, enqueues next dispatch, returns `409 OFFER_EXPIRED` (never assigns, never relies solely on delayed job) | P0 | PLANNED |
| W3 | How do location writes scale? | `docs/LOCATION_AND_TRACKING_DESIGN.md` §2 | Hot path writes only to Redis (single pipeline: `GEOADD` + `ZADD` + `HSET`), zero sync Postgres writes per ping; history sampled every 30s/async batch; back-of-envelope math for 100 -> 10k -> 50k riders | P0 | PLANNED |

## 5. Evaluation Rubric Coverage

| Area | Points | Primary Docs | Verification Artifact |
|---|---:|---|---|
| API design and auth | 10 | `API_CONTRACT.md`, `PAYMENTS_AND_SECURITY.md` | `auth.integration.test.ts`, `/docs` |
| State machine and idempotency | 15 | `STATE_MACHINE.md`, `DATA_MODEL.md` | `state-machine.test.ts`, `idempotency.test.ts` |
| Location store | 10 | `LOCATION_AND_TRACKING_DESIGN.md` | `locations.integration.test.ts` |
| Dispatch under concurrency | 20 | `DISPATCH_DESIGN.md`, `DATA_MODEL.md` | `dispatch-race.integration.test.ts`, `scripts/simulator.ts` |
| Realtime tracking and ETA | 15 | `LOCATION_AND_TRACKING_DESIGN.md`, `API_CONTRACT.md` | `tracking-sse.integration.test.ts` |
| Payment webhook | 10 | `PAYMENTS_AND_SECURITY.md` | `payments.integration.test.ts` |
| AI support | 10 | `AI_SUPPORT_DESIGN.md` | `support-ai.test.ts` |
| Engineering | 10 | `TEST_STRATEGY.md`, `DEPLOYMENT_PLAN.md`, `ROADMAP.md` | Live AWS URL, public repo, README, tests, simulator |
| Bonus | +30 | `ROADMAP.md`, `PAYMENTS_AND_SECURITY.md` | `rate-limit.integration.test.ts` (live `429` headers) |
| **Total** | **100 (+30)** | | |
