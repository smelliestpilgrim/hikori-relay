-- Hikori Relay D1 schema. Apply with:
--   wrangler d1 execute hikori-relay-db --file=./schema.sql
-- (add --remote to apply to the deployed database after `wrangler deploy`)
--
-- Retention: transcripts and replies 20 minutes. Enforced by the Worker's
-- cleanup(), which runs on GET /v1/health and on the hourly
-- scheduled trigger — not on every request.

CREATE TABLE IF NOT EXISTS asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ask_id TEXT UNIQUE NOT NULL,
  transcript TEXT NOT NULL,
  lat REAL,
  lon REAL,
  seconds INTEGER DEFAULT 0,
  tz TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  provider TEXT NOT NULL DEFAULT '',
  direct_error TEXT NOT NULL DEFAULT '',
  direct_model TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asks_status_created ON asks (status, created_at);
CREATE INDEX IF NOT EXISTS idx_asks_created ON asks (created_at);

CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ask_id TEXT UNIQUE NOT NULL,
  reply TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_replies_created ON replies (created_at);

CREATE TABLE IF NOT EXISTS saved (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ask_id TEXT NOT NULL,
  transcript TEXT NOT NULL,
  reply TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saved_created ON saved (created_at);

-- Device transcription (0.3.0, Muse-only): one token per device,
-- rate-limited to 100 transcriptions per device per UTC day.
-- These tables are also created lazily by the Worker
-- (ensureDeviceTables), so no migration step is needed on deploy.
CREATE TABLE IF NOT EXISTS device_tokens (
  token TEXT PRIMARY KEY,
  device_id TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS transcribe_usage (
  token TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (token, day)
);

-- Free trial (0.3.1): 5 asks per device, lifetime.
CREATE TABLE IF NOT EXISTS trial_usage (
  device_id TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);
-- Trial asks carry the owning device_id (added lazily by the
-- Worker with ALTER TABLE; listed here for fresh deploys).
-- ALTER TABLE asks ADD COLUMN device_id TEXT;
