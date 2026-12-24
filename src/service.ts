import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { generation, scene, storyboard } from "../release/storyboard.mts";
import { Failure, type Generator, type Board } from "./model.ts";

export function service(db: Pool, generate: Generator) {
  async function read(project: string): Promise<Board | null> {
    const { rows } = await db.query(
      "SELECT document, revision FROM storyboards WHERE project_id=$1",
      [project],
    );
    return rows.length
      ? storyboard.parse({ ...rows[0].document, revision: rows[0].revision })
      : null;
  }

  return async (
    project: string,
    action: "read" | "save" | "generate" | "regenerate",
    body: unknown,
    key?: string,
    targetId?: string,
    signal?: AbortSignal,
  ) => {
    const current = await read(project);
    if (action === "read") return current;
    const board = action === "generate" ? null : storyboard.parse(body);
    if (
      board &&
      (board.revision !== (current?.revision ?? 0) ||
        (current &&
          (board.scenes.length !== current.scenes.length ||
            board.scenes.some((s, i) => s.id !== current.scenes[i].id))))
    )
      throw new Failure(409, "CONFLICT");

    if (action === "save" && board) {
      const { revision, ...document } = board;
      const result =
        revision === 0
          ? await db.query(
              "INSERT INTO storyboards VALUES ($1,$2,1) ON CONFLICT DO NOTHING",
              [project, document],
            )
          : await db.query(
              "UPDATE storyboards SET document=$2, revision=revision+1 WHERE project_id=$1 AND revision=$3",
              [project, document, revision],
            );
      if (!result.rowCount) throw new Failure(409, "CONFLICT");
      return { ...document, revision: revision + 1 };
    }
    if (!board && current) throw new Failure(409, "CONFLICT");
    const script =
      board?.script ?? storyboard.pick({ script: true }).parse(body).script;
    const index = board?.scenes.findIndex((s) => s.id === targetId) ?? -1;
    if (board && index < 0) throw new Failure(422, "INVALID_TARGET");
    const input = board
      ? {
          script,
          target: board.scenes[index],
          position: index + 1,
          neighbors: board.scenes
            .filter((_, i) => Math.abs(i - index) === 1)
            .map((s) => s.description),
        }
      : { script };
    z.uuidv4().parse(key);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([action, targetId, board ?? script]))
      .digest("hex");
    await db.query(
      "DELETE FROM storyboard_requests WHERE created_at < now()-interval '1 hour'",
    );
    signal?.throwIfAborted();
    const claim = await db.query(
      "INSERT INTO storyboard_requests(project_id,request_key,fingerprint) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [project, key, fingerprint],
    );
    if (!claim.rowCount) {
      const {
        rows: [prior],
      } = await db.query(
        "SELECT *, created_at < now()-interval '2 minutes' AS expired FROM storyboard_requests WHERE project_id=$1 AND request_key=$2",
        [project, key],
      );
      if (!prior || prior.fingerprint !== fingerprint)
        throw new Failure(409, "IDEMPOTENCY_CONFLICT");
      if (prior.result?.error === "OUTCOME_UNKNOWN")
        throw new Failure(409, "OUTCOME_UNKNOWN");
      if (!prior.result)
        throw new Failure(
          409,
          prior.expired ? "OUTCOME_UNKNOWN" : "IN_PROGRESS",
        );
      return prior.result;
    }
    let output;
    const started = !signal?.aborted;
    try {
      signal?.throwIfAborted();
      const raw = await generate(input, signal);
      const parsed = (board ? scene : generation).safeParse(raw);
      if (!parsed.success) throw new Failure(502, "INVALID_OUTPUT");
      output = parsed.data;
    } catch (error) {
      // A lost connection can leave an accepted request running upstream.
      const uncertain =
        started &&
        (!(error instanceof Failure) ||
          ["TIMEOUT", "CANCELLED", "PROVIDER_ERROR"].includes(error.message));
      await db.query(
        uncertain
          ? `UPDATE storyboard_requests SET result='{"error":"OUTCOME_UNKNOWN"}'::jsonb
             WHERE project_id=$1 AND request_key=$2 AND result IS NULL`
          : "DELETE FROM storyboard_requests WHERE project_id=$1 AND request_key=$2 AND result IS NULL",
        [project, key],
      );
      throw error;
    }
    const result =
      "scenes" in output
        ? {
            script,
            revision: 0,
            scenes: output.scenes.map((s) => ({ ...s, id: randomUUID() })),
          }
        : { ...output, id: targetId };
    await db.query(
      "UPDATE storyboard_requests SET result=$3 WHERE project_id=$1 AND request_key=$2",
      [project, key, result],
    );
    return result;
  };
}
