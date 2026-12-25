\set slot 2 * :client_id + random(0, 1)
SELECT b.document,b.revision,
  (SELECT jsonb_object_agg(o.scene_id,o.source) FROM storyboard_scene_origins o
   WHERE o.project_id=b.project_id AND o.revision=b.revision) AS origins
FROM load_clients c JOIN projects p ON p.id=c.project_id AND p.owner_id=c.owner_id
JOIN storyboards b ON b.project_id=p.id WHERE c.slot=:slot;
