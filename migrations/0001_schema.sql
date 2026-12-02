-- Flex Log: one row per shift. Deletes are kept as tombstones (deleted = 1)
-- so every device learns about them on its next sync.
CREATE TABLE IF NOT EXISTS shifts (
  id           TEXT PRIMARY KEY,
  date         TEXT NOT NULL,              -- YYYY-MM-DD
  station      TEXT NOT NULL DEFAULT '',
  start_miles  INTEGER,                    -- odometer at start
  end_miles    INTEGER,                    -- odometer at end (NULL while out)
  parcels      INTEGER,
  fuel_litres  REAL,
  fuel_cost    REAL,                       -- GBP, optional
  notes        TEXT NOT NULL DEFAULT '',
  deleted      INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,           -- ms, set by the device that edited it
  synced_at    INTEGER NOT NULL            -- ms, set by the server when stored
);

CREATE INDEX IF NOT EXISTS shifts_synced_at ON shifts (synced_at);
