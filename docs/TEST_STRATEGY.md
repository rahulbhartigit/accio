# Test Strategy — Tomato Live

For Phase 11, follow the [Monaco setup](DISPATCH_ROADMAP.md#local-driving-times) and run `TEST_MONACO_OSRM=true npm test` with test services running. The default suite skips the optional graph test. The [benchmark report](PHASE11_BENCHMARK.md) distinguishes end-to-end delivery tests from first-pass capacity checks.

See the [verified dependency baseline](PROJECT_REVIEW.md#verified-locally). Run `npm ci`, `npm audit --omit=dev` and `npm audit` before the suite. Use the locked Vitest 5 and Vite 8 pair on Node 22.12+ in the 22 series.

Runner: **Vitest 5** (fast TypeScript native execution, parallel control, clean assertions).
Use `npm run test:services` to start dedicated PostgreSQL 16 and Redis 7 containers and apply migrations. Run `npm test`, then `npm run test:stop` to discard the fixtures. Vitest uses isolated URLs and disables live Gemini requests. The evaluator uses separate disposable services. See [evaluation commands](EVALUATION.md).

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
10. Remove an escalated order's delayed job and run the sweeper before and after its deadline. Two simultaneous sweeps must queue one retry. A real worker must issue the next offer in a new round.
11. Race cancellation against acceptance and test each possible ordering separately. Verify refund consistency, refusal of late accepts and preservation of the rider's other reservation.
12. Put 200 stale GEO entries ahead of the first available rider. Verify dispatch reaches that rider.

### 2.2 State Machine & Idempotency (`state-machine.test.ts`, `orders-payments.test.ts`)
- Exhaustive table test over all `6 x 6` `(from, to)` pairs verifying legal pass / illegal `409 INVALID_TRANSITION`.
- `PLACED -> ACCEPTED` before payment -> `409 PAYMENT_REQUIRED`.
- Customer cancel `READY` order: passes when unassigned, `409` once rider assigned; restaurant cancel `READY` with pending offer releases rider `active_load`.
- `DELIVERED` decrements rider `active_load` back to `0`.
- **Idempotency-Key:**
  - Same key + same body (sequential) -> exact same `order.id`, only 1 row in DB.
  - Same key + same body (**20 concurrent requests**) -> all return the exact same `order.id`, only 1 row in DB.
  - Same key + different body -> `409 IDEMPOTENCY_CONFLICT`.
  - Missing header -> `400 MISSING_IDEMPOTENCY_KEY`.
  - Race two payloads across 20 requests after expiry. Exactly one renewal wins and the previous order remains available.
  - Prune expired keys and verify that live replay responses and previous orders survive.

### 2.3 Payment Webhook (`orders-payments.test.ts`)
- Race payment retries with cancellation and with distinct event IDs. The first successful event retains its provider ID. Both tables agree on the refund.
- Upgrade the previous schema with a mismatched refund and verify the repair leaves unrelated rows unchanged in `recovery-migration.test.ts`.
- Valid HMAC over exact raw bytes (including pretty-printed whitespace / reordered keys!) -> `200`, `payment_status = 'SUCCEEDED'`.
- Wrong secret -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Tampered 1 byte in body -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Missing/malformed `X-Signature` -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Timestamp 301s old -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Timestamp 301s in future -> `401 INVALID_WEBHOOK_SIGNATURE`.
- Replayed event `id` (fresh valid signature!) -> `200 { status: "duplicate" }`, no duplicate side effects.
- Amount mismatch (`amount: 1` when `order.total === 45000`) -> `400 PAYMENT_AMOUNT_MISMATCH`, remains `PENDING`.
- Unknown `order_id` -> `404 NOT_FOUND`.

### 2.4 Location & SSE Tracking (`locations-tracking.test.ts`)
- Invalid lat (`91`) / lng (`181`) -> `400`. Rider A posting to rider B's `:id` -> `403`.
- Open SSE stream with customer JWT -> receives `snapshot`; unauthorized customer -> `403`.
- Trigger `status` change + 3 rider `location` pings moving toward restaurant/customer -> SSE stream receives `status` and `location` events with finite numeric `eta_minutes` in `[1, 120]`, trending downward.
- Reconnect with `Last-Event-ID`, verify every missed location in order exactly once, then receive the live delivery status. An idle stream must send a `: ping` comment.
- Verify headers: `content-type: text/event-stream`, `x-accel-buffering: no`.

### 2.5 AI Support & Bonus Rate Limiter
- `llm-provider.test.ts` exercises function selection, untrusted responses, timeout, quota, network and JSON failures.
- `skeleton.test.ts` verifies the generated authentication requirements, header parameters, error schema, webhook body, stream response and admin output.
- `support-rate-limit.test.ts`: grounded status, delay reason `NO_RIDER_AVAILABLE`, unknown order refuses to invent status, cross-customer `403`, prompt injection ignored, `LLM_PROVIDER=none` fallback works (`mode: "fallback"`).
- `eval.integration.test.ts`: returns `404` when `ENABLE_EVAL_ENDPOINTS=false`; exact response shape when `true`.
- `rate-limit.integration.test.ts`: burst over limit on `/api/support/ask` returns `429 RATE_LIMITED` + `Retry-After` + `X-RateLimit-*` headers; `/api/payments/webhook` is exempt. Actor creation is independently limited to 30 requests per source IP per minute.

## 3. Simulator Design — G2 (`scripts/simulator.ts`)

Use an isolated target with `ENABLE_EVAL_ENDPOINTS=true` and rate limiting enabled. The CLI defaults to 200 orders, 100 riders, 5 restaurants, 50 customers, capacity 2, and a 120-second order submission window. Use `--orders 300` for the evaluation workload. The signing key comes from `--webhook-secret`, the exported `PAYMENT_WEBHOOK_SECRET`, or the evaluation default.

1. Seed synthetic actors near the test coordinates. The simulator skips offers for orders outside the run and flags them in the summary. Allow riders from earlier runs to go offline before starting.
2. Stagger the first GPS ping and offer poll across riders. Each rider sends GPS updates every 5 seconds and checks offers every 1.5 seconds. A slow request delays its own loop without causing a burst of missed ticks.
3. Create, pay, accept and mark orders ready over `--duration-sec`. Each rider accepts offers independently of GPS updates and serves accepted trips in order. One trip uses three GPS ticks for pickup, halfway and dropoff. This compresses travel time to exercise live tracking under load.
4. Track the first order over SSE. Its dropoff is about 1.7 km from the test center. Check for a snapshot, numeric location ETAs within 1–120 minutes, at least two non-increasing customer-leg ETAs with a net decrease, and a delivered status.
5. Allow up to `--drain-sec 75` after submission for delivery and offer expiry. For low rider counts, increase this allowance to cover queued deliveries.
6. Optionally export the matching `DATABASE_URL` and use `--verify-db`. Every two seconds a read-only query checks the recorded rider load against pending reservations plus assigned active orders. The final check requires zero remaining load and one matching accepted offer per delivered order.

### Interpreting results

- `assignment_latency_ms` reports client-observed time from sending READY to receiving the successful rider acceptance. Percentiles are null without samples.
- `unassigned_orders` counts ready orders awaiting assignment. `undelivered_orders` counts created orders that never reached delivery. Compare `requested_orders` with `created_orders` for creation failures.
- `rate_limited_count` counts HTTP 429s separately from other errors. `failures_by_step` identifies the failing operation, including errors that later recovered.
- Exit code 0 requires all requested deliveries, a passing tracking sample, no request errors, no foreign offers or invariant violations, and a passing database check if enabled. Database sampling cannot rule out transient violations between snapshots. Run the separate concurrency tests as well.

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

## Shortage regression

Run `npm test -- tests/unit/dispatch-fallback.test.ts tests/integration/dispatch-race.test.ts` with the isolated test services. The unit cases use barriers to test independent starts, overlapping searches, radius changes, longitude wraparound and failure handling. The database test holds the first order lock and verifies only a distant retry can commit until release. A second test replays batches, checks a single delay, incentive, published event and retry job per order, then introduces new capacity and checks the oldest eligible order wins.

Run `npm run benchmark:shortage` separately from load generators and the test suite. The [benchmark notes](SHORTAGE_BENCHMARK.md) explain the measured interval, workload and comparison order. Timing is reported separately from correctness so developer-machine load cannot make a unit test fail.
