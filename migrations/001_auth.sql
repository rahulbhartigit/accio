CREATE TYPE user_role AS ENUM ('customer', 'restaurant', 'rider', 'admin');

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role user_role NOT NULL,
  default_lat DOUBLE PRECISION CHECK (default_lat BETWEEN -90 AND 90),
  default_lng DOUBLE PRECISION CHECK (default_lng BETWEEN -180 AND 180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_users_default_location_pair CHECK (
    (default_lat IS NULL) = (default_lng IS NULL)
  )
);

CREATE TABLE restaurants (
  id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  prep_eta_minutes INTEGER NOT NULL DEFAULT 10 CHECK (prep_eta_minutes >= 0),
  is_open BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE riders (
  id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_load INTEGER NOT NULL DEFAULT 0,
  last_lat DOUBLE PRECISION,
  last_lng DOUBLE PRECISION,
  last_seen_at TIMESTAMPTZ,
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_riders_load_bounds CHECK (active_load >= 0 AND active_load <= capacity)
);
