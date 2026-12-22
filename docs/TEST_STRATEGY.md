# Test Strategy — Tomato Live

Runner: **Vitest** (fast TypeScript native execution, parallel control, clean assertions).  
Integration tests run against **real PostgreSQL 16 + Redis 7** (local Docker Compose or CI service containers) — never mocked DB/Redis for dispatch, idempotency, or webhook tests!

## 1. Test Pyramid Mapped to Rubric

| Layer | Directory | Count (Target) | What It Proves (Rubric Points) |
|---|---|---:|---|
| Unit | `tests/unit/` | ~25 tests | State transition matrix (15), ETA formula/bounds/smoothing (15), HMAC signature parser/verifier (10), delay-reason classifier rules (10) |
| Integration | `tests/integration/` | ~35 tests | Auth/roles/errors/OpenAPI (10), idempotency burst (15), Redis GEO + 60s offline (10), **dispatch races G1** (20), SSE live + `Last-Event-ID` (15), payment webhook forged/replayed/stale (10), AI support grounding + fallback (10), eval flag hook, rate limiter bonus (+30) |
| Load / Race Simulator | `scripts/simulator.ts` | 1 script (G2) | 200 orders + 100 moving riders (configurable `--orders 300 --riders 100 --duration-sec 120` to mirror exact grading workload!) |
| Post-Deploy Smoke | `scripts/smoke.sh` | 1 script | Live HTTPS URL verification in Stage 5 (all hooks, `/docs`, webhook secret `whsec_aiopen_r2_test`, SSE ping) |

## 2. Critical Integration Test Scenarios

### 2.1 Dispatch Races — G1 (`tests/integration/dispatch-race.integration.test.ts`)
1. **300 concurrent `READY` orders / 100 riders (`capacity = 2`):**
   - Seed via `POST /api/eval/actors` (or direct helper), position all 100 riders near restaurant cluster, fire 300 orders -> webhook paid -> `ACCEPTED` -> `READY` concurrently (`Promise.all`).
   - Run 4 concurrent BullMQ worker instances (amplifies contention!).
   - Riders poll `GET /api/riders/:id/offers` and immediately call `accept`.
   - **Hard Assertions:**
     - `SELECT COUNT(*) FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1) t` === **`0`**
     - `SELECT COUNT(*) FROM (SELECT order_id FROM offers WHERE status = 'CREATED' GROUP BY order_id HAVING COUNT(*) > 1) t` === **`0`**
     - `SELECT COUNT(*) FROM riders WHERE active_load > capacity OR active_load < 0` === **`0`**
     - Reconciled load check: for every rider, `active_load === count(CREATED offers) + count(assigned READY/PICKED_UP orders)` === **`true`**
     - Every order is either `assigned_rider_id IS NOT NULL` (`ASSIGNED`) or `dispatch_state IN ('SEARCHING', 'OFFERED', 'ESCALATED')` — zero stuck/orphaned orders.
2. **Two workers racing on the exact same order:** invoke `processDispatchJob(orderId)` 5 times in parallel via `Promise.all` -> assert exactly **1** `CREATED` offer exists and rider `active_load === 1`.
3. **Two orders racing on the last capacity slot (`capacity = 1`):** 1 rider, 5 simultaneous `READY` orders -> assert exactly **1** `CREATED` offer for that rider; remaining 4 orders sit cleanly in `SEARCHING` retry state.
4. **Accept vs Expiry collision:** create offer with `expires_at` 100ms in future; fire `acceptOffer()` and `expireOffer()` simultaneously with `Promise.allSettled` -> assert **either** (`ACCEPTED` + `active_load === 1` + `order.assigned_rider_id === riderId`) **or** (`EXPIRED` + `active_load === 0` + `order.assigned_rider_id === null`). Never mixed/corrupted!
5. **Late accept after timeout (delayed job suppressed):** backdate `offers.expires_at` to `NOW() - interval '2 seconds'` while status is still `CREATED`. Call `POST /api/riders/:id/offers/:offerId/accept` -> assert HTTP **`409`**, `error.code === "OFFER_EXPIRED"`, DB offer status is now **`EXPIRED`**, `riders.active_load` decremented to **`0`**, `order.assigned_rider_id === null`, and a new offer is dispatched to rider 2!
6. **Duplicate accept (idempotent retry):** accept valid offer twice -> both return **`200`**, `active_load` stays **`1`**.
7. **Timeout cascade (use short `OFFER_TTL_SECONDS=1` in test):** rider 1 ignores offer -> after ~1.5s offer 1 is `EXPIRED`, rider 2 receives offer 2 -> rider 2 accepts -> order assigned to rider 2.
8. **Offline rider exclusion:** seed rider A with `last_seen` 61s ago and rider B 5s ago (B farther than A) -> dispatch picks **B**, never A.
9. **Wrong rider accept / already assigned:** rider B calls accept on rider A's offer -> `403 FORBIDDEN`.

### 2.2 State Machine & Idempotency (`state-machine.test.ts`, `idempotency.test.ts`)
- Exhaustive table test over all `6 x 6` `(from, to)` pairs verifying legal pass / illegal `409 INVALID_TRANSITION`.
- `PLACED -> ACCEPTED` before payment -> `409 PAYMENT_REQUIRED`.
- Customer cancel `READY` order: passes when unassigned, `409` once rider assigned; restaurant cancel `READY` with pending offer releases rider `active_load`.
- `DELIVERED` decrements rider `active_load` back to `0`.
- **Idempotency-Key:**
  - Same key + same body (sequential) -> exact same `order.id`, only 1 row in DB.
  - Same key + same body (**20 concurrent requests**) -> all return the exact same `order.id`, only 1 row in DB.
  - Same key + different body -> `409 IDEMPOTENCY_CONFLICT`.
  - Missing header -> `400 MISSING_IDEMPOTENCY_KEY`.

