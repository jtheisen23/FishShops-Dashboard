-- When each person last signed in through Cloudflare Access (the Access
-- token's issue time) and last used the dashboard. Written by the Worker on
-- requests; last_seen at most every 10 minutes per person.
CREATE TABLE IF NOT EXISTS user_activity (
  email      TEXT PRIMARY KEY,
  last_login TEXT,   -- ISO timestamp, UTC
  last_seen  TEXT    -- ISO timestamp, UTC
) WITHOUT ROWID;
