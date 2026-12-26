import {
  auditSigner,
  CallMetrics,
  category,
  logEvent,
  requestTrace,
  type RequestTrace,
} from "./telemetry.ts";
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import {
  generation,
  scene,
  storyboard,
  storyboardResponse,
} from "../release/storyboard.mts";
import { checkComposition, readDocument, saveDocument } from "./provenance.ts";
import { legacyFingerprint } from "./legacy-operations.ts";
import { reserve, lookup, finish, replay, type Outcome } from "./operations.ts";
import { Failure, type Generator } from "./model.ts";

export async function withOwnedProject<T>(
  pool: Pool,
  owner: string,
  project: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const access = await client.query(
      "SELECT 1 FROM projects WHERE id=$1 AND owner_id=$2 FOR SHARE",
      [project, owner],
    );
    if (!access.rowCount) throw new Failure(404, "NOT_FOUND");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function fingerprintFor(
  owner: string,
  action: string,
  targetId: string | undefined,
  input: unknown,
) {
  return createHash("sha256")
    .update(JSON.stringify([owner, action, targetId, input]))
    .digest("hex");
}

async function recoverDraft(db: PoolClient, project: string, owner: string) {
  const {
    rows: [last],
  } = await db.query(
    `SELECT r.result,r.fingerprint,k.operation_id,k.legacy_fingerprint,
       (SELECT source FROM storyboard_scene_evidence e WHERE e.operation_id=k.operation_id LIMIT 1) AS source
     FROM storyboard_requests r JOIN storyboard_closed_keys k
       ON k.project_id=r.project_id AND k.fingerprint=r.fingerprint AND k.key_hash=encode(sha256(convert_to(r.request_key::text,'UTF8')),'hex')
     WHERE r.project_id=$1 AND k.owner_id=$2 AND k.status='SUCCEEDED'
       AND r.created_at > statement_timestamp()-interval '1 hour'
       AND r.result->>'revision'='0'
     ORDER BY r.created_at DESC LIMIT 1`,
    [project, owner],
  );
  if (
    !last ||
    last.fingerprint !==
      (last.legacy_fingerprint
        ? legacyFingerprint("generate", undefined, last.result.script)
        : fingerprintFor(owner, "generate", undefined, last.result.script))
  )
    return null;
  const board = storyboard.parse(last.result);
  const provenance = Object.fromEntries(
    board.scenes.map((s) => [
      s.id,
      {
        source: last.source ?? "unknown",
        operationId: last.source ? last.operation_id : null,
        editedManually: false,
      },
    ]),
  );
  return storyboardResponse.parse({ ...board, provenance });
}

export function service(
  pool: Pool,
  generate: Generator,
  source: "ai" | "demo" = "demo",
  signer = auditSigner(randomUUID(), "ephemeral"),
) {
  return async (
    owner: string,
    project: string,
    action:
      "read" | "recover" | "save" | "operations" | "generate" | "regenerate",
    body: unknown,
    key?: string,
    targetId?: string,
    signal?: AbortSignal,
    onOperation?: (id: string, source?: "ai" | "demo") => void,
    externalDeadline = Infinity,
    trace: RequestTrace = requestTrace(),
  ) => {
    const owned = <T>(work: (client: PoolClient) => Promise<T>) =>
      withOwnedProject(pool, owner, project, work);
    const prepared = await owned(async (db) => {
      trace.project = project;
      trace.action = action;
      if (action === "save") trace.kind = "save";
      if (["operations", "read", "recover"].includes(action))
        trace.kind = "read";
      if (action === "operations") {
        const operation = await lookup(
          db,
          project,
          owner,
          z.uuidv4().toLowerCase().parse(key),
        );
        return { operation };
      }
      if (action === "read" || action === "recover" || action === "save") {
        const current = await readDocument(db, project);
        if (action === "read") return { result: current };
        if (action === "recover")
          return {
            result: current ?? (await recoverDraft(db, project, owner)),
          };
        return {
          result: await saveDocument(
            db,
            owner,
            project,
            current,
            body,
            signer,
            trace.requestId,
          ),
        };
      }
      const requestKey = z.uuidv4().toLowerCase().parse(key);
      const board = action === "generate" ? null : storyboard.parse(body);
      const script =
        board?.script ?? storyboard.pick({ script: true }).parse(body).script;
      const target =
        action === "regenerate"
          ? z.uuidv4().toLowerCase().parse(targetId)
          : undefined;
      const fingerprint = fingerprintFor(
        owner,
        action,
        target,
        board ?? script,
      );
      const claim = await reserve(
        db,
        project,
        owner,
        requestKey,
        fingerprint,
        externalDeadline,
        {
          requestId: trace.requestId,
          action,
          source,
          revision: board?.revision ?? 0,
          model: generate.requestedModel,
          hmacVersion: signer.version,
        },
      );
      // Replays are independent of subsequent changes to the saved document.
      if (!claim)
        return {
          operation: await lookup(
            db,
            project,
            owner,
            requestKey,
            fingerprint,
            legacyFingerprint(action, target, board ?? script),
          ),
        };
      const current = await readDocument(db, project);
      if (board) checkComposition(current, board);
      else if (current) throw new Failure(409, "CONFLICT");
      const index = board?.scenes.findIndex((s) => s.id === target) ?? -1;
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
      return { claim, input };
    });
    if ("result" in prepared) return prepared.result;
    if (prepared.operation) {
      const { source: provider, ...operation } = prepared.operation;
      trace.operationId = operation.operationId;
      if (action !== "operations") trace.kind = "replay";
      onOperation?.(operation.operationId, provider);
      if (operation.status === "SUCCEEDED" && !operation.result)
        throw new Failure(410, "RESULT_EXPIRED");
      return action === "operations" ? operation : replay(operation);
    }
    const { claim, input } = prepared;
    trace.operationId = claim.operationId;
    trace.kind = "new";
    const metrics = new CallMetrics(signer);
    onOperation?.(claim.operationId, source);
    // No transaction or pool connection is held across the provider call.
    let outcome: Outcome;
    if (signal?.aborted || performance.now() >= claim.deadline) {
      metrics.failure = "not_sent";
      outcome = { status: "FAILED", failure: new Failure(504, "NOT_SENT") };
    } else {
      try {
        const raw = await generate(input, signal, claim.deadline, metrics);
        const parsed = (input.target ? scene : generation).safeParse(raw);
        if (!parsed.success) throw new Failure(502, "INVALID_OUTPUT");
        const output = parsed.data;
        const result =
          "scenes" in output
            ? {
                script: input.script,
                revision: 0,
                scenes: output.scenes.map((s) => ({ ...s, id: randomUUID() })),
              }
            : { ...output, id: input.target!.id };
        outcome = { status: "SUCCEEDED", result, source };
      } catch (error) {
        metrics.failure = category(
          error instanceof Failure ? error.message : "provider_error",
        );
        if (
          error instanceof Failure &&
          !["timeout", "cancelled", "provider_error"].includes(metrics.failure)
        ) {
          outcome = { status: "FAILED", failure: error };
        } else {
          outcome = {
            status: "UNKNOWN_EXPIRED",
            failure: new Failure(
              error instanceof Failure && error.status === 504 ? 504 : 409,
              "OUTCOME_UNKNOWN",
            ),
          };
        }
      }
    }
    // Throw public errors only after committing the terminal state.
    const { operation, finalized } = await owned((db) =>
      finish(db, claim, outcome, metrics),
    );
    if (finalized && source === "ai")
      logEvent({
        event: "GENERATION",
        requestId: trace.requestId,
        operationId: claim.operationId,
        status: outcome.status,
        category: metrics.failure,
        sdkMs: metrics.sdkMs,
        inputTokens: metrics.inputTokens,
        outputTokens: metrics.outputTokens,
      });
    return replay(operation);
  };
}
