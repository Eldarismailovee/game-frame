import type { Signer } from "./telemetry.ts";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { z } from "zod";
import {
  putStoryboard,
  storyboard,
  storyboardResponse,
  type sceneOrigin,
} from "../release/storyboard.mts";
import { Failure, type Board, type Card } from "./model.ts";

type Origin = z.infer<typeof sceneOrigin>;
type Document = z.infer<typeof storyboardResponse>;
type Put = z.infer<typeof putStoryboard>;
type Source = "ai" | "demo";
const unknown: Origin = {
  source: "unknown",
  operationId: null,
  editedManually: false,
};
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const tag = (operation: string, id: string) =>
  digest(operation + ":" + id);
const content = (card: Card) =>
  digest(
    JSON.stringify([card.description, card.durationSec, card.imagePrompt]),
  );

export async function readDocument(
  db: PoolClient,
  project: string,
): Promise<Document | null> {
  // Join at the same revision, including when an older server wrote the document.
  const {
    rows: [row],
  } = await db.query(
    `SELECT b.document,b.revision,
       (SELECT jsonb_object_agg(o.scene_id,jsonb_build_object(
         'source',o.source,'operationId',o.operation_id,'editedManually',o.edited_manually))
        FROM storyboard_scene_origins o
        WHERE o.project_id=b.project_id AND o.revision=b.revision) AS origins
     FROM storyboards b WHERE b.project_id=$1`,
    [project],
  );
  if (!row) return null;
  const board = storyboard.parse({ ...row.document, revision: row.revision });
  const provenance = Object.fromEntries(
    board.scenes.map((s) => [s.id, row.origins?.[s.id] ?? unknown]),
  );
  return storyboardResponse.parse({ ...board, provenance });
}

export function checkComposition(current: Board | null, board: Board) {
  if (board.revision !== (current?.revision ?? 0))
    throw new Failure(409, "CONFLICT");
  if (!current) return;
  const positions = new Map(current.scenes.map((s, i) => [s.id, i]));
  let last = -1;
  for (const scene of board.scenes) {
    const index = positions.get(scene.id);
    if (index === undefined) last = Infinity;
    else if (index <= last) throw new Failure(422, "INVALID_SCENE_ORDER");
    else last = index;
  }
}

async function resolveOrigins(
  db: PoolClient,
  owner: string,
  project: string,
  current: Document | null,
  board: Put,
) {
  const links = new Map(
    board.operations?.map((ref) => [ref.sceneId, ref.operationId]),
  );
  const previous = new Map(current?.scenes.map((s) => [s.id, s]));
  // Legacy clients do not echo operation IDs. Recover only evidence from
  // the same project and owner, without overriding a saved attribution.
  if (board.operations === undefined) {
    const added = board.scenes.filter((s) => !previous.has(s.id));
    if (added.length) {
      const { rows } = await db.query(
        `SELECT DISTINCT ON (e.scene_id) e.scene_id,e.operation_id
         FROM storyboard_closed_keys c JOIN storyboard_scene_evidence e USING(operation_id)
         WHERE c.project_id=$1 AND c.owner_id=$2 AND c.status='SUCCEEDED'
           AND e.scene_id=ANY($3::uuid[])
         ORDER BY e.scene_id,c.closed_at DESC`,
        [project, owner, added.map((s) => s.id)],
      );
      for (const row of rows) links.set(row.scene_id, row.operation_id);
    }
  }
  const origins: Record<string, Origin> = {};
  const { rows } = links.size
    ? await db.query(
        `SELECT c.operation_id,c.scene_tags,e.scene_id,e.source,e.content_hash,
            e.expires_at > statement_timestamp() AS valid
     FROM storyboard_closed_keys c
     LEFT JOIN storyboard_scene_evidence e ON e.operation_id=c.operation_id
     WHERE c.project_id=$1 AND c.owner_id=$2 AND c.status='SUCCEEDED'
       AND c.operation_id=ANY($3::uuid[])`,
        [project, owner, [...links.values()]],
      )
    : { rows: [] };
  for (const card of board.scenes) {
    const prior = current?.provenance[card.id];
    const operationId = links.get(card.id);
    // Membership survives evidence cleanup. A fabricated pair must never look expired.
    const proof = rows.find(
      (r) => r.operation_id === operationId && r.scene_id === card.id,
    );
    if (
      operationId &&
      operationId !== prior?.operationId &&
      !proof &&
      !rows.some(
        (r) =>
          r.operation_id === operationId &&
          r.scene_tags.includes(tag(operationId, card.id)),
      )
    )
      throw new Failure(422, "INVALID_OPERATION");
    if (!operationId || operationId === prior?.operationId) {
      origins[card.id] = prior
        ? {
            ...prior,
            editedManually:
              prior.editedManually ||
              content(previous.get(card.id)!) !== content(card),
          }
        : { source: "manual", operationId: null, editedManually: false };
      continue;
    }
    origins[card.id] = proof?.valid
      ? {
          source: proof.source,
          operationId,
          editedManually: proof.content_hash !== content(card),
        }
      : unknown;
  }
  return origins;
}

