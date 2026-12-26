import { randomUUID } from "node:crypto";
import type { PoolClient, Pool } from "pg";
import { type CallMetrics, modelName } from "./telemetry.ts";
import { bundleInfo, Failure, type Board, type Card } from "./model.ts";
import { digest, tag, recordEvidence } from "./provenance.ts";

export type Operation = {
  operationId: string;
  status: "IN_PROGRESS" | "SUCCEEDED" | "FAILED" | "UNKNOWN_EXPIRED";
  result?: Board | Card;
  error?: string;
  httpStatus?: number;
  retryAfter?: string;
  source?: "ai" | "demo";
};
export type Claim = {
  project: string;
  owner: string;
  key: string;
  fingerprint: string;
  operationId: string;
  deadline: number;
};

export async function reserve(
  db: PoolClient,
  project: string,
  owner: string,
  key: string,
  fingerprint: string,
  externalDeadline: number,
  meta: {
    requestId: string;
    action: "generate" | "regenerate";
    source: "ai" | "demo";
    revision: number;
    model?: string;
    hmacVersion: string;
  },
): Promise<Claim | null> {
  const operationId = randomUUID();
  // Include DB round trips and COMMIT in the budget, even after a lock wait.
  const deadline = Math.min(performance.now() + 90000, externalDeadline);
  const inserted = await db.query(
    `INSERT INTO storyboard_closed_keys(operation_id,project_id,owner_id,key_hash,fingerprint,status)
     VALUES ($1,$2,$3,$4,$5,'IN_PROGRESS') ON CONFLICT(project_id,key_hash) DO NOTHING`,
    [operationId, project, owner, digest(key), fingerprint],
  );
  if (!inserted.rowCount) return null;
  const live = meta.source === "ai";
  await db.query(
    `INSERT INTO storyboard_operation_metrics
    (operation_id,request_id,action,source,base_revision,requested_model,prompt_version,schema_version,bundle_sha256,hmac_version)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      operationId,
      meta.requestId,
      meta.action,
      meta.source,
      meta.revision,
      live ? modelName.safeParse(meta.model).data : null,
      live ? bundleInfo.promptVersion : null,
      live ? bundleInfo.schemaVersion : null,
      live ? bundleInfo.sha256 : null,
      live ? meta.hmacVersion : null,
    ],
  );
  await db.query(
    "INSERT INTO storyboard_requests(project_id,request_key,fingerprint,created_at) VALUES ($1,$2,$3,statement_timestamp())",
    [project, key, fingerprint],
  );
  return { project, owner, key, fingerprint, operationId, deadline };
}

const expireSql = `UPDATE storyboard_closed_keys SET status='UNKNOWN_EXPIRED',
  error_code='OUTCOME_UNKNOWN',http_status=409,closed_at=statement_timestamp()
  WHERE status='IN_PROGRESS' AND created_at <= statement_timestamp()-interval '2 minutes'`;

export async function cleanupOperations(db: Pool) {
  await db.query(expireSql);
  await db.query(
    "DELETE FROM storyboard_requests WHERE created_at <= statement_timestamp()-interval '1 hour'",
  );
}

export async function lookup(
  db: PoolClient,
  project: string,
  owner: string,
  key: string,
  fingerprint?: string,
  legacy?: string,
): Promise<Operation> {
  const hash = digest(key);
  // Lock before checking the deadline so a concurrent finalizer cannot race expiry.
  const {
    rows: [row],
  } = await db.query(
    `SELECT operation_id,owner_id,fingerprint,legacy_fingerprint FROM storyboard_closed_keys
     WHERE project_id=$1 AND key_hash=$2 FOR UPDATE`,
    [project, hash],
  );
  if (!row || row.owner_id !== owner) {
    if (fingerprint) throw new Failure(409, "IDEMPOTENCY_CONFLICT");
    throw new Failure(404, "NOT_FOUND");
  }
  if (
    fingerprint &&
    row.fingerprint !== fingerprint &&
    !(row.legacy_fingerprint && row.fingerprint === legacy)
  )
    throw new Failure(409, "IDEMPOTENCY_CONFLICT");
  await db.query(expireSql + " AND operation_id=$1", [row.operation_id]);
  const {
    rows: [state],
  } = await db.query(
    `SELECT k.status,k.error_code,k.http_status,k.retry_after,r.result,
       (SELECT source FROM storyboard_scene_evidence e WHERE e.operation_id=k.operation_id LIMIT 1) AS source
     FROM storyboard_closed_keys k LEFT JOIN storyboard_requests r
       ON r.project_id=k.project_id AND r.request_key=$2 AND r.fingerprint=k.fingerprint
       AND r.created_at > statement_timestamp()-interval '1 hour'
     WHERE k.operation_id=$1`,
    [row.operation_id, key],
  );
  const operation: Operation = {
    operationId: row.operation_id,
    status: state.status,
  };
  if (state.status === "SUCCEEDED") {
    if (!state.result) return operation;
    operation.result = state.result;
    operation.source = state.source ?? undefined;
  } else if (state.status !== "IN_PROGRESS") {
    operation.error = state.error_code;
    operation.httpStatus = state.http_status;
    if (state.retry_after) operation.retryAfter = state.retry_after;
  }
  return operation;
}

export type Outcome =
  | { status: "SUCCEEDED"; result: Board | Card; source: "ai" | "demo" }
  | { status: "FAILED" | "UNKNOWN_EXPIRED"; failure: Failure };

export async function finish(
  db: PoolClient,
  claim: Claim,
  outcome: Outcome,
  metrics: CallMetrics,
): Promise<{ operation: Operation; finalized: boolean }> {
  const { operationId, project, owner, key, fingerprint } = claim;
  const result = outcome.status === "SUCCEEDED" ? outcome.result : undefined;
  const cards = result ? ("scenes" in result ? result.scenes : [result]) : [];
  const failure = outcome.status === "SUCCEEDED" ? undefined : outcome.failure;
  await db.query(
    "SELECT 1 FROM storyboard_closed_keys WHERE operation_id=$1 FOR UPDATE",
    [operationId],
  );
  const saved = await db.query(
    `UPDATE storyboard_closed_keys SET status=$2,closed_at=statement_timestamp(),
       error_code=$3,http_status=$4,retry_after=$5,scene_tags=$6
     WHERE operation_id=$1 AND status='IN_PROGRESS'
       AND created_at > statement_timestamp()-interval '2 minutes'`,
    [
      operationId,
      outcome.status,
      failure?.message,
      failure?.status ?? 200,
      failure?.retryAfter,
      cards.map((s) => tag(operationId, s.id)),
    ],
  );
  if (!saved.rowCount)
    return {
      operation: await lookup(db, project, owner, key, fingerprint),
      finalized: false,
    };
  await db.query(
    `UPDATE storyboard_operation_metrics SET
    actual_model=$2,provider_request_id=$3,provider_response_id=$4,provider_status=$5,
    sdk_ms=$6,input_tokens=$7,output_tokens=$8,cached_tokens=$9,failure_category=$10,
    input_hmac=$11,output_hmac=$12 WHERE operation_id=$1`,
    [
      operationId,
      metrics.actualModel,
      metrics.providerRequestId,
      metrics.providerResponseId,
      metrics.providerStatus,
      metrics.sdkMs,
      metrics.inputTokens,
      metrics.outputTokens,
      metrics.cachedTokens,
      metrics.failure,
      metrics.inputHmac,
      metrics.outputHmac,
    ],
  );
  const cached = await db.query(
    `UPDATE storyboard_requests SET result=$3,created_at=statement_timestamp() WHERE project_id=$1 AND request_key=$2
       AND fingerprint=$4 AND result IS NULL`,
    [project, key, result ?? { error: failure?.message }, fingerprint],
  );
  if (!cached.rowCount) throw new Failure(409, "IDEMPOTENCY_CONFLICT");
  if (outcome.status === "SUCCEEDED")
    await recordEvidence(db, operationId, outcome.source, cards);
  return {
    finalized: true,
    operation: {
      operationId,
      status: outcome.status,
      result,
      error: failure?.message,
      httpStatus: failure?.status,
      retryAfter: failure?.retryAfter,
    },
  };
}

export function replay(operation: Operation) {
  if (operation.status === "SUCCEEDED" && !operation.result)
    throw new Failure(410, "RESULT_EXPIRED");
  if (operation.status === "IN_PROGRESS") throw new Failure(409, "IN_PROGRESS");
  if (operation.status !== "SUCCEEDED")
    throw new Failure(
      operation.httpStatus ?? 409,
      operation.error ?? "OUTCOME_UNKNOWN",
      operation.retryAfter,
    );
  return operation.result!;
}
