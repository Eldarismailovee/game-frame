SET lock_timeout = '2s';
CREATE UNLOGGED TABLE IF NOT EXISTS auth_limits (
  bucket text PRIMARY KEY,
  attempts int NOT NULL,
  expires timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_limits_expiry ON auth_limits(expires);
