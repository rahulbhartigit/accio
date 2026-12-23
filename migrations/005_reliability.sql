ALTER TYPE offer_status ADD VALUE 'REASSIGNED';
ALTER TABLE orders ADD COLUMN offline_since timestamptz, ADD COLUMN watchdog_checked_at timestamptz;
CREATE INDEX idx_watchdog_due ON orders (watchdog_checked_at NULLS FIRST, id)
  WHERE assigned_rider_id IS NOT NULL AND status IN ('READY','PICKED_UP');

CREATE TABLE delivery_alerts (
  order_id uuid PRIMARY KEY REFERENCES orders ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES riders,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz
);

CREATE TABLE order_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders ON DELETE CASCADE,
  version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('status','payment','offer')),
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  published_at timestamptz,
  UNIQUE (order_id,version,kind)
);
CREATE INDEX idx_outbox_due ON order_outbox (due_at,id) WHERE published_at IS NULL;
CREATE INDEX idx_outbox_order ON order_outbox (order_id,id) WHERE published_at IS NULL;

ALTER TABLE rider_location_history ADD COLUMN sample_id uuid UNIQUE;
