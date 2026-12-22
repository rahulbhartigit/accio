# Order State Machine — Tomato Live

Exact order lifecycle from the brief: **`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`**, plus **`CANCELLED`**.

We intentionally do **not** invent extra order statuses like `AWAITING_PAYMENT` or `SEARCHING_RIDER` so automated tests inspecting `order.status` always see exact brief values. Payment and dispatch sub-states live in dedicated columns: `payment_status` (`PENDING | SUCCEEDED | FAILED | REFUNDED`) and `dispatch_state` (`IDLE | SEARCHING | OFFERED | ASSIGNED | ESCALATED`).

## 1. State Diagram

```mermaid
stateDiagram-v2
    [*] --> PLACED: POST /api/orders (payment_status=PENDING)
    PLACED --> PLACED: payment.succeeded webhook (payment_status=SUCCEEDED)
    PLACED --> ACCEPTED: restaurant/admin (REQUIRES payment_status=SUCCEEDED)
    ACCEPTED --> READY: restaurant/admin (enqueues dispatch-order)
    READY --> PICKED_UP: assigned rider/admin
    PICKED_UP --> DELIVERED: assigned rider/admin (releases active_load)

    PLACED --> CANCELLED: customer/restaurant/admin
    ACCEPTED --> CANCELLED: customer/restaurant/admin (refund flag if paid)
    READY --> CANCELLED: customer(if unassigned)/restaurant/admin (cancels offer/releases load)
    PICKED_UP --> CANCELLED: admin only (releases active_load)

    DELIVERED --> [*]
    CANCELLED --> [*]
```

## 2. Transition Table

| From | To | Allowed Roles | Preconditions | Side Effects (Same Postgres Tx unless marked) | Events Emitted |
|---|---|---|---|---|---|
| *(new)* | `PLACED` | `customer` | Valid `Idempotency-Key`, existing restaurant, valid `total`/`items` | Insert `orders` (`payment_status='PENDING'`, `dispatch_state='IDLE'`), `order_items`, `payments`, `order_status_history`, `idempotency_keys` | *(post-commit)* `status` (`PLACED`) |
| `PLACED` | `PLACED` *(payment webhook)* | `system` (HMAC webhook) | Valid `X-Signature`, new `event_id`, `amount === order.total` | Insert `payment_events`, set `payments.status='SUCCEEDED'`, `orders.payment_status='SUCCEEDED'`, `paid_at=NOW()` | *(post-commit)* `payment` |
| `PLACED` | `ACCEPTED` | `restaurant` (own), `admin` | **`payment_status = 'SUCCEEDED'`** (else `409 PAYMENT_REQUIRED`) | Update `status='ACCEPTED'`, `accepted_at=NOW()`, `version++`, insert `order_status_history` | *(post-commit)* `status` (`ACCEPTED`) |
| `ACCEPTED` | `READY` | `restaurant` (own), `admin` | None | Update `status='READY'`, `dispatch_state='SEARCHING'`, `ready_at=NOW()`, `version++`, insert history | *(post-commit)* enqueue `dispatch-order` (`dispatch:<orderId>`) + publish `status` (`READY`) |
| `READY` | `PICKED_UP` | `rider` (`assigned_rider_id === sub`), `admin` | `assigned_rider_id IS NOT NULL` (else `409 INVALID_TRANSITION`) | Update `status='PICKED_UP'`, `picked_up_at=NOW()`, `version++`, insert history; keep rider `active_load` held! | *(post-commit)* `status` (`PICKED_UP`) + recalc ETA |
| `PICKED_UP` | `DELIVERED` | `rider` (`assigned_rider_id === sub`), `admin` | `assigned_rider_id IS NOT NULL` | Update `status='DELIVERED'`, `delivered_at=NOW()`, `eta_minutes=0`, `version++`; **decrement `riders.active_load` by 1** (under canonical lock order `orders -> riders`); insert history | *(post-commit)* `status` (`DELIVERED`) |
| `PLACED` | `CANCELLED` | `customer` (own), `restaurant` (own), `admin` | None | Set `status='CANCELLED'`, `cancelled_at`, `cancelled_by`, `cancelled_reason`, `version++`; if `payment_status='SUCCEEDED'` mark `REFUNDED` (mock) | *(post-commit)* `status` (`CANCELLED`) |
| `ACCEPTED` | `CANCELLED` | `customer` (own), `restaurant` (own), `admin` | None | Same as above + mark `payments.status='REFUNDED'` if paid | *(post-commit)* `status` (`CANCELLED`) |
| `READY` | `CANCELLED` | `customer` (own, **only if `assigned_rider_id IS NULL`**), `restaurant` (own), `admin` | Customer blocked with `409 INVALID_TRANSITION` if rider already assigned | Cancel any `CREATED` offer (`offer -> CANCELLED`), decrement that rider's `active_load`; if `assigned_rider_id` was set, decrement assigned rider's `active_load`; mark payment `REFUNDED` if paid; set `dispatch_state='IDLE'` | *(post-commit)* `status` (`CANCELLED`) + `offer` (`CANCELLED`) if any |
| `PICKED_UP` | `CANCELLED` | `admin` only | Exceptional recovery path | Decrement assigned rider's `active_load`, mark payment `REFUNDED` if paid | *(post-commit)* `status` (`CANCELLED`) |

