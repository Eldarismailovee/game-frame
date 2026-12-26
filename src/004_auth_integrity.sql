SET lock_timeout = '2s';
-- Preserve historical projects without granting access to a future matching ID.
ALTER TABLE projects
  ADD COLUMN legacy_owner_id text,
  ALTER COLUMN owner_id DROP NOT NULL;

UPDATE projects AS p SET legacy_owner_id = owner_id, owner_id = NULL
WHERE NOT EXISTS (SELECT 1 FROM "user" AS u WHERE u.id = p.owner_id);

ALTER TABLE projects
  ADD CONSTRAINT projects_single_owner CHECK (num_nonnulls(owner_id, legacy_owner_id) = 1),
  ADD CONSTRAINT projects_owner_fk FOREIGN KEY (owner_id) REFERENCES "user"(id) ON DELETE CASCADE;
CREATE INDEX projects_owner_idx ON projects(owner_id);

-- The local counters may reset after a crash. Keep auth sessions and projects logged.
ALTER TABLE auth_limits SET UNLOGGED;

-- Better Auth stores either a literal reset user ID or a WebAuthn challenge.
CREATE FUNCTION storyboard_verification_owner(payload text) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  challenge jsonb;
BEGIN
  IF payload !~ '^[[:space:]]*\{' THEN
    RETURN payload;
  END IF;
  challenge := payload::jsonb;
  IF challenge->>'type' IN ('registration', 'authentication') THEN
    RETURN NULLIF(challenge #>> '{userData,id}', '');
  END IF;
  RETURN NULL;
EXCEPTION WHEN data_exception THEN
  RETURN NULL;
END $$;

CREATE INDEX verification_owner_idx ON verification
  USING hash (storyboard_verification_owner(value));

CREATE OR REPLACE FUNCTION erase_storyboard_user() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM verification WHERE storyboard_verification_owner(value) = OLD.id;
  RETURN OLD;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = '"user"'::regclass
                 AND tgname = 'storyboard_user_erasure') THEN
    CREATE TRIGGER storyboard_user_erasure BEFORE DELETE ON "user"
      FOR EACH ROW EXECUTE FUNCTION erase_storyboard_user();
  END IF;
END $$;
