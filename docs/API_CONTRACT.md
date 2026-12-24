# API Contract — Tomato Live

Base path: `/api`. All JSON request/response bodies use `Content-Type: application/json` (except SSE `text/event-stream`). Interactive OpenAPI 3.1 docs served at `GET /docs`, raw spec at `GET /docs/json`.

## 1. Consistent Error Envelope

Every `4xx`/`5xx` response returns this exact shape:

```json
{
  "error": {
    "code": "INVALID_TRANSITION",
    "message": "Cannot transition order from PLACED to READY",
    "details": { "from": "PLACED", "to": "READY" },
    "request_id": "req_01J..."
  }
}
```

### Standard Error Codes

| HTTP | `error.code` | When |
|---:|---|---|
| 400 | `VALIDATION_ERROR` | Zod schema failure (`details.issues` lists fields) |
| 400 | `MISSING_IDEMPOTENCY_KEY` | `POST /api/orders` missing/blank `Idempotency-Key` |
| 400 | `PAYMENT_AMOUNT_MISMATCH` | Webhook `data.amount !== order.total` |
| 401 | `UNAUTHORIZED` | Missing/invalid/expired JWT |
| 401 | `INVALID_WEBHOOK_SIGNATURE` | Missing, malformed, stale, or bad HMAC `X-Signature` |
| 403 | `FORBIDDEN` | Valid JWT, wrong role or not resource owner |
| 404 | `NOT_FOUND` | Order/offer/rider/endpoint missing (incl. `/api/eval/*` when flag off) |
| 409 | `INVALID_TRANSITION` | Illegal state transition on `POST /api/orders/:id/status` |
| 409 | `PAYMENT_REQUIRED` | Attempted `PLACED -> ACCEPTED` while `payment_status !== 'SUCCEEDED'` |
| 409 | `IDEMPOTENCY_CONFLICT` | Same `Idempotency-Key` reused with a different request body |
| 409 | `OFFER_EXPIRED` | Rider accepted after `expires_at` or after offer expired |
| 409 | `OFFER_NOT_ACTIVE` | Offer already `DECLINED`, `CANCELLED`, or order assigned elsewhere |
| 409 | `ORDER_CANCELLED` | Action blocked because order is `CANCELLED` |
| 409 | `DUPLICATE_EMAIL` | Registering an existing email |
| 429 | `RATE_LIMITED` | Bonus rate limiter triggered (sets `Retry-After`) |
| 500 | `INTERNAL_ERROR` | Unexpected failure (stack never leaked) |

## 2. Canonical Order JSON

