SET lock_timeout = '2s';
-- No changes to storyboards.document or to the previous server's INSERT shape.
CREATE TABLE storyboard_closed_keys (
  operation_id uuid PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner_id text REFERENCES "user"(id) ON DELETE SET NULL,
  key_hash text NOT NULL,
  fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('SUCCEEDED','FAILED','UNKNOWN_EXPIRED')),
  closed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  -- Membership only. Once evidence expires these tags cannot confer AI attribution.
  scene_tags text[] NOT NULL DEFAULT '{}',
  UNIQUE (project_id, key_hash)
);
CREATE INDEX storyboard_closed_owner ON storyboard_closed_keys(owner_id);

CREATE TABLE storyboard_scene_evidence (
  operation_id uuid NOT NULL REFERENCES storyboard_closed_keys(operation_id) ON DELETE CASCADE,
  scene_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('ai','demo')),
  content_hash text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '48 hours',
  PRIMARY KEY (operation_id,scene_id)
);
CREATE INDEX storyboard_evidence_expiry ON storyboard_scene_evidence(expires_at);

CREATE TABLE storyboard_scene_origins (
  project_id text NOT NULL REFERENCES storyboards(project_id) ON DELETE CASCADE,
  scene_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('manual','ai','demo','unknown')),
  operation_id uuid REFERENCES storyboard_closed_keys(operation_id) ON DELETE CASCADE,
  edited_manually boolean NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  PRIMARY KEY (project_id,scene_id),
  CHECK ((source IN ('ai','demo')) = (operation_id IS NOT NULL))
);
CREATE INDEX storyboard_origin_operation ON storyboard_scene_origins(operation_id);
