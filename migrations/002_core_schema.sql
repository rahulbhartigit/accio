CREATE TYPE order_status AS ENUM (
  'PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'
);

CREATE TYPE payment_status AS ENUM (
  'PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'
);

CREATE TYPE dispatch_state AS ENUM (
  'IDLE', 'SEARCHING', 'OFFERED', 'ASSIGNED', 'ESCALATED'
);

CREATE TYPE offer_status AS ENUM (
  'CREATED', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED'
);

CREATE TYPE delay_reason AS ENUM (
  'NONE', 'PAYMENT_DELAY', 'RESTAURANT_PREP_DELAY', 'NO_RIDER_AVAILABLE', 'RIDER_SLOW', 'OTHER'
);

CREATE TABLE orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES users(id),
  restaurant_id UUID NOT NULL REFERENCES restaurants(id),
  assigned_rider_id UUID REFERENCES riders(id),
  status order_status NOT NULL DEFAULT 'PLACED',
  payment_status payment_status NOT NULL DEFAULT 'PENDING',
  dispatch_state dispatch_state NOT NULL DEFAULT 'IDLE',
  total INTEGER NOT NULL CHECK (total >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  pickup_lat DOUBLE PRECISION NOT NULL CHECK (pickup_lat BETWEEN -90 AND 90),
  pickup_lng DOUBLE PRECISION NOT NULL CHECK (pickup_lng BETWEEN -180 AND 180),
  dropoff_lat DOUBLE PRECISION NOT NULL CHECK (dropoff_lat BETWEEN -90 AND 90),
  dropoff_lng DOUBLE PRECISION NOT NULL CHECK (dropoff_lng BETWEEN -180 AND 180),
  eta_minutes DOUBLE PRECISION,
  dispatch_attempts INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_attempts >= 0),
  dispatch_round INTEGER NOT NULL DEFAULT 1 CHECK (dispatch_round >= 1),
  cancelled_reason TEXT,
  cancelled_by UUID REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1,
  paid_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  assigned_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_orders_customer_created ON orders (customer_id, created_at DESC);
CREATE INDEX idx_orders_restaurant_status ON orders (restaurant_id, status);
CREATE INDEX idx_orders_assigned_active ON orders (assigned_rider_id) WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX idx_orders_dispatch_sweep ON orders (status, dispatch_state, ready_at)
  WHERE status = 'READY' AND assigned_rider_id IS NULL;

CREATE TABLE order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price INTEGER NOT NULL CHECK (unit_price >= 0)
);

CREATE INDEX idx_order_items_order ON order_items (order_id);

CREATE TABLE order_status_history (
  id BIGSERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status order_status,
  to_status order_status NOT NULL,
  actor_id UUID REFERENCES users(id),
  actor_role TEXT NOT NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_order_history_order ON order_status_history (order_id, created_at ASC);

CREATE TABLE offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES riders(id),
  status offer_status NOT NULL DEFAULT 'CREATED',
  attempt_round INTEGER NOT NULL DEFAULT 1,
  distance_km DOUBLE PRECISION NOT NULL CHECK (distance_km >= 0),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Hard DB correctness backstops
CREATE UNIQUE INDEX uq_offers_one_active_per_order
  ON offers (order_id) WHERE status = 'CREATED';

CREATE UNIQUE INDEX uq_offers_one_accepted_per_order
  ON offers (order_id) WHERE status = 'ACCEPTED';

CREATE UNIQUE INDEX uq_offers_order_rider_round
  ON offers (order_id, rider_id, attempt_round);

CREATE INDEX idx_offers_rider_active
  ON offers (rider_id, created_at DESC) WHERE status = 'CREATED';

CREATE INDEX idx_offers_created_expires
  ON offers (expires_at ASC) WHERE status = 'CREATED';

CREATE TABLE payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  provider_event_id TEXT UNIQUE,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  status payment_status NOT NULL DEFAULT 'PENDING',
  paid_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE payment_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  order_id UUID,
  amount INTEGER,
  payload_hash TEXT NOT NULL,
  processing_result TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE idempotency_keys (
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  response_status INTEGER,
  response_body JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '24 hours',
  PRIMARY KEY (actor_id, idempotency_key)
);

CREATE TABLE rider_location_history (
  id BIGSERIAL PRIMARY KEY,
  rider_id UUID NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  recorded_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_rider_loc_hist_rider_time ON rider_location_history (rider_id, recorded_at DESC);

CREATE TABLE delay_classifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  reason delay_reason NOT NULL,
  confidence DOUBLE PRECISION NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  evidence JSONB NOT NULL,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_delay_class_order ON delay_classifications (order_id, created_at DESC);
