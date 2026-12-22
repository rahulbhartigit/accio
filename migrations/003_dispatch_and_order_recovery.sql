-- A missing deadline means the order can be dispatched immediately.
ALTER TABLE orders ADD COLUMN next_dispatch_at TIMESTAMPTZ;
CREATE INDEX idx_orders_dispatch_due ON orders (next_dispatch_at, ready_at)
  WHERE status = 'READY' AND assigned_rider_id IS NULL;
CREATE INDEX idx_idempotency_expiry ON idempotency_keys (expires_at);

-- Older late-success events only updated the payment side of a refund.
UPDATE orders o
SET payment_status = 'REFUNDED', version = version + 1, updated_at = NOW()
FROM payments p
WHERE p.order_id = o.id AND p.status = 'REFUNDED'
  AND o.status = 'CANCELLED' AND o.payment_status = 'PENDING';