### 2.3 Payment Webhook (`payments.integration.test.ts`)
- Valid HMAC over exact raw bytes (including pretty-printed whitespace / reordered keys!) -> `200`, `payment_status = 'SUCCEEDED'`.
- Wrong secret -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Tampered 1 byte in body -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Missing/malformed `X-Signature` -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Timestamp 301s old -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Timestamp 301s in future -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Replayed event `id` (fresh valid signature!) -> `200 { status: "duplicate" }`, no duplicate side effects.
- Amount mismatch (`amount: 1` when `order.total === 45000`) -> `400 PAYMENT_AMOUNT_MISMATCH`, remains `PENDING`.
- Unknown `order_id` -> `404 NOT_FOUND`.

### 2.4 Location & SSE Tracking (`locations.integration.test.ts`, `tracking-sse.integration.test.ts`)
- Invalid lat (`91`) / lng (`181`) -> `400`. Rider A posting to rider B's `:id` -> `403`.
- Open SSE stream with customer JWT -> receives `snapshot`; unauthorized customer -> `403`.
- Trigger `status` change + 3 rider `location` pings moving toward restaurant/customer -> SSE stream receives `status` and `location` events with finite numeric `eta_minutes` in `[1, 120]`, trending downward.
- Disconnect and reconnect with `Last-Event-ID` -> missed events replayed with zero duplicates.
- Verify headers: `content-type: text/event-stream`, `x-accel-buffering: no`.

### 2.5 AI Support & Bonus Rate Limiter
- `support-ai.test.ts`: grounded status, delay reason `NO_RIDER_AVAILABLE`, unknown order refuses to invent status, cross-customer `403`, prompt injection ignored, `LLM_PROVIDER=none` fallback works (`mode: "fallback"`).
- `eval.integration.test.ts`: returns `404` when `ENABLE_EVAL_ENDPOINTS=false`; exact response shape when `true`.
- `rate-limit.integration.test.ts`: burst over limit on `/api/support/ask` returns `429 RATE_LIMITED` + `Retry-After` + `X-RateLimit-*` headers; `/api/payments/webhook` and `/api/eval/*` are exempt.

## 3. Simulator Design — G2 (`scripts/simulator.ts`)

CLI flags: `--base-url <url>` `--orders 200` `--riders 100` `--restaurants 5` `--customers 50` `--rider-capacity 2` `--duration-sec 120` `--webhook-secret whsec_aiopen_r2_test`.

1. Calls `POST /api/eval/actors` to spawn actors centered on a city point (e.g. `{ lat: 28.6139, lng: 77.2090 }`).
2. Starts a 5s loop per rider moving them along a vector toward their pickup/dropoff (or random walk when idle), calling `POST /api/riders/:id/location`.
3. Every 1.5s, riders poll `GET /api/riders/:id/offers` and accept offers (optionally 10% ignore rate to exercise 30s timeout cascade!).
4. Schedules `orders` staggered across `duration-sec`:
   - `POST /api/orders` (unique `Idempotency-Key`)
   - Signed `POST /api/payments/webhook` (`HMAC-SHA256` with `--webhook-secret`)
   - `POST /api/orders/:id/status` -> `ACCEPTED` -> `READY`
   - Once assigned, rider transitions `PICKED_UP` -> moves to customer -> `DELIVERED`.
5. **Summary metrics printed at end (exit code 1 on ANY invariant violation!):**
   - Total orders created / paid / assigned / delivered / still searching
   - Assignment latency (`ready_at -> assigned_at`): **p50, p95, p99, max** (ms)
   - **Double-assignment count** (must be **`0`**)
   - **Capacity violation count** (must be **`0`**)
   - Duplicate/429 error count (must be **`0`** at normal sim pacing)
   - Sample SSE tracking events received + ETA monotonicity check

## 4. Post-Deploy Smoke Script (`scripts/smoke.sh`)

Run against `https://<live-url>` in Stage 5:
1. `GET /health` -> `200`, `GET /ready` -> `200` (`postgres: up`, `redis: up`).
2. `GET /docs` -> `200`, `GET /docs/json` -> valid OpenAPI JSON with required paths.
3. `POST /api/eval/actors` -> `201` with exact keys (`riders`, `restaurants`, `customers`).
4. `POST /api/orders` twice with same `Idempotency-Key` -> same `id`, `status: PLACED`, `total` present.
5. `POST /api/orders/:id/status` (`ACCEPTED`) pre-payment -> `409 PAYMENT_REQUIRED`.
6. Forged `POST /api/payments/webhook` -> `401`.
7. Valid HMAC webhook using `whsec_aiopen_r2_test` -> `200`; replay same `id` -> `200 duplicate`.
8. `ACCEPTED` -> `READY` -> wait up to 8s -> `GET /api/riders/:id/offers` returns `{offer_id, order_id}` -> accept -> `200`.
9. Open `GET /api/orders/:id/track` (short curl `-N --max-time 6`), send 1 rider ping, confirm `location` event with numeric `eta_minutes` arrives live through Caddy TLS!
10. `PICKED_UP` -> `DELIVERED`.
11. `POST /api/support/ask` -> grounded `200` answer.
12. Quick burst against `/api/support/ask` to confirm `429` rate limit bonus live (optional flag `--check-rate-limit`).
