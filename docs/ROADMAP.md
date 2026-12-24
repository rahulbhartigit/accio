# Historical five-day plan

This is the original prioritization. See [current submission checks](EVALUATION.md) and [milestones](../PROGRESS.md).

[Shortage recovery](DISPATCH_ROADMAP.md#shortage-handling-after-phase-11) preserves priority for overlapping fallback searches and lets independent areas progress concurrently.

[Phase 11](DISPATCH_ROADMAP.md#phase-11--faster-rider-notification-and-load-testing) covers live rider offers, adaptive batching, local OSRM and [load tests](PHASE11_BENCHMARK.md).

For the follow-up work, see the [Phase 6–10 dispatch plan](DISPATCH_ROADMAP.md), [strategy benchmark](DISPATCH_BENCHMARK.md), [Phase 7 comparison](PHASE7_BENCHMARK.md) and [Phase 8 recovery results](PHASE8_BENCHMARK.md). The [Phase 9 comparison](PHASE9_BENCHMARK.md) covers batch dispatch.

Phase 10 adds [dispatch operations and queue partitioning](DISPATCH_ROADMAP.md#implementation-and-rollout) with a [Phase 9 comparison](PHASE10_BENCHMARK.md).

Deadline: **5 days**. Realistic solo-dev budget: **~24 focused hours** (~4.5–5 hrs/day), with buffer on Day 5 for live testing and walkthrough prep.

**Target milestone:** Deployed, HTTPS walking skeleton live on AWS EC2 within the **first ~15% (~3.5 hrs, end of Day 1 morning/mid)**.

## 1. Ordered Task Plan

| Task | Description | Depends On | Est. | Acceptance Criteria | Req IDs |
|---|---|---|---:|---|---|
| **T01** | Create public GitHub repo (post-unlock), init Node 22 + TS strict + Fastify 5 + Zod + Swagger `/docs` + `Dockerfile` + `docker-compose.yml` (PG 16 + Redis 7) + `/health` + `/ready` + consistent error envelope | — | 2.0h | `docker compose up` boots; `/health`, `/ready`, `/docs`, `/docs/json` return 200 | H5, H6, M1 |
| **T02** | **Walking skeleton deploy:** Provision AWS EC2 (`t3.micro`/`t3.small` + swap + Elastic IP + SG + Caddy `sslip.io` HTTPS) & deploy T01 | T01 | 1.5h | Public `https://<domain>/health` & `/docs` return 200 with valid TLS! | E11, E12 |
| **T03** | SQL migration `001_init.sql` (all enums, tables, partial unique indexes, CHECK constraints) + `scripts/migrate.ts` | T01 | 1.5h | Clean DB migrates idempotently; partial unique indexes & `chk_riders_load_bounds` verified | M2, M4, M6 |
| **T04** | `auth` module: `scrypt` hashing, JWT (`jose`), `authenticate`/`requireRole` hooks, `/api/auth/register`, `/api/auth/login` | T03 | 1.5h | 401/403 enforced; tokens carry `{sub, role, iss, exp}` | M1 |
| **T05** | `eval` module: `POST /api/eval/actors` gated by `ENABLE_EVAL_ENDPOINTS` (seeds PG + initial Redis GEO/last_seen + JWTs) | T04, T07 | 1.0h | `404` when flag off; exact JSON contract when `true` | H1 |
| **T06** | `orders` module: `POST /api/orders` (`Idempotency-Key` transactional + concurrent safe), `GET /api/orders/:id`, `POST /api/orders/:id/status` (exact state machine + payment guard + cancellation rules) | T03, T04 | 2.5h | Order JSON has `id`, `status`, `total`; illegal transitions return `409`; concurrent same-key returns 1 order | M2, H4 |
| **T07** | `locations` module: `POST /api/riders/:id/location` Redis pipeline (`GEOADD`/`ZADD`/`HSET`), 60s lazy offline check, ETA helper, sampled history buffer | T03, T04 | 2.0h | Pings update Redis with 0 sync PG writes; silent >60s riders excluded; ETA clamped `[1,120]` | M3, M5 |
| **T08** | `payments` module: raw-body encapsulated Fastify plugin, HMAC-SHA256 `X-Signature` verify, timestamp skew, `payment_events` replay guard, amount check | T06 | 1.5h | Forged/stale -> `401`; replay -> `200 duplicate`; mismatch -> `400`; unblocks `PLACED -> ACCEPTED` | M6, H3 |
| **T09** | `dispatch` module (worker + API): BullMQ `dispatch-order` + `offer-timeout`, 5s sweeper, canonical lock-order claim/accept/expire/decline, `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept` | T06, T07 | 3.5h | 30s timeout cascades; late accept returns `409 OFFER_EXPIRED` (commits expiry); exact `{offer_id, order_id}` shape | M4, H2 |
| **T10** | `tracking` module: publisher (`XADD` + `PUBLISH`), multiplexed Redis subscriber hub, `GET /api/orders/:id/track` SSE with `snapshot`, `Last-Event-ID`, 15s `: ping`, Caddy unbuffered test | T07, T09 | 2.0h | Live `status` + `location` + ETA arrive over HTTPS through Caddy within <1s | M5 |
| **T11** | `support-ai` module: read-only grounded tools, delay classifier (`delay_classifications`), `LLMProvider` (`bedrock` + `gemini` + deterministic fallback), `POST /api/support/ask`, `GET /api/admin/orders/:id/delays`, `GET /api/admin/metrics/dispatch` | T06, T07, T09 | 2.0h | Grounded answers with real status/ETA; prompt-injection safe; fallback works with `LLM_PROVIDER=none` | M7 |
| **T12** | **Tests (unit + integration + G1 dispatch races):** state machine, idempotency burst, webhooks, offline, SSE, AI support, **300 orders / 100 riders race test** | T08–T11 | 2.0h | All Vitest suites pass green; **0** double assignments, **0** capacity violations | G1, all M |
| **T13** | **G2 Simulator** (`scripts/simulator.ts`: 200 orders + 100 moving riders) + `scripts/smoke.sh` | T09, T10 | 1.0h | Simulator prints p50/p95/p99 latency, 0 double assignments, 0 cap violations | G2 |
| **T14** | **Bonus B1:** Redis-backed `@fastify/rate-limit` (exemptions for eval/webhook/health) + test + verify live `429` | T12 | 0.75h | Burst returns `429 RATE_LIMITED` + `Retry-After`; simulator unaffected | B1 |
| **T15** | Final prod deploy, Bedrock IAM verification, run `smoke.sh` + `simulator.ts` against live HTTPS URL, write polished `README.md`, walkthrough rehearsal | T12–T14 | 1.5h | Public URL passes all checks; README complete; 5-min demo rehearsed | H5, E1–E12 |

**Total estimate:** `24.25h` across 5 days (~4.8h/day):
- **Day 1:** T01, T02 *(walking skeleton live!)*, T03, T04
- **Day 2:** T06, T07, T05, T08
- **Day 3:** T09 *(dispatch core!)*, T10 *(SSE live!)*
- **Day 4:** T11 *(AI support)*, T12 *(G1 race tests!)*, T13 *(G2 simulator!)*
- **Day 5:** T14 *(bonus)*, T15 *(final deploy, live smoke + sim, README, walkthrough prep)*

## 2. Bonus Feature Selection Comparison

| Bonus Option | Effort | Risk to M4 Correctness | Live Demo Clarity | Verdict |
|---|---:|---|---|---|
| **Rate Limiting** (`@fastify/rate-limit` + Redis) | **~45 min** | **Zero** (exempts eval/webhook, high ping headroom) | Instant live curl -> `429` + `X-RateLimit-*` + `Retry-After` | **PICK (B1)** |
| Surge-Aware Assignment | ~2–3 hrs | Medium (changes scoring/candidate logic) | Needs synthetic surge load to demonstrate | Defer (stretch only) |
| Order Batching (2 orders / route) | ~5–7 hrs | **High** (complicates pickup/drop sequencing, ETA, capacity & races!) | Cool if solid, catastrophic if buggy | **Do NOT attempt** in hackathon |

**Justification:** Rate limiting adds the same `+30` bonus eligibility slot with minimal effort and **zero risk** to our 20-point dispatch invariants. (Only consider Surge-Aware Assignment as an extra cherry-on-top if T15 finishes with >4 hours to spare.)

## 3. Cut-Line (If Time Runs Short)

Drop strictly from bottom to top — **never** cut M1–M7 or test hooks:
1. *(Cut first)* Stretch Surge-Aware Assignment (already deferred).
2. *(Cut second)* `POST /api/riders/:id/offers/:offerId/decline` convenience route (keep timeout cascade).
3. *(Cut third)* `GET /api/admin/metrics/dispatch` & sampled `rider_location_history` PG flushing (keep Redis GEO + `riders.last_seen`).
4. *(Cut fourth)* Bedrock/Gemini live wiring (ship `LLM_PROVIDER=none` deterministic tool-grounded synthesizer — still honest, grounded, zero hallucination!).
5. *(Cut fifth)* Bonus Rate Limiting (B1) — only if mandatory P0 tests aren't green yet.
6. **Never cut:** exact test hooks, state machine, idempotency, payment HMAC raw-body, dispatch concurrency invariants + race tests, SSE tracking, README + live URL.

## 4. 5-Minute Walkthrough / Demo Script

1. **0:00–0:45 — Live health & OpenAPI:** open `https://<domain>/docs`, point out exact required endpoints and clean error schema.
2. **0:45–1:45 — Architecture overview:** show Mermaid diagram (API + separate BullMQ worker + Postgres + Redis + Caddy SSE). Mention single Docker image, two processes on AWS EC2.
3. **1:45–3:00 — End-to-end live order + SSE:** run quick script or Swagger: spawn eval actors -> create order twice with same `Idempotency-Key` (same ID!) -> reject pre-payment accept (`409 PAYMENT_REQUIRED`) -> reject forged webhook (`401`) -> send valid signed webhook -> `ACCEPTED` -> `READY` -> watch rider offer appear -> open SSE `/track` -> accept & stream moving rider pings with falling ETA -> `PICKED_UP` -> `DELIVERED`.
4. **3:00–4:15 — Concurrency & walkthrough Qs:** walk through the 3 core answers:
   - *Double assignment:* lock order `orders -> riders -> offers` + `SKIP LOCKED` + reserve at offer + partial unique indexes + `CHECK (active_load <= capacity)`.
   - *Late accept:* authoritative Postgres `expires_at <= clock_timestamp()` inside accept tx commits `EXPIRED`, frees slot, enqueues retry, returns `409 OFFER_EXPIRED`.
   - *Location scale:* Redis pipeline (`GEOADD`/`ZADD`/`HSET`), zero sync PG writes, 30s sampled batch history, scale math (100 -> 10k riders).
   - Flash simulator output (`0 double assignments, 0 capacity violations, p95 latency`).
5. **4:15–5:00 — AI support + Bonus:** call `POST /api/support/ask` (real order vs unknown ID vs prompt injection) + quick burst showing live `429 RATE_LIMITED` + `Retry-After`.
