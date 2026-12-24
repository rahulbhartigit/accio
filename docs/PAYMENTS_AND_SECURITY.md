# Payments & Security — Tomato Live

## 1. Payment Webhook Verification (`POST /api/payments/webhook`)

Brief contract (exact):
- Body: `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`
- Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
- Secret on the isolated evaluation deployment only: **`whsec_aiopen_r2_test`** (`PAYMENT_WEBHOOK_SECRET`)

### Step-by-Step Verification Algorithm

1. **Capture raw bytes BEFORE JSON parsing:**
   - Register a Fastify **encapsulated plugin scope** solely for `/api/payments` with a custom `addContentTypeParser('application/json', { parseAs: 'buffer' }, ...)` that attaches the untouched `Buffer` to `req.rawBody` and parses JSON separately.
   - **Never** re-serialize `JSON.stringify(req.body)` to compute HMAC — whitespace/key-order differences immediately break real signatures!
2. **Parse `X-Signature` header:**
   - Expect `t=<digits>,v1=<64 hex chars>` (allow optional whitespace around `,` and multiple `v1=` tokens during secret rotation, checking if any matches).
   - Missing or malformed -> **`401 INVALID_WEBHOOK_SIGNATURE`**.
3. **Timestamp tolerance check (replay-window guard):**
   - Reject if `|Math.floor(Date.now()/1000) - Number(t)| > WEBHOOK_TOLERANCE_SECONDS` (default `300s` = 5 min).
   - Prevents stale captured webhooks from being replayed hours later.
   - Failure -> **`401 INVALID_WEBHOOK_SIGNATURE`**.
4. **Compute & constant-time compare HMAC-SHA256:**
   ```ts
   const signedPayload = Buffer.concat([
     Buffer.from(`${timestamp}.`, 'utf8'),
     rawBody,
   ]);
   const expectedHex = crypto
     .createHmac('sha256', config.PAYMENT_WEBHOOK_SECRET)
     .update(signedPayload)
     .digest('hex');
   const expectedBuf = Buffer.from(expectedHex, 'hex');
   const providedBuf = Buffer.from(v1Hex, 'hex');
   if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
     throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Signature verification failed');
   }
   ```
5. **Validate JSON payload with Zod:**
   - Required: `id` (non-empty string), `type` (string), `data.order_id` (UUID), `data.amount` (integer `>= 0`).
   - Invalid -> **`400 VALIDATION_ERROR`**.
6. **Atomic replay protection & processing (Postgres tx):**
   - Compute `payload_hash = sha256(rawBody)` and begin a transaction.
   - Lock the order first (`SELECT * FROM orders WHERE id = $1 FOR UPDATE`) to preserve the global `orders -> riders -> offers` lock order.
   - If `event_type !== 'payment.succeeded'`, insert the event with result `IGNORED_TYPE` using `ON CONFLICT (event_id) DO NOTHING`; if duplicate, return `200 duplicate`, otherwise commit and return `200 ignored`.
   - For `payment.succeeded`, validate the order exists and `data.amount === order.total` **before** consuming the event ID. Unknown order -> rollback and return `404 NOT_FOUND`; mismatch -> rollback and return `400 PAYMENT_AMOUNT_MISMATCH`. A corrected retry with the same event ID is therefore not poisoned by a rejected payload.
   - Insert the validated event ID:
     ```sql
     INSERT INTO payment_events (event_id, event_type, order_id, amount, payload_hash, processing_result)
     VALUES ($1, $2, $3, $4, $5, 'PENDING')
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id;
     ```
   - If **no row returned** (duplicate event ID — already processed!): commit and return **`200 { "received": true, "status": "duplicate" }`** (idempotent no-op, zero double processing!).
   - A success for a cancelled order records `IGNORED_ORDER_CANCELLED` and returns `200` with status `ignored`. The first success sets both `orders.payment_status` and `payments.status` to `REFUNDED` in the same transaction. Later events preserve the original provider event ID and timestamps. This is a local refund record. The simulator has no external refund API.
   - **Order already `payment_status = 'SUCCEEDED'` (different event ID for same order):** update event result to `IGNORED_ALREADY_PAID`, commit, return **`200 { "received": true, "status": "duplicate" }`**.
   - **Valid first success:** update `payments` (`status='SUCCEEDED'`, `provider_event_id=event.id`, `paid_at=NOW()`), update `orders` (`payment_status='SUCCEEDED'`, `paid_at=NOW()`, `version++`), update `payment_events.processing_result = 'APPLIED'`, commit.
   - Post-commit: publish `payment` SSE event. Return **`200 { "received": true, "status": "applied" }`**.

### Webhook Behavior Matrix

