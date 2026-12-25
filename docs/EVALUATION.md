# Tomato Live evaluation

Use `https://eval.3-85-197-99.sslip.io` as the API base URL. For a browser demo, open [Swagger UI](https://eval.3-85-197-99.sslip.io/docs) · [OpenAPI JSON](https://eval.3-85-197-99.sslip.io/docs/json) · [Readiness](https://eval.3-85-197-99.sslip.io/ready) · [Required contracts](API_CONTRACT.md#3-exact-test-hook-contracts-verbatim-from-brief).

Use only synthetic data. The sandbox allows public test account creation and signed mock payments with a known key. It shares an EC2 host and HTTPS proxy with the weighted production demo, but uses separate internal networks, storage, JWT credentials and worker queues. The sandbox runs its BullMQ consumer in the API process. HTTP handlers enqueue work and return without waiting for rider selection. Do not use production credentials here.

[Postman walkthrough](#postman-walkthrough) · [Live SSE](#watch-live-tracking) · [Architecture diagrams](../ARCHITECTURE.md) · [Verification evidence](#verification-evidence)

## Run the checks

Install dependencies with `npm ci` using Node 22.12+ on the 22 line. Local modes need Docker Compose, curl and free loopback ports 3300, 55436 and 56383. Each uses a new isolated Compose project and cleans up its own data on exit.

| Command | Purpose |
|---|---|
| `npm run evaluate` | Create actors and verify one full payment, dispatch, delivery and support flow |
| `npm run evaluate -- serve` | Keep a local API on http://127.0.0.1:3300 until Ctrl+C |
| `npm run evaluate -- simulate` | Seed 100 riders with capacity two and submit 300 orders over 120 seconds, then drain and reconcile PostgreSQL |

To exercise the public test deployment, run this from the checkout. It creates one synthetic order and deliberately ignores the first offer for 31 seconds.

```sh
BASE_URL=https://eval.3-85-197-99.sslip.io CHECK_FLOW=true CHECK_EXPIRY=true WEBHOOK_SECRET=whsec_aiopen_r2_test sh scripts/smoke.sh
```

The simulator defaults to 200 orders and 100 riders when invoked directly. The local simulate mode and public sandbox allow accelerated location jumps up to 3,000 km/h for compressed trips. Production and local serve mode use 120 km/h. Actor creation is limited to 30 requests per IP per minute. Customer and rider data are shared across runs within the same sandbox. For independent concurrent runs, use different areas or a fresh local stack.

## Postman walkthrough

1. Download the raw [Postman v2.1 collection](../postman/Tomato-Live.postman_collection.json). In Postman Desktop, choose **Import**, then select the JSON file.
2. Choose one target before starting. For a private local run, start `npm run evaluate -- serve`, wait for the readiness message and select **No environment**. For public testing, import the [public environment](../postman/Public-evaluator.postman_environment.json) and select **Tomato Live public evaluator**. Check that `baseUrl` resolves to the chosen host without a trailing slash.
3. Open **Tomato Live → Order lifecycle** and choose **Run folder**. Keep the original order, one iteration and zero delay. Run the folder. The scripts set the role tokens, order ID, idempotency key, payment signature and offer ID. No registration or admin token is needed.
4. Look for **zero failed assertions** and a final `DELIVERED` order with the seeded rider ID and `SUCCEEDED` payment. The two intentional errors below should pass their tests. Start each new demonstration from the beginning. Keep generated bearer tokens private and out of exports.

| Check | Expected result |
|---|---|
| Place order and retry | Both return 201 with the same ID, PLACED and total 25000 |
| Reject unpaid acceptance | 409 with PAYMENT_REQUIRED |
| Reject forged signature | 401 |
| Apply and replay payment | 200 applied, then 200 duplicate for the same event ID |
| Poll rider inbox | A matching order and offer ID within 20 polls, with 500 ms between retries |
| Accept, pick up and publish a fix | Rider accepts before expiry and sends a small position change |
| Ask about delay and location | Grounded status matches PICKED_UP and then DELIVERED, with tools used |

For a repeatable CLI run, leave the local evaluator running and use a second terminal from the repository root. Newman 6 runs the same scripts. The first invocation may download Newman.

```sh
npx --yes newman@6 run postman/Tomato-Live.postman_collection.json --bail
```

## Watch live tracking

Use **Send** on individual requests in order for this demonstration. Pause after **Place order**. Open a second Postman tab, select **GET**, enter `{{baseUrl}}/api/orders/{{orderId}}/track` and set **Authorization → Bearer Token** to `{{customerToken}}`. Save the request in a separate folder in the same collection so it can read collection variables. Choose **Send** and leave the stream open. The automated folder omits open-ended subscriptions so the runner can finish.

Alternatively, use Bash with the customer token from **Seed actors** and the ID from **Place order**. Use the same base URL as Postman.

```bash
base=http://127.0.0.1:3300
read -r -p 'Order ID: ' order
read -r -s -p 'Customer token: ' token
printf '\\n'
curl -N -H "Authorization: Bearer $token" "$base/api/orders/$order/track"
unset token
```

Expect a `snapshot`. Continue from **Retry same order** through **READY** in the original tab. Send **Poll rider inbox** again if the list is empty. Accept within 30 seconds, then send **PICKED_UP** and **Publish tracking fix**. Look for a `location` event with coordinates and `eta_minutes`. Finish the remaining requests and watch for DELIVERED. To test replay, disconnect after an event with an `id`, advance the order, then reconnect with that ID in the `Last-Event-ID` header.

### Troubleshooting

- **404 on actor creation** — Check the hostname. Production disables this route.
- **401 on Apply payment** — Check the machine clock and ensure that the raw body and signature script are unchanged. A 401 on the earlier forged request is expected.
- **No offer** — Check readiness and the rider check-in. After a long manual pause, repeat the check-in before READY. If the offer already expired, run again from **Seed actors**.
- **429** — Wait for the rate-limit window to reset. Use the isolated simulator for load tests.

## Judging walkthrough

1. **Auth and orders (M1–M2).** Seed actors with the [exact JSON body](API_CONTRACT.md#3-exact-test-hook-contracts-verbatim-from-brief). Use the returned bearer tokens for their respective roles. The customer sends an Idempotency-Key when creating an order. Repeating the same payload and key returns the original ID. A conflicting payload returns 409.
2. **Payment (M6).** The webhook key is `whsec_aiopen_r2_test` only for evaluation. Sign the Unix timestamp, a period and the exact JSON bytes with HMAC-SHA256. See [the runnable example](../scripts/smoke.sh). Invalid signatures get 401. A valid replay returns duplicate without a second payment. The restaurant can then mark the order ACCEPTED and READY.
3. **Location and assignment (M3–M4).** Send fixes every five seconds. Redis updates GEO, H3, heartbeat and latest position together. Stale riders leave the candidate set after 60 seconds. Location history is sampled asynchronously. The judge uses nearest_available with batching off. PostgreSQL locks the order and conditionally reserves rider capacity. Partial unique indexes restrict active and accepted offers per order. The worker rechecks expiration after lock waits. A late acceptance returns 409 and an unanswered offer moves to the next eligible rider. See [race tests](../tests/integration/dispatch-race.test.ts).
4. **Tracking (M5).** Subscribe to GET /api/orders/:id/track as the owning customer. Check the initial snapshot, live status, rider positions and ETA. Reconnect with Last-Event-ID. Accept the offer as the rider, then send PICKED_UP and DELIVERED. See [tracking contract](API_CONTRACT.md#44-live-tracking-sse).
5. **Support (M7).** Ask where the order is and why it is late using POST /api/support/ask. The sandbox uses deterministic answers from the status, timeline, ETA and delay tools. It does not call an external model. The optional Gemini adapter is covered separately. Admin delay evidence requires admin access.
6. **Bonus.** Redis-backed rate limiting runs live. The production demo also supports combined-trip eligibility and weighted matching. Shortage points are simulated. No surge pricing is claimed.

## Verification evidence

The local 300-order run used seed 42, polling, five restaurants and 50 customers. All 300 orders were paid, assigned, delivered and reconciled. No API errors, duplicate assignments, over-capacity riders or load mismatches were recorded. Assignment latency from READY submission to observed acceptance was 760 ms median, 1,431 ms p95 and 1,493 ms p99. The sampled stream reported three positions and a dropoff ETA decreasing from 2.9 to 1 minute. These results do not establish production throughput or a sustained 50,000-order day.

An earlier run recorded one rejected location. A parallel build and simulation encountered local memory pressure and request timeouts. The successful rerun used numbered, timestamped pings and ran separately. On public HTTPS, the smoke checks covered role-specific actor and offer schemas, duplicate placement, forged and replayed payment events, nearest-first dispatch, elapsed timeout, late rejection, reassignment, delivery and support. A separate check confirmed rejection of an evaluator token by production.

GitHub lists the repository as public, created December 21, 2026 at 11:26:53 UTC. The organizer's unlock timestamp is still needed to confirm the creation-time rule.
