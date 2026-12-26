SET lock_timeout = '2s';
-- The migration supplies the template from examples/storyboard.json.
CREATE TABLE IF NOT EXISTS storyboard_starter (
  singleton boolean PRIMARY KEY CHECK (singleton),
  document jsonb NOT NULL
);

CREATE OR REPLACE FUNCTION provision_storyboard_user() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  starter jsonb;
  project text := gen_random_uuid()::text;
BEGIN
  SELECT document INTO STRICT starter FROM storyboard_starter WHERE singleton;
  INSERT INTO projects(id, owner_id, title)
    VALUES (project, NEW.id, 'Чисто · рекламный ролик');
  INSERT INTO storyboards(project_id, document, revision)
    VALUES (project, starter, 1);
  RETURN NEW;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = '"user"'::regclass
                 AND tgname = 'storyboard_user_provision') THEN
    CREATE TRIGGER storyboard_user_provision AFTER INSERT ON "user"
      FOR EACH ROW EXECUTE FUNCTION provision_storyboard_user();
  END IF;
END $$;