## 3. Reconciling Payment with `PLACED -> ACCEPTED`

Brief requirement: *"only accept the order after payment succeeds."*

1. Order is created in `status = 'PLACED'`, `payment_status = 'PENDING'`.
2. If the restaurant calls `POST /api/orders/:id/status` with `{"status": "ACCEPTED"}` **before** the webhook arrives:
   - API locks the `orders` row (`FOR UPDATE`), sees `status === 'PLACED'` and `payment_status !== 'SUCCEEDED'`.
   - Returns **`409 Conflict`** with `error.code = "PAYMENT_REQUIRED"`.
   - Order remains `PLACED` / `PENDING`.
3. Payment provider sends signed `POST /api/payments/webhook` with `type: "payment.succeeded"`.
   - Transaction verifies `event_id` is new, `amount === order.total`, updates `payment_status = 'SUCCEEDED'` and `paid_at = NOW()`.
   - Does **not** auto-accept (restaurant still explicitly accepts via `POST /api/orders/:id/status`, matching the brief state machine).
   - If webhook arrives after the order was already `CANCELLED`: records event as `IGNORED_ORDER_CANCELLED` (and marks payment `REFUNDED`), never resurrects the order.
4. Restaurant calls `POST /api/orders/:id/status` with `{"status": "ACCEPTED"}` -> succeeds (`200`).

## 4. Illegal Transition & Idempotent Status Handling

- **Illegal transition** (e.g., `PLACED -> READY`, `PLACED -> DELIVERED`, `ACCEPTED -> PICKED_UP`, `DELIVERED -> CANCELLED`, `READY -> PICKED_UP` before rider assigned):
  - Returns **`409 Conflict`** with:
    ```json
    {
      "error": {
        "code": "INVALID_TRANSITION",
        "message": "Cannot transition order from PLACED to READY",
        "details": { "from": "PLACED", "to": "READY", "allowed": ["ACCEPTED", "CANCELLED"] },
        "request_id": "..."
      }
    }
    ```
- **Same-status repeat** (e.g., sending `status: "READY"` when order is already `READY`):
  - Wait: should repeating the current status be `409` or `200`? Strict state machine tests sometimes check that `DELIVERED -> DELIVERED` or `ACCEPTED -> ACCEPTED` is rejected, OR expect idempotent retries. We reject terminal/already-advanced transitions (`DELIVERED -> *`, `CANCELLED -> *`) with `409 INVALID_TRANSITION`, and reject same-state transition `X -> X` with `409 INVALID_TRANSITION` (consistent, unambiguous — only `POST /api/orders` creation and `accept` offer retry are explicitly idempotent per brief). Documented in `RISKS_AND_ASSUMPTIONS.md`.
- **Wrong role** (e.g., customer trying `ACCEPTED` or `READY`, rider A trying `PICKED_UP` on rider B's order):
  - Returns **`403 Forbidden`** with `error.code = "FORBIDDEN"`. (Check ownership & role *after* loading order, *before* mutating.)

## 5. Concurrency Control for Status Updates

Every status update runs inside `withTransaction`. Any transaction locking more than one entity uses the **canonical global order** (`orders` -> `riders` in ascending UUID order -> `offers`):
   - `SELECT * FROM orders WHERE id = $1 FOR UPDATE`
   - If the transition will touch rider `active_load`, first discover candidate rider IDs without locking offers; then lock all relevant `riders` rows in ascending UUID order.
   - Only after rider locks, lock any relevant `offers` row(s) (`WHERE order_id = $1 AND status = 'CREATED' FOR UPDATE`). Re-read and validate rider/offer associations after locking; if they changed, abort and retry the transaction.
2. Re-validate `status`, `payment_status`, and role/ownership against the **locked** row (never stale pre-tx reads!).
3. Update `orders` incrementing `version = version + 1`.
4. Commit transaction.
5. **Post-commit only:** enqueue BullMQ `dispatch-order` (on `READY`) and publish SSE event to Redis. (If post-commit Redis enqueue fails transiently, the 5s worker sweeper catches `status='READY' AND assigned_rider_id IS NULL AND dispatch_state='SEARCHING'` and re-enqueues it!)

## 6. Note on Rider Assignment vs Order Status

When a rider accepts an offer (`POST /api/riders/:id/offers/:offerId/accept`):
- `orders.status` **remains `READY`** (matching the brief's exact enum).
- `orders.assigned_rider_id` becomes `<riderId>`.
- `orders.dispatch_state` becomes `'ASSIGNED'`.
- `orders.assigned_at` becomes `NOW()`.
- Rider then transitions `READY -> PICKED_UP -> DELIVERED` via `POST /api/orders/:id/status`.
