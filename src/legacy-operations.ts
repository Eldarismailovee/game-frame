import type { PoolClient } from "pg";
import { z } from "zod";
import { scene, storyboard } from "../release/storyboard.mts";
import { createHash } from "node:crypto";

const card = scene.extend({ id: z.uuidv4() });
const failure = z.strictObject({
  error: z.enum([
    "RATE_LIMIT",
    "MODEL_REFUSAL",
    "INVALID_OUTPUT",
    "MODEL_OUTPUT_TRUNCATED",
    "INCOMPLETE",
    "PROVIDER_REJECTED",
    "NOT_SENT",
  ]),
});

export function legacyFingerprint(
  action: string,
  target: string | undefined,
  input: unknown,
) {
  return createHash("sha256")
    .update(JSON.stringify([action, target, input]))
    .digest("hex");
}

// 006 copied the exact cache timestamp. Never infer success from non-null JSON alone.
export async function repairLegacyOperations(db: PoolClient) {
  const { rows } = await db.query(`
    UPDATE storyboard_closed_keys k SET legacy_fingerprint=true
    FROM storyboard_requests r
    JOIN projects p ON p.id=r.project_id
    WHERE k.project_id=r.project_id AND p.owner_id=k.owner_id
      AND k.key_hash=encode(sha256(convert_to(r.request_key::text,'UTF8')),'hex')
      AND k.created_at=r.created_at AND k.fingerprint=r.fingerprint
      AND k.status='UNKNOWN_EXPIRED' AND k.error_code='OUTCOME_UNKNOWN'
      AND k.created_at <= (SELECT applied_at FROM storyboard_migrations WHERE version='006_storyboard_operations')
      AND NOT EXISTS (SELECT FROM storyboard_operation_metrics m WHERE m.operation_id=k.operation_id)
    RETURNING k.operation_id,k.fingerprint,r.result`);
  for (const row of rows) {
    const board = storyboard.safeParse(row.result);
    const error = failure.safeParse(row.result).data?.error;
    if (board.success) {
      if (
        board.data.revision !== 0 ||
        row.fingerprint !==
          legacyFingerprint("generate", undefined, board.data.script)
      )
        continue;
    } else if (!error && !card.safeParse(row.result).success) continue;
    const status =
      error === "RATE_LIMIT"
        ? 429
        : error === "NOT_SENT"
          ? 504
          : error
            ? 502
            : 200;
    await db.query(
      `UPDATE storyboard_closed_keys SET status=$2,error_code=$3,http_status=$4
      WHERE operation_id=$1 AND status='UNKNOWN_EXPIRED'`,
      [row.operation_id, error ? "FAILED" : "SUCCEEDED", error ?? null, status],
    );
  }
}
