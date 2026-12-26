SET lock_timeout = '2s';
-- Optional detail rows. Never backfill historical calls with today's bundle.
CREATE TABLE storyboard_operation_metrics (
  operation_id uuid PRIMARY KEY REFERENCES storyboard_closed_keys(operation_id) ON DELETE CASCADE,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  request_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('generate','regenerate')),
  source text NOT NULL CHECK (source IN ('ai','demo')),
  base_revision integer NOT NULL CHECK (base_revision >= 0),
  requested_model text, actual_model text,
  prompt_version text, schema_version text, bundle_sha256 text,
  provider_request_id text, provider_response_id text,
  provider_status smallint CHECK (provider_status BETWEEN 100 AND 599),
  sdk_ms double precision CHECK (sdk_ms >= 0),
  input_tokens integer CHECK (input_tokens >= 0),
  output_tokens integer CHECK (output_tokens >= 0),
  cached_tokens integer CHECK (cached_tokens BETWEEN 0 AND input_tokens),
  failure_category text,
  hmac_version text, input_hmac text, output_hmac text
);
CREATE INDEX storyboard_metrics_time ON storyboard_operation_metrics(recorded_at);

CREATE TABLE storyboard_http_measurements (
  request_id uuid PRIMARY KEY,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  route_template text NOT NULL,
  method text NOT NULL CHECK (method IN ('GET','POST','PUT')),
  handling_kind text NOT NULL CHECK (handling_kind IN ('new','replay','read','save','rejected')),
  status_code smallint NOT NULL CHECK (status_code BETWEEN 100 AND 599),
  http_ms double precision NOT NULL CHECK (http_ms >= 0),
  operation_id uuid REFERENCES storyboard_closed_keys(operation_id) ON DELETE CASCADE,
  project_id text REFERENCES projects(id) ON DELETE CASCADE,
  CHECK (project_id IS NOT NULL OR operation_id IS NOT NULL)
);
CREATE INDEX storyboard_http_time ON storyboard_http_measurements(recorded_at);
CREATE INDEX storyboard_http_operation ON storyboard_http_measurements(operation_id);
CREATE INDEX storyboard_http_project ON storyboard_http_measurements(project_id);

CREATE TABLE storyboard_put_audit (
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  scene_id uuid NOT NULL,
  operation_id uuid REFERENCES storyboard_closed_keys(operation_id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  prompt_version text, schema_version text, bundle_sha256 text,
  hmac_version text NOT NULL,
  script_hmac text NOT NULL,
  scene_hmac text NOT NULL,
  PRIMARY KEY(project_id,revision,scene_id)
);
CREATE INDEX storyboard_audit_time ON storyboard_put_audit(recorded_at);
CREATE INDEX storyboard_audit_operation ON storyboard_put_audit(operation_id);
