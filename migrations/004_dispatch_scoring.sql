ALTER TABLE offers ADD COLUMN allocation_decision JSONB;
CREATE INDEX idx_offers_rider_outcomes ON offers (rider_id, created_at DESC)
  WHERE status IN ('ACCEPTED','DECLINED','EXPIRED');

-- Cover every release path, including cancellations and late accepts.
ALTER TABLE riders ADD COLUMN idle_since TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE FUNCTION reset_rider_idle_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.idle_since = clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER rider_became_idle BEFORE UPDATE OF active_load ON riders
  FOR EACH ROW WHEN (OLD.active_load > 0 AND NEW.active_load = 0)
  EXECUTE FUNCTION reset_rider_idle_time();