| Scenario | HTTP | `orders.payment_status` | Notes |
|---|---:|---|---|
| Valid signature, new `id`, exact amount | `200` | `SUCCEEDED` | Happy path |
| Forged/wrong secret HMAC | `401` | unchanged | `timingSafeEqual` |
| Tampered body (1 byte changed, e.g. amount) | `401` | unchanged | Raw bytes mismatch |
| Re-serialized JSON breaks nothing? | N/A | N/A | We verify exact raw bytes |
| Stale timestamp (`> 300s` old or future) | `401` | unchanged | Skew window check |
| Replayed same `id` (fresh valid signature) | `200` (`duplicate`) | unchanged (idempotent) | PK conflict on `payment_events` |
| Valid sig, `amount !== order.total` | `400` | unchanged (`PENDING`) | Rejected before consuming event ID; corrected retry may reuse it |
| Valid sig, unknown `order_id` | `404` | N/A | Rejected before consuming event ID |
| Valid sig, unknown `type` (e.g. `charge.created`) | `200` (`ignored`) | unchanged | Safe forward-compat |

## 2. JWT & Role Authorization Matrix

- Algorithm: `HS256` (`jose`), secret `JWT_SECRET` (startup fails fast in `production` if missing or `< 32` chars).
- Claims: `{ sub: uuid, role: "customer"|"restaurant"|"rider"|"admin", iss: "tomato-live", iat, exp }`.
- Password hashing: Node built-in `crypto.scrypt` with random 16-byte salt (`salt:hash`), compared via `timingSafeEqual`.

| Endpoint | `customer` | `restaurant` | `rider` | `admin` | Public / Special |
|---|---|---|---|---|---|
| `POST /api/auth/register`, `/login` | — | — | — | — | Public |
| `POST /api/orders` | Own | Deny (403) | Deny (403) | Deny (403) | — |
| `GET /api/orders/:id` | Own order | Own order | Assigned/offered | Any | — |
| `POST /api/orders/:id/status` | Cancel own* | `ACCEPTED`, `READY`, Cancel own | `PICKED_UP`, `DELIVERED` (assigned) | Any legal | — |
| `POST /api/riders/:id/location` | Deny | Deny | Own `:id` only | Any | — |
| `GET /api/riders/:id/offers` | Deny | Deny | Own `:id` only | Any | — |
| `POST /api/riders/:id/offers/:offerId/accept` | Deny | Deny | Own `:id` & offer | Deny | — |
| `GET /api/orders/:id/track` | Own order | Deny (403) | Deny (403) | Any | Bearer or `?token=` |
| `POST /api/payments/webhook` | — | — | — | — | HMAC `X-Signature` |
| `POST /api/support/ask` | Own order | Deny (403) | Deny (403) | Any | — |
| `GET /api/admin/*` | Deny | Deny | Deny | Allow | — |
| `POST /api/eval/actors` | — | — | — | — | Open **iff** `ENABLE_EVAL_ENDPOINTS=true`, else `404` |
| `GET /docs`, `/health`, `/ready` | — | — | — | — | Public |

*\*Customer cancellation blocked with `409 INVALID_TRANSITION` once a rider is assigned at `READY` or later.*

## 3. Input Validation, Secrets & Eval Safety

- **Input validation:** every route uses Zod schemas via `fastify-type-provider-zod` for `params`, `querystring`, `headers`, and `body`. Unknown fields stripped by default. Max body limit `1 MB` (prevents payload DoS).
- **Eval endpoint safety:** `eval` routes are **not even registered** on Fastify unless `ENABLE_EVAL_ENDPOINTS === 'true'` -> guaranteed `404` when disabled. Production config for hackathon eval explicitly sets `ENABLE_EVAL_ENDPOINTS=true` as required by the brief.
- **Secrets handling:**
  - Never commit `.env` (add to `.gitignore`, commit `.env.example` with placeholders).
  - Pino logger redacts `req.headers.authorization`, `req.headers['x-signature']`, `req.url` query `token`, `password`, `token`.
  - On AWS EC2, prefer **IAM Instance Profile** for Bedrock so no AWS access keys exist on disk.
- **CORS & Security Headers:** `@fastify/helmet` (relaxed CSP solely for `/docs` Swagger UI assets) + `@fastify/cors` (`CORS_ORIGIN`).

## 4. Rate Limiting Plan (Selected Bonus Feature — B1)

`@fastify/rate-limit` backed by Redis (`rl:{scope}:{key}`), returning standard `429 RATE_LIMITED` (matching error envelope) plus `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` headers.

| Scope | Key | Limit | Rationale |
|---|---|---:|---|
| Default API routes | `jwt.sub \|\| req.ip` | `120 / min` | Protects API while allowing bursts |
| `POST /api/riders/:id/location` | `jwt.sub` | `30 / min` | 5s ping = 12/min -> 2.5x headroom |
| `POST /api/support/ask` | `jwt.sub` | `20 / min` | Protects Bedrock/Gemini token spend |
| Exempt | `/health`, `/ready`, `/docs*`, `/api/payments/webhook`, `/api/eval/*` | Unlimited | Never break eval harness, probes, or webhooks |

*Bonus verification note:* We intentionally tune the per-rider and default limits so the **300-order / 100-rider eval simulator** runs with zero false `429`s, while a tight test burst against `/api/orders` or `/api/support/ask` visibly triggers `429` with `Retry-After`.