export async function saveDocument(
  db: PoolClient,
  owner: string,
  project: string,
  current: Document | null,
  body: unknown,
  signer: Signer,
  requestId: string,
) {
  const board = putStoryboard.parse(body);
  checkComposition(current, board);
  const provenance = await resolveOrigins(db, owner, project, current, board);
  const { revision, script, scenes } = board;
  const document = { script, scenes };
  const result =
    revision === 0
      ? await db.query(
          "INSERT INTO storyboards(project_id,document,revision) VALUES ($1,$2,1) ON CONFLICT DO NOTHING",
          [project, document],
        )
      : await db.query(
          "UPDATE storyboards SET document=$2,revision=revision+1 WHERE project_id=$1 AND revision=$3",
          [project, document, revision],
        );
  if (!result.rowCount) throw new Failure(409, "CONFLICT");
  await db.query(
    "DELETE FROM storyboard_scene_origins WHERE project_id=$1 AND NOT (scene_id=ANY($2::uuid[]))",
    [project, scenes.map((s) => s.id)],
  );
  await db.query(
    `INSERT INTO storyboard_scene_origins(project_id,scene_id,source,operation_id,edited_manually,revision)
     SELECT $1,key::uuid,value->>'source',(value->>'operationId')::uuid,(value->>'editedManually')::boolean,$3
     FROM jsonb_each($2::jsonb)
     ON CONFLICT(project_id,scene_id) DO UPDATE SET source=excluded.source,
       operation_id=excluded.operation_id,edited_manually=excluded.edited_manually,revision=excluded.revision`,
    [project, provenance, revision + 1],
  );
  // No content goes into the audit query. Historical links survive edits and removals.
  const signatures = Object.fromEntries(
    scenes.map(({ id, description, durationSec, imagePrompt }) => [
      id,
      signer.sign(
        "scene",
        JSON.stringify([id, description, durationSec, imagePrompt]),
      ),
    ]),
  );
  await db.query(
    `INSERT INTO storyboard_put_audit
    (project_id,revision,scene_id,operation_id,request_id,prompt_version,schema_version,bundle_sha256,
      hmac_version,script_hmac,scene_hmac)
    SELECT o.project_id,o.revision,o.scene_id,o.operation_id,$3,m.prompt_version,m.schema_version,m.bundle_sha256,
      $4,$5,($6::jsonb)->>o.scene_id::text
    FROM storyboard_scene_origins o LEFT JOIN storyboard_operation_metrics m USING(operation_id)
    WHERE o.project_id=$1 AND o.revision=$2`,
    [
      project,
      revision + 1,
      requestId,
      signer.version,
      signer.sign("script", script),
      signatures,
    ],
  );
  return storyboardResponse.parse({
    ...document,
    revision: revision + 1,
    provenance,
  });
}

export async function recordEvidence(
  db: PoolClient,
  id: string,
  source: Source,
  cards: Card[],
) {
  await db.query(
    `INSERT INTO storyboard_scene_evidence(operation_id,scene_id,source,content_hash)
       SELECT $1,scene_id,$2,content_hash FROM unnest($3::uuid[],$4::text[]) AS items(scene_id,content_hash)`,
    [id, source, cards.map((s) => s.id), cards.map(content)],
  );
}

export async function cleanupEvidence(db: Pool | PoolClient) {
  return db.query(`DELETE FROM storyboard_scene_evidence
    WHERE (operation_id,scene_id) IN (
      SELECT operation_id,scene_id FROM storyboard_scene_evidence
      WHERE expires_at<=statement_timestamp() ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
    )`);
}
