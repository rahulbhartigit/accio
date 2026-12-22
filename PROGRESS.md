# Stage 2 Progress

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
- Phase 3 pending. Separate simulator GPS pings from offer polling and verify the 120-second workload without unintended rate limits.
