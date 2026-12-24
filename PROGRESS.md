# Tomato Live milestones

Phase 14 adds the [Postman collection](postman/Tomato-Live.postman_collection.json), [evaluator walkthrough](docs/EVALUATION.md#postman-walkthrough) and [architecture diagrams](docs/ARCHITECTURE.md). Three local Newman iterations passed all 100 assertions across 58 requests, including inbox retries. Counts vary with asynchronous dispatch.

Phases 12–13 (`2126004`) cover [submission compatibility](docs/EVALUATION.md). The [production deployment](README.md#production-demo) runs separately from the judge API. [Operations](docs/OPERATIONS.md) covers monitoring and daily restore checks. The milestones below record historical results.

Phase 11 committed as `4215c0a`. The [shortage fix](docs/SHORTAGE_BENCHMARK.md) reduced median first-pass time for 1,000 orders and 100 riders from 16.208 s to 3.179 s across three pairs. All 200 slots filled and 800 orders received retry deadlines in each run.

Phase 11 adds rider SSE inboxes, adaptive matching windows, locally hosted road routing and overload benchmarks. [Measurements against Phase 10](docs/PHASE11_BENCHMARK.md) cover steady and burst traffic and first-pass reservations up to 10,000 orders. All 152 tests passed with the optional Monaco graph.

Phase 10 committed as `4c57ffd`. The [post-phase review](docs/PROJECT_REVIEW.md) records zero npm audit findings after dependency upgrades, 145 passing tests and remaining deployment work.

Phase 6 adds [weighted allocation](docs/DISPATCH_ROADMAP.md), migration 004, scoring and dispatch race tests, and a [paired benchmark](docs/DISPATCH_BENCHMARK.md). Phase 7 adds atomic GPS validation, H3 search, OSRM estimates, combined-trip limits and a [paired benchmark](docs/PHASE7_BENCHMARK.md). Phase 8 adds migration 005, durable dispatch events, dropout handling and GPS recovery. See [recovery results](docs/PHASE8_BENCHMARK.md). Phase 9 adds migration 006, min-cost matching, preparation previews, shortage estimates and simulated points. See [Phase 9 results](docs/PHASE9_BENCHMARK.md).

Phase 10 adds the admin dashboard, H3 supply and demand, decision inspection, invariant alerts and optional city and zone queues. See the [load and recovery comparison](docs/PHASE10_BENCHMARK.md) and the Phase 10 operations cases in `tests/integration/dispatch-race.test.ts`.

Status values: `not started` · `in progress` · `done` · `blocked`. Evidence is a commit hash or named test/command.

| ID | Status | Evidence / Notes |
|---|---|---|
| M0 Skeleton | done | `npm run lint`, `npm run typecheck`, `npm test` (4 integration tests), `npm run smoke`; Docker Postgres/Redis/API healthy. |
| M1 Auth, roles, validation, eval hook | done | Register/login, scrypt hashes, HS256 JWTs, role guards, `POST /api/eval/actors` flag-gated (`404` when off, exact JSON + Redis GEO seeding when on). Verified in `auth.test.ts` & `eval.test.ts`. |
| M2 Orders, state machine, idempotency | done | `state-machine.ts` (`6x6` transition matrix, payment guard, cancel rules), transactional `Idempotency-Key` (20 concurrent burst), canonical order JSON (`id`, `status`, `total`). Verified in `state-machine.test.ts` & `orders-payments.test.ts`. |
| M3 Payments | done | Encapsulated raw-body plugin, constant-time HMAC-SHA256 `X-Signature`, skew guard, `payment_events` replay guard, amount mismatch check before consuming event ID. Verified in `signature.test.ts` & `orders-payments.test.ts`. |
| M4 Locations | done | Single Redis pipeline (`GEOADD`/`ZADD`/`HSET`), 60s lazy offline exclusion, active orders cache, sampled history queue + flusher, ETA calculation (`[1, 120]`, EMA smoothing, monotonic guard). Verified in `eta.test.ts` & `locations-tracking.test.ts`. |
| M5 Dispatch | done | BullMQ `dispatch-order` + `offer-timeout`, 5s sweeper, canonical lock order `orders -> riders -> offers` + `SKIP LOCKED`, reserve at offer, authoritative DB-clock late accept (`409 OFFER_EXPIRED`), exact `GET /api/riders/:id/offers` shape, `worker.ts` entrypoint. Verified in `dispatch-race.test.ts`. |
| M6 Realtime tracking and ETA | done | Redis Stream (`XADD`) + multiplexed Pub/Sub hub, `GET /api/orders/:id/track` SSE with `snapshot`, `Last-Event-ID` resume, 15s `: ping`, customer-owner/admin only. Verified in `locations-tracking.test.ts`. |
| M7 AI support | done | Read-only grounded tools with defense-in-depth auth, deterministic delay classifier (`delay_classifications`), `LLMProvider` (`none`/`gemini`/`bedrock` fallback + grounding guard), `POST /api/support/ask`, `GET /api/admin/orders/:id/delays`, `GET /api/admin/metrics/dispatch`. Verified in `delay-classifier.test.ts` & `support-rate-limit.test.ts`. |
| G1 Dispatch race tests | done | `dispatch-race.test.ts`: 5 workers/order, capacity=1 burst, accept vs expire collision, late accept expiry commit, timeout cascade, 300 orders / 100 riders (200/200 assigned, 0 double assignments, 0 capacity violations). |
| G2 Simulator | done | `scripts/simulator.ts` (configurable orders/riders/duration/webhook secret; prints p50/p95/p99 latency, double assignments, capacity violations, rate-limit count). |
| B1 Rate limiting bonus | done | Redis-backed `@fastify/rate-limit` with verified-JWT key generation, exemptions for `/health`, `/ready`, `/docs*`, `/api/payments/webhook`, `/api/eval/*`, and `429 RATE_LIMITED` + `Retry-After` envelope. Verified in `support-rate-limit.test.ts`. |
| M10 Documentation / hardening | done | Updated `README.md`, `.env.example`, `docker-compose.yml` (adds `worker`), `scripts/smoke.sh` (full flow mode), fixed Fastify 5 `setErrorHandler` registration order so all routes return the exact error envelope. |

## Review follow-up

- Phase 1 complete. Local and Compose configuration use the same Gemini model default. Evaluation endpoints are opt-in. Local credentials and agent directories are excluded from Git and Docker builds.
- Phase 2 complete. Dispatch expands beyond full riders, bounds contention retries, and decides expiry after lock waits. Tracking recovers missing assignments, caches idle riders, and protects terminal locations and ETAs.
- Verification passed with 49 tests across 11 files, including the 300-order race. Typecheck, lint, build, Compose probes and a separate end-to-end smoke run with deterministic support passed.
- Phase 3 complete. The simulator sends GPS updates every 5 seconds and polls offers every 1.5 seconds. Failed requests, incomplete deliveries, invalid tracking samples and failed invariant checks produce a nonzero exit.
- The 300-order local run used 100 riders, capacity 2, a 120-second submission window, normal rate limits and `--verify-db`. All 300 orders were delivered with zero 429s, other errors, double assignments or capacity violations. PostgreSQL confirmed 300 deliveries and zero load mismatches across 73 samples. Final rider load was zero.
- Client-observed assignment latency was 766 ms p50, 1,488 ms p95, 1,513 ms p99 and 1,520 ms maximum. The sampled SSE stream received three locations and the dropoff ETA fell from 2.9 to 1 minute.
- Lint, typecheck, build and 59 tests in 13 files passed. A separate run with a deliberately low GPS limit returned exit code 1 and reported `location:429`.
- Phase 4 complete. Restaurant signup requires pickup coordinates. Order keys renew atomically after 24 hours. Cancellation and payment retries preserve the first successful event and consistent refund status. Migration `003_dispatch_and_order_recovery.sql` repairs previously mismatched cancelled orders.
- PostgreSQL stores dispatch retry deadlines. The sweeper recovers lost retries after cooldown, including escalated orders. Dispatch can reach eligible riders beyond 200 stale candidates. Expired offers no longer grant order access and acceptance retries after cancellation return `409 ORDER_CANCELLED`.
- Verification passed with 73 tests in 14 files, including an upgrade from schema 002, a lost BullMQ retry, cancellation and delivery races, SSE heartbeat and complete replay. Lint, typecheck, build and the local Compose health, readiness and docs probes passed.
- The Phase 4 simulator delivered 300 of 300 orders with 100 riders over a 120-second submission window. Assignment latency was 648 ms p50, 1,459 ms p95 and 1,491 ms p99. There were zero errors, rate limits, double assignments and capacity violations. PostgreSQL recorded zero load mismatches across 75 samples and zero final rider load.

- Phase 5 complete. Gemini can select one read-only support tool. The API renders all facts from an authorized order snapshot and drops untrusted provider prose and cancellation text. Unknown and forbidden orders bypass the provider. OpenAPI 3.0.3 describes authentication, headers, SSE, webhook payloads, errors and admin responses.
- Development uses persistent Docker PostgreSQL and Redis database 0. Tests use dedicated disposable containers. The deployment override uses pooled Neon PostgreSQL with verified TLS, direct migrations and Redis database 1.
- Verification passed with 87 tests in 16 files, typecheck, lint, build, a synthetic live Gemini request and an isolated end-to-end delivery smoke test. Neon has all four migrations. A transactional insert and row lock rolled back successfully with no probe records left behind. After switching back to Docker for development, all 104 local orders were present. Both Compose configurations were verified and the local health, readiness and docs probes passed.
