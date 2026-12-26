SET lock_timeout = '2s';
-- The project owns the ledger. Erasing a former caller must not reopen a key.
ALTER TABLE storyboard_closed_keys
  DROP CONSTRAINT storyboard_closed_keys_owner_id_fkey,
  ALTER COLUMN owner_id DROP NOT NULL,
  ADD CONSTRAINT storyboard_closed_keys_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES "user"(id) ON DELETE SET NULL,
  ADD COLUMN legacy_fingerprint boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT storyboard_project_operation UNIQUE (project_id, operation_id);

ALTER TABLE storyboard_scene_origins
  DROP CONSTRAINT storyboard_scene_origins_operation_id_fkey,
  ADD FOREIGN KEY (project_id, operation_id)
    REFERENCES storyboard_closed_keys(project_id, operation_id) ON DELETE CASCADE;
ALTER TABLE storyboard_put_audit
  DROP CONSTRAINT storyboard_put_audit_operation_id_fkey,
  ADD FOREIGN KEY (project_id, operation_id)
    REFERENCES storyboard_closed_keys(project_id, operation_id) ON DELETE CASCADE;
ALTER TABLE storyboard_reports
  DROP CONSTRAINT storyboard_reports_operation_id_fkey,
  ADD FOREIGN KEY (project_id, operation_id)
    REFERENCES storyboard_closed_keys(project_id, operation_id) ON DELETE CASCADE;
-- Keep the single-column FK for measurements without a project ID.
ALTER TABLE storyboard_http_measurements
  ADD FOREIGN KEY (project_id, operation_id)
    REFERENCES storyboard_closed_keys(project_id, operation_id) ON DELETE CASCADE;

ALTER TABLE storyboard_operation_metrics
  ADD CONSTRAINT storyboard_cached_input CHECK (
    cached_tokens IS NULL OR
    (input_tokens IS NOT NULL AND cached_tokens BETWEEN 0 AND input_tokens)
  );
