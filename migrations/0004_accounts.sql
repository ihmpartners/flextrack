-- Multi-user accounts and paid cloud storage.
-- Existing shifts are kept under the placeholder owner 'legacy' and move to
-- the OWNER_EMAIL account when that account is created.

CREATE TABLE IF NOT EXISTS users (
  id               TEXT PRIMARY KEY,
  email            TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password         TEXT NOT NULL,              -- pbkdf2$<iterations>$<salt>$<hash>
  created_at       INTEGER NOT NULL,
  comped           INTEGER NOT NULL DEFAULT 0, -- 1 = free cloud storage (the owner)
  stripe_customer  TEXT,
  sub_id           TEXT,
  sub_status       TEXT,                       -- Stripe status: active, trialing, past_due, canceled…
  sub_period_end   INTEGER,                    -- ms
  sub_event_at     INTEGER NOT NULL DEFAULT 0, -- Stripe event time, to ignore out-of-order webhooks
  failed_logins    INTEGER NOT NULL DEFAULT 0,
  locked_until     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS users_customer ON users (stripe_customer);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,                -- SHA-256 of the token the phone holds
  user_id     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);

CREATE TABLE shifts_v2 (
  user_id      TEXT NOT NULL,
  id           TEXT NOT NULL,
  date         TEXT NOT NULL,
  station      TEXT NOT NULL DEFAULT '',
  start_miles  INTEGER,
  end_miles    INTEGER,
  parcels      INTEGER,
  fuel_litres  REAL,
  fuel_cost    REAL,
  notes        TEXT NOT NULL DEFAULT '',
  deleted      INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,
  synced_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);

INSERT INTO shifts_v2 (user_id, id, date, station, start_miles, end_miles, parcels, fuel_litres, fuel_cost, notes, deleted, updated_at, synced_at)
  SELECT 'legacy', id, date, station, start_miles, end_miles, parcels, fuel_litres, fuel_cost, notes, deleted, updated_at, synced_at FROM shifts;

DROP TABLE shifts;
ALTER TABLE shifts_v2 RENAME TO shifts;
CREATE INDEX IF NOT EXISTS shifts_user_synced ON shifts (user_id, synced_at);