Must include **`id`**, **`status`**, and **`total`** (exact brief requirement).

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "READY",
  "total": 45000,
  "currency": "INR",
  "payment_status": "SUCCEEDED",
  "dispatch_state": "OFFERED",
  "customer_id": "11111111-1111-1111-1111-111111111111",
  "restaurant_id": "22222222-2222-2222-2222-222222222222",
  "assigned_rider_id": null,
  "pickup": { "lat": 28.6139, "lng": 77.2090 },
  "dropoff": { "lat": 28.6250, "lng": 77.2190 },
  "eta_minutes": null,
  "items": [{ "name": "Margherita Pizza", "quantity": 1, "unit_price": 45000 }],
  "version": 3,
  "created_at": "2026-12-21T10:00:00.000Z",
  "updated_at": "2026-12-21T10:05:12.000Z"
}
```

## 3. Exact Test-Hook Contracts (Verbatim from Brief)

1. **`POST /api/eval/actors`**
   - Brief: body `{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}` returns `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`. Enabled with an env flag.
   - Implementation: gated by `ENABLE_EVAL_ENDPOINTS=true` (returns `404` when `false`). Creates `n` of each role in Postgres, scatters riders within `~0.1–0.5 km` of `near.{lat,lng}`, writes each rider into Redis `riders:geo` + `riders:last_seen` (so they are immediately online and dispatchable), places restaurants near `near.{lat,lng}`, returns exact JSON shape above.
2. **`GET /api/riders/:id/offers`**
   - Brief: returns `{"offers": [{"offer_id", "order_id"}]}` for that rider.
   - Implementation: returns `200` with exactly `{"offers": [{"offer_id": "...", "order_id": "..."}]}` for active (`CREATED` and not yet expired) offers belonging to rider `:id`. No additional offer fields are returned.
3. **`POST /api/payments/webhook`**
   - Brief: body `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`, header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, secret `whsec_aiopen_r2_test`.
   - Implementation: `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` on the isolated judge deployment only. The production secret is private. Raw-body HMAC-SHA256 verified with `crypto.timingSafeEqual`.
4. **Order JSON**: always includes `id`, `status`, and `total` at the top level on `POST /api/orders`, `GET /api/orders/:id`, and `POST /api/orders/:id/status`.

## 4. Endpoint Specifications

### 4.1 Auth

#### `POST /api/auth/register` (Public)
- Restaurants must supply both pickup coordinates. Customers and riders can omit both. Zero is a valid latitude or longitude.
- Body: `{ "name": string, "email": string, "password": string (min 8), "role": "customer"|"restaurant"|"rider", "lat"?: number, "lng"?: number, "capacity"?: number }` (admin creation restricted to DB seed/env).
- `201`: `{ "user": { "id", "name", "email", "role" }, "token": "<jwt>" }`
- Errors: `400 VALIDATION_ERROR`, `409 DUPLICATE_EMAIL`.

#### `POST /api/auth/login` (Public)
- Body: `{ "email": string, "password": string }`
- `200`: `{ "user": { "id", "name", "email", "role" }, "token": "<jwt>" }`
- Errors: `400`, `401 UNAUTHORIZED`.

### 4.2 Orders

#### `POST /api/orders` (Role: `customer`)
- Required header: `Idempotency-Key: <non-empty string, max 128 chars>`.
- Body (supports either `items` OR explicit `total` for simple automated clients — see `RISKS_AND_ASSUMPTIONS.md` A1):
  ```json
  {
    "restaurant_id": "uuid",
    "items": [{ "name": "Burger", "quantity": 2, "unit_price": 15000 }],
    "total": 30000,
    "dropoff": { "lat": 28.625, "lng": 77.219 }
  }
  ```
  - Rules: `items` optional (if omitted, `total` required & `>= 0`; if both provided, `total` must equal `sum(qty * unit_price)` else `400 VALIDATION_ERROR`; if only `items` provided, server computes `total`). `dropoff` optional (falls back to customer default or restaurant offset if eval actor has none).
- **Idempotency-Key semantics:**
  1. Missing header -> `400 MISSING_IDEMPOTENCY_KEY`.
  2. Canonicalize body (sorted keys) -> SHA-256 `request_hash`.
  3. Claim the key for this customer in the order transaction. The first request creates the order, its items, the pending payment and the initial status history. Save the response for 24 hours.
  4. While the key is active, identical retries return the original `201` response with `Idempotency-Replayed: true`. A different payload returns `409 IDEMPOTENCY_CONFLICT`.
  5. After expiry, the next successful request creates a new order and starts a fresh 24-hour window. The unique key serializes competing requests, including renewals. Earlier orders remain intact.
- `201`: Canonical Order JSON (with `id`, `status: "PLACED"`, `total`).
- Errors: `400`, `401`, `403`, `404` (unknown restaurant), `409 IDEMPOTENCY_CONFLICT`.

#### `GET /api/orders/:id` (Roles: `customer` own, `restaurant` own, `rider` assigned or holding an unexpired active offer, `admin`)
- `200`: Canonical Order JSON.
- Errors: `401`, `403 FORBIDDEN`, `404 NOT_FOUND`.

#### `POST /api/orders/:id/status` (Roles: per transition table below)
- Body: `{ "status": "ACCEPTED"|"READY"|"PICKED_UP"|"DELIVERED"|"CANCELLED", "reason"?: string }`
- Allowed transitions & roles (authoritative detail in `STATE_MACHINE.md`):
  - `PLACED -> ACCEPTED`: `restaurant` (own order) or `admin`. **Requires `payment_status = 'SUCCEEDED'`** else `409 PAYMENT_REQUIRED`.
  - `ACCEPTED -> READY`: `restaurant` (own order) or `admin`. Enqueues `dispatch-order`.
  - `READY -> PICKED_UP`: `rider` (`assigned_rider_id === sub`) or `admin`.
  - `PICKED_UP -> DELIVERED`: `rider` (`assigned_rider_id === sub`) or `admin`. Releases rider capacity slot (`active_load--`).
  - `PLACED|ACCEPTED|READY -> CANCELLED`: `customer` (own: `PLACED` always; `ACCEPTED` allowed; `READY` only if no `assigned_rider_id`), `restaurant` (own: `PLACED`/`ACCEPTED`/`READY`), `admin` (any non-terminal).
- `200`: Updated Canonical Order JSON.
- Errors: `400`, `401`, `403`, `404`, `409 INVALID_TRANSITION`, `409 PAYMENT_REQUIRED`.

### 4.3 Riders, Locations & Offers

#### `POST /api/riders/:id/location` (Roles: `rider` own `:id`, `admin`)
- Example body `{ "lat": 28.6139, "lng": 77.209, "heading": 90, "speed_kmh": 25, "sequence": 42, "accuracy_m": 8 }`. Only latitude and longitude are required initially. Redis GEO supports latitudes within ±85.05112878 and longitude within ±180. Heading ranges from 0 to 360.
- Optional `timestamp` accepts ISO 8601 with timezone or Unix seconds or milliseconds. Omit it for server receipt time. Explicit timestamps must increase. Once a sequence is sent, continue sending increasing nonnegative safe integers until heartbeat expiry.
- Invalid fixes yield HTTP 400. See [GPS thresholds](DISPATCH_ROADMAP.md#phase-7--geospatial-intelligence). A single Redis script validates each fix and updates position, heartbeat and spatial indexes. Only accepted fixes trigger ETA, history and tracking work.
- `200`: `{ "rider_id": "uuid", "status": "OK", "online": true, "active_orders_updated": 1 }`
- Errors: `400`, `401`, `403 FORBIDDEN`.

When READY orders lack supply, authorized order details may include `incentive_points` (1–100 simulated points). Active offer listings retain their exact two-field format. The updated `eta_minutes` includes the shortage delay. Tracking status events can include `reason` (`RIDER_SHORTAGE` or `DISPATCH_CONTENTION`), `shortage_minutes` and `incentive_points`. Order totals are unchanged.

#### `GET /api/riders/:id/offers` (Roles: `rider` own `:id`, `admin`)
- Returns active (`status = 'CREATED' AND expires_at > NOW()`) offers for rider `:id`.
- `200`:
  ```json
  {
    "offers": [
      {
        "offer_id": "uuid",
        "order_id": "uuid"
      }
    ]
  }
  ```
- Errors: `401`, `403 FORBIDDEN`, `404`.

#### `POST /api/riders/:id/offers/:offerId/accept` (Role: `rider` own `:id`)
- No body required.
- Outcomes:
  - `200`: `{ "offer_id": "uuid", "order_id": "uuid", "status": "ACCEPTED", "assigned_rider_id": "uuid" }` (also idempotent `200` if already accepted by this same rider unless the order was cancelled).
  - `409 OFFER_EXPIRED`: past `expires_at` or already expired (commits expiry & triggers reassignment if not yet done).
  - `409 OFFER_NOT_ACTIVE`: declined/cancelled/already assigned to another rider.
  - `409 ORDER_CANCELLED`: order was cancelled.
  - `403 FORBIDDEN`: wrong rider JWT or offer belongs to a different rider.
  - `404 NOT_FOUND`: unknown offerId.

#### `POST /api/riders/:id/offers/:offerId/decline` (Role: `rider` own `:id`, convenience endpoint)
- Marks `CREATED -> DECLINED`, decrements `active_load`, immediately enqueues next `dispatch-order`.
- `200`: `{ "offer_id": "uuid", "order_id": "uuid", "status": "DECLINED" }`.

### 4.4 Live Tracking (SSE)

#### `GET /api/orders/:id/track` (Roles: `customer` who owns the order, `admin` only)
- Auth: `Authorization: Bearer <jwt>` header (preferred) OR `?token=<jwt>` query param (only allowed on this route for browser `EventSource`).
- Optional resume header: `Last-Event-ID: <redis-stream-id>`.
- Response headers:
  - `Content-Type: text/event-stream; charset=utf-8`
  - `Cache-Control: no-cache, no-transform`
  - `Connection: keep-alive`
  - `X-Accel-Buffering: no`
- Event format:
  ```text
  id: 1734775512000-0
  event: location
  data: {"order_id":"...","rider_id":"...","lat":28.6201,"lng":77.2140,"eta_minutes":4.2,"status":"PICKED_UP","ts":"2026-12-21T10:05:12.000Z"}

  ```
- Event names & payloads:
  - `snapshot`: initial full state on connect without `Last-Event-ID`: `{ order_id, status, payment_status, dispatch_state, rider_id, lat, lng, eta_minutes, ts }`
  - `status`: `{ order_id, from_status, status, dispatch_state, rider_id, eta_minutes, ts }`
  - `offer`: `{ order_id, offer_id, rider_id, status: "CREATED"|"ACCEPTED"|"EXPIRED"|"DECLINED", ts }` (sent to restaurant/admin or anonymized status; rider exact coords withheld until assigned)
  - `location`: `{ order_id, rider_id, lat, lng, heading, speed_kmh, eta_minutes, phase: "TO_RESTAURANT"|"TO_CUSTOMER", ts }`
  - `payment`: `{ order_id, payment_status: "SUCCEEDED", amount, ts }`
  - Heartbeat comment every 15s: `: ping\n\n`
- Resume requires the exact cursor to remain in the stream. A missing, expired, invalid, future or trimmed cursor yields a current snapshot. GPS events are filtered by current assignment.
- Snapshots include `version` and `support_alert`. Outbox events include `event_id` and `version`. A dropout may emit offer status `REASSIGNED` followed by READY with reason `RIDER_OFFLINE_BEFORE_PICKUP`, or PICKED_UP with `support_alert=true` and reason `RIDER_OFFLINE_AFTER_PICKUP`.

#### `GET /api/admin/delivery-alerts` (admin only)

Returns HTTP 200 with `{ "alerts": [ { "order_id": "uuid", "rider_id": "uuid", "opened_at": "ISO timestamp" } ] }` for unresolved post-pickup incidents. Missing credentials return 401. Other roles receive 403.
- Authorization: a customer may subscribe only when `orders.customer_id === jwt.sub`; `admin` may subscribe to any order. Restaurants and riders are denied (`403`) even if associated with the order.
- Errors before stream opens: `401`, `403`, `404`.

### 4.5 Payments Webhook

#### `POST /api/payments/webhook` (Auth: HMAC-SHA256 `X-Signature`)
- Header: `X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>`
  - Signed payload: `"<t>.<raw_request_body_utf8>"` with `PAYMENT_WEBHOOK_SECRET`.
- Body:
  ```json
  {
    "id": "evt_123",
    "type": "payment.succeeded",
    "data": { "order_id": "uuid", "amount": 45000 }
  }
  ```
- Responses:
  - `200`: `{ "received": true, "status": "applied" | "duplicate" | "ignored" }`
  - `400`: `VALIDATION_ERROR` or `PAYMENT_AMOUNT_MISMATCH`
  - `401`: `INVALID_WEBHOOK_SIGNATURE` (bad format, bad HMAC, stale/future timestamp beyond `WEBHOOK_TOLERANCE_SECONDS`)
  - Unknown orders return `404 NOT_FOUND`.
  - A first success after cancellation returns `200` with status `ignored`. The order stays cancelled. Both tables show `REFUNDED`. The payment row retains the first successful event ID.

### 4.6 AI Support & Ops Delays

#### `POST /api/support/ask` (Roles: `customer`, `admin`)
- Body: `{ "order_id"?: "uuid", "question": "string (1..1000)" }`
- `200`:
  ```json
  {
    "order_id": "b7885b74-ec20-445d-89ca-476a6ed0b21c",
    "answer": "Order b7885b74-ec20-445d-89ca-476a6ed0b21c is READY. NO_RIDER_AVAILABLE. A rider has yet to accept the order. Payment status is SUCCEEDED. We are looking for a rider. 2 offers have expired. Estimated arrival in 6.5 minutes.",
    "grounded_data": {
      "found": true,
      "status": "READY",
      "payment_status": "SUCCEEDED",
      "dispatch_state": "ESCALATED",
      "eta_minutes": 6.5,
      "rider_online": null,
      "expired_offers_count": 2,
      "delay_reason": "NO_RIDER_AVAILABLE"
    },
    "tools_used": ["get_order_status", "get_rider_location_and_eta", "get_order_timeline", "get_delay_signals"],
    "delay_reason": "NO_RIDER_AVAILABLE",
    "mode": "gemini"
  }
  ```
- Gemini chooses which facts to emphasize. The server renders the answer from authorized data. `mode` is `fallback` for missing orders, unavailable providers or invalid selections.
- If the order is missing, `grounded_data` contains only `{"found": false}`. Without an explicit ID, the server checks for a UUID in the question and then the customer's most recent order.
- Errors: `400`, `401`, `403` (customer asking about someone else's order), `429`.

#### `GET /api/admin/orders/:id/delays` (Role: `admin`)
- `200`: `{ "order_id": "uuid", "classifications": [{ "reason", "confidence", "evidence", "source", "created_at" }] }`

#### `GET /api/admin/metrics/dispatch` (Role: `admin`, lightweight ops visibility)
- `200`: `{ "orders_by_status": {...}, "active_offers": n, "online_riders": n, "escalated_orders": n, "over_capacity_riders": 0 }`

### 4.7 Eval & Health

#### `POST /api/eval/actors` (Public ONLY when `ENABLE_EVAL_ENDPOINTS=true`, else `404`)
- Body: `{ "riders": int (0..500), "restaurants": int (0..100), "customers": int (0..500), "near": { "lat": number, "lng": number }, "rider_capacity"?: int (default 2) }`
- `201`:
  ```json
  {
    "riders": [{ "id": "uuid", "token": "jwt", "capacity": 2 }],
    "restaurants": [{ "id": "uuid", "token": "jwt" }],
    "customers": [{ "id": "uuid", "token": "jwt" }]
  }
  ```

#### `GET /health` (Public)
- Liveness: `200 { "status": "ok" }` (does not fail on transient DB hiccup).

#### `GET /ready` (Public)
- Readiness also requires a worker heartbeat on the deployed stacks. It pings Postgres (`SELECT 1`) + Redis (`PING`). `200 { "status": "ready", "postgres": "up", "redis": "up" }` or `503`.

## Dispatch operations

`GET /ops` returns a data-free HTML dashboard. Enter an admin JWT without the Bearer prefix and select **Refresh snapshot**. The browser sends the token in the Authorization header and uses no persistent application storage. Both JSON reads below require an admin bearer token and return `Cache-Control: no-store`. Missing or invalid credentials return 401 and other roles receive 403.

**GET /api/admin/operations**

- `assignment_seconds` contains cumulative counts from READY to the current assignment for orders ready in the last 24 hours. Bounds are inclusive and null is the total. `offers_per_order` includes ready orders with zero offers in that cohort. `acceptance` counts accepted and subsequently reassigned offers divided by those plus expired and declined offers. Null ratios mean no observations.
- `waiting` and `oldest_seconds` cover all unassigned READY orders, including pending offers. `online` uses fresh Redis heartbeats. `utilization` divides their occupied slots by total capacity. `fairness` is Jain’s index (sum squared divided by fleet size times sum of squares) across that fleet's accepted offer counts by creation time over 24 hours, including idle riders. One means equal counts. It does not adjust for shift length.
- `cells` contains H3 resolution 8 identifiers, cell boundaries in latitude/longitude order, free slots and waiting orders. Only riders with a known position contribute map supply. Capacity does not guarantee eligibility for a particular trip.
- `gps` tracks HTTP 200 and 400 location responses since the city counter was reset, including validation errors. `history_entries` is stream length. `queues` reports waiting and delayed counts and the head waiting job's age less its initial delay in seconds. This is approximate on retries. `outbox` counts unpublished events and measures the oldest event's age from its payload timestamp, including backoff.
- `invariants` provides duplicate order, over-capacity rider and load mismatch counts. `alerts` includes nonzero counts. The checks share a SQL snapshot. The wider response combines independent Redis and SQL reads and can change during sampling. Use occasional refreshes because the endpoint aggregates the online fleet and recent order history on demand.

**GET /api/admin/orders/{id}/decisions**

Supply a UUID. Returns offers in creation order with status, round, timestamp and allowlisted allocation details including matching strategy, candidate count, score factors, ETA source and load when recorded. Legacy fields can be absent. No offers or unknown order returns an empty array. Does not expose rider IDs, exact locations, arbitrary decision JSON or attempts that produced no offer.

## Rider offer stream

`GET /api/riders/:id/offers/stream` requires the matching rider's bearer JWT. Other riders, customers, restaurants and admins cannot subscribe. Missing credentials return 401, wrong role or owner returns 403 and the shared per-user and process SSE limits return 429. Use a streaming HTTP client with Authorization header support. Query tokens are not accepted.

The response is `text/event-stream`. Replace the local inbox on each `offers` frame. An empty list clears it.

```text
event: offers
data: {"offers":[{"offer_id":"b1c702d6-b5ee-42c6-b722-53c456debc4c","order_id":"f5713907-f3bc-48dc-9a19-42299630be65"}]}

```

Open the subscription before fetching any other state. Every new connection receives the current unexpired offers, including an empty snapshot. This stream represents current state and has no replay cursor. Unchanged snapshots produce a comment heartbeat. On disconnect reconnect with a valid token or poll `GET /api/riders/:id/offers`. Deduplicate by offer UUID. Accept or decline through the existing POST endpoints. A notification never extends a deadline or guarantees the offer is still valid.
