ALTER TABLE orders
  ADD COLUMN shortage_minutes integer NOT NULL DEFAULT 0 CHECK (shortage_minutes BETWEEN 0 AND 30),
  ADD COLUMN incentive_points integer NOT NULL DEFAULT 0 CHECK (incentive_points BETWEEN 0 AND 100),
  ADD COLUMN prep_checked_at timestamptz;
CREATE INDEX idx_prep_candidates ON orders (prep_checked_at NULLS FIRST, accepted_at)
  WHERE status = 'ACCEPTED';
