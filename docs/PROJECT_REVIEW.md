# Tomato Live project review after Phase 10

Update after this review — [Phase 11](PHASE11_BENCHMARK.md) tested a local Monaco graph, steady and burst SSE clients and first-pass overload. Live traffic, production-region accuracy and sustained failover still need separate validation.

## Verified locally

Phase 10 is commit `4c57ffd`. Dispatch, recovery, tracking, payments, support, admin operations and the simulator have local regression coverage. The [requirements matrix](REQUIREMENTS_MATRIX.md) maps the brief to that evidence. Public deployment, repository visibility, real provider credentials and production data recovery were outside this verification.

| npm dependency audit | Before | After clean install |
|---|---:|---:|
| Production | 6 (3 high, 3 moderate) | 0 |
| Full tree including production | 12 (3 critical, 3 high, 6 moderate) | 0 |

The patched lockfile uses Swagger UI 6.1.5, Fastify's Zod provider 7.0.0, Zod 4.6.7, Vitest 5.1.2 and Vite 8.4.5. The two admin response dictionaries now explicitly declare string keys. Regression tests check nested evidence, numeric status counts and Swagger UI assets. Both Docker installation stages also reported zero npm findings. Audit counts apply to known npm advisories at verification time. They exclude container OS packages and application design. npm still warns about ESLint 9 and the transitive node-abort-controller package. Schedule their replacements separately.

Run the [README checks](../README.md#verification--simulator) on Node 22.12+ within the 22 series. Verification used Node 22.24.0, npm 10.9.9, Docker Postgres and Redis. All 145 tests in 20 files passed, along with lint, typecheck, build, Docker health, Swagger and OpenAPI probes. Historical benchmarks compile with the current dependency tree. The temporary archives receive only the two admin dictionary changes for Zod 4. All four archived baselines built. The worker outage rerun produced 25 offers for 25 distinct orders and riders in each version. The dedicated partition recovered its 20 queued orders in 257 ms after replacement. The [original 300-order timings](PHASE10_BENCHMARK.md) predate this update.

## Before a public demo

1. **Separate evaluation and deployment.** The sample payment secret is public. The Neon override requires a value but accepts that sample, and the production guard in `src/common/config.ts` checks only the default JWT secret. Add a production check for the sample webhook secret and a deployment test. Keep actor seeding disabled outside disposable evaluation stacks. It creates accounts and returns tokens without authentication when enabled. Forward `CORS_ORIGIN` to the API in Compose (currently omitted), configure explicit allowed origins and verify the proxy does not retain tracking query tokens.
2. **Verify the actual endpoint.** Follow the [deployment plan](DEPLOYMENT_PLAN.md). For a literal nearest-rider rubric use `DISPATCH_STRATEGY=nearest_available` on the worker. Weighted matching is the default. Confirm the public repository creation time and visibility, HTTPS base URL, OpenAPI URL and deployed commit. Record verified URLs in the README. Exercise login, payment replay, GPS, offers, SSE reconnect and delivery through the proxy. Validate that rate limits distinguish separate clients behind the trusted proxy. Use an isolated evaluation deployment for the actor-based smoke flow.
3. **Make checks repeatable.** No CI workflow is tracked. Add a pull-request job for the clean install, audits, lint, typecheck, build and isolated suite. Run a second job for Docker smoke checks and scheduled dependency and image scans. Add upgrade and rollback rehearsals with an existing database. The migration runner checks filenames and applies each in a transaction but has no cross-process migration lock. Run one migrator per deployment.

## Before real customers or money

- **Pricing and settlement.** `src/modules/orders/service.ts` accepts client prices or a total, and cancellation can mark local payments refunded. Introduce server-owned prices, currency and bounded arithmetic, payment-provider reconciliation and idempotent refund confirmation. Require evidence from the provider before showing a completed refund.
- **Identity and support.** Registration lets users select restaurant or rider. Add onboarding verification, an audited admin provisioning and revocation path, and audit reads of sensitive operational data. Replace long-lived EventSource query JWTs with short-lived scoped access or a bearer-capable client. Test permissions after revocation.
- **Recovery.** Test Neon restore into a separate environment, Redis loss and failover, worker termination mid-claim and rollback. Measure recovery time and data loss. Set retention and access rules for GPS history, decision evidence and provider logs. Only Gemini invokes a live model in `llm-provider.ts`. Bedrock selects deterministic fallback. Confirm provider behavior with approved test data if live AI is required.
- **Operational limits.** Wire invariant errors to paging and set thresholds for oldest unassigned order, queue lag, outbox lag and Redis memory. Compose caps Redis at 128 MB with no eviction. Test sustained writes, slow SSE readers, real routing latency and dashboard reads under load. SSE connection counts are per process. Dashboard queries scan current supply and recent orders, and every worker runs a sweeper. Profile these before adding replicas. Track Neon compute while the five-second sweep runs.

## Scaling decision

Keep one shared queue unless a measured isolation need justifies partitions. The [Phase 10 comparison](PHASE10_BENCHMARK.md) showed an uncovered partition could stall its orders. Use redundant consumers and test takeover. Consider Kafka only when sustained history backlog or replay requirements warrant it. A larger fleet benchmark alone does not demonstrate that need.
