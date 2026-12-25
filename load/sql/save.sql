\set slot 2 * :client_id + random(0, 1)
BEGIN;
SELECT b.revision AS rev, p.id AS project FROM load_clients c
JOIN projects p ON p.id=c.project_id AND p.owner_id=c.owner_id
JOIN storyboards b ON b.project_id=p.id WHERE c.slot=:slot FOR SHARE OF p
\gset
UPDATE storyboards SET revision=revision+1,
  document=jsonb_set(document,'{scenes,0,description}',to_jsonb('frame-' || revision::text))
WHERE project_id=(SELECT project_id FROM load_clients WHERE slot=:slot) AND revision=:rev RETURNING revision AS saved
\gset
UPDATE storyboard_scene_origins SET revision=:saved, edited_manually=true
WHERE project_id=(SELECT project_id FROM load_clients WHERE slot=:slot) AND revision=:rev;
INSERT INTO storyboard_put_audit(project_id,revision,scene_id,operation_id,request_id,
  hmac_version,script_hmac,scene_hmac)
SELECT b.project_id,b.revision,o.scene_id,o.operation_id,r.id,
  'synthetic',encode(sha256(convert_to(b.document->>'script','UTF8')),'hex'),
  encode(sha256(convert_to(s::text,'UTF8')),'hex')
FROM storyboards b CROSS JOIN LATERAL jsonb_array_elements(b.document->'scenes') s
JOIN storyboard_scene_origins o ON o.scene_id=(s->>'id')::uuid
CROSS JOIN (SELECT gen_random_uuid() AS id) r
WHERE o.project_id=b.project_id AND b.project_id=(SELECT project_id FROM load_clients WHERE slot=:slot) AND b.revision=:saved;
COMMIT;
