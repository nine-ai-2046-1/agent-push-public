-- agent-push :: D1 schema v0.3 (M3 security)
-- rate limiting windows + API key identification / rotation metadata

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket        TEXT NOT NULL,
  window_start  TEXT NOT NULL,
  count         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);

-- `masked` lets the admin list show ap_xxxx…1234 without ever storing the raw key.
ALTER TABLE api_keys ADD COLUMN masked TEXT;
ALTER TABLE api_keys ADD COLUMN rotated_at TEXT;
