SET lock_timeout = '2s';
-- Extend the permanent key ledger without rewriting the response cache or scene FKs.
ALTER TABLE storyboard_closed_keys
  DROP CONSTRAINT storyboard_closed_keys_status_check,
  ADD CONSTRAINT storyboard_operation_status CHECK (status IN
    ('IN_PROGRESS','SUCCEEDED','FAILED','UNKNOWN_EXPIRED')),
  ALTER COLUMN closed_at DROP NOT NULL,
  ALTER COLUMN closed_at DROP DEFAULT,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ADD COLUMN error_code text,
  ADD COLUMN http_status integer,
  ADD COLUMN retry_after text;

UPDATE storyboard_closed_keys SET created_at=closed_at,
  error_code=CASE status WHEN 'FAILED' THEN 'OPERATION_FAILED'
                         WHEN 'UNKNOWN_EXPIRED' THEN 'OUTCOME_UNKNOWN' END,
  http_status=CASE WHEN status='SUCCEEDED' THEN 200 ELSE 409 END;

-- A pre-upgrade reservation without a confirmed outcome must never be resent.
INSERT INTO storyboard_closed_keys
  (operation_id,project_id,owner_id,key_hash,fingerprint,status,created_at,closed_at,error_code,http_status)
SELECT gen_random_uuid(),r.project_id,p.owner_id,
       encode(sha256(convert_to(r.request_key::text,'UTF8')),'hex'),r.fingerprint,
       'UNKNOWN_EXPIRED',r.created_at,statement_timestamp(),'OUTCOME_UNKNOWN',409
FROM storyboard_requests r JOIN projects p ON p.id=r.project_id
WHERE p.owner_id IS NOT NULL
ON CONFLICT (project_id,key_hash) DO NOTHING;

ALTER TABLE storyboard_closed_keys ADD CONSTRAINT storyboard_operation_closed
  CHECK ((status='IN_PROGRESS') = (closed_at IS NULL));
CREATE INDEX storyboard_pending_deadline ON storyboard_closed_keys(created_at)
  WHERE status='IN_PROGRESS';
CREATE INDEX storyboard_cache_expiry ON storyboard_requests(created_at);
