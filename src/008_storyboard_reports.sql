SET lock_timeout = '2s';
CREATE TABLE storyboard_reports (
  report_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  operation_id uuid NOT NULL REFERENCES storyboard_closed_keys(operation_id) ON DELETE CASCADE,
  scene_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('inaccurate','unsafe','irrelevant','other')),
  recipient text NOT NULL CHECK (recipient ~ '^[a-zA-Z0-9_-]{1,64}$'),
  status text NOT NULL CHECK (status IN ('pending','accepted','unconfirmed')),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  accepted_at timestamptz,
  UNIQUE(project_id,operation_id,scene_id,reason),
  CHECK ((status='accepted') = (accepted_at IS NOT NULL))
);
CREATE INDEX storyboard_reports_operation ON storyboard_reports(operation_id);
CREATE INDEX storyboard_reports_inbox ON storyboard_reports(recipient,status,created_at);
