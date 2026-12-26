SET lock_timeout = '2s';
CREATE TABLE IF NOT EXISTS projects (id text PRIMARY KEY, owner_id text NOT NULL, title text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS storyboards (
  project_id text PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  document jsonb NOT NULL,
  revision integer NOT NULL CHECK (revision > 0)
);
CREATE TABLE IF NOT EXISTS storyboard_requests (
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  request_key uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id, request_key)
);
