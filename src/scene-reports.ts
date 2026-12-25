import type { Pool } from "pg";
import { z } from "zod";
import { enforceLimit } from "./auth.ts";
import { Failure } from "./model.ts";
import { digest } from "./provenance.ts";
import {
  sceneReport,
  type Receipt,
  type SceneReport,
} from "./report-contract.ts";
import { withOwnedProject } from "./service.ts";

export type ReportReceiver = (
  data: Readonly<SceneReport & { reportId: string }>,
) => Promise<boolean>;

// Only a non-personal inbox name is stored. External routing stays on the server.
export function createSceneReports(
  db: Pool,
  env: NodeJS.ProcessEnv,
  deliver?: ReportReceiver,
) {
  const recipient = z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/)
    .safeParse(env.STORYBOARD_REPORTS_RECIPIENT).data;
  const channel = env.STORYBOARD_REPORTS_CHANNEL ?? "registry";
  const external = channel === "smtp";
  const enabled =
    env.STORYBOARD_REPORTS_ENABLED === "true" &&
    !!recipient &&
    (channel === "registry" || (external && !!deliver));

  async function submit(
    owner: string,
    project: string,
    body: unknown,
  ): Promise<Receipt> {
    if (!enabled) throw new Failure(404, "NOT_FOUND");
    await enforceLimit(db, [digest("storyboard-report:" + owner)]);
    const data = sceneReport.parse(body);
    const { operationId, sceneId, reason } = data;
    const claim = await withOwnedProject(db, owner, project, async (client) => {
      // Current saved attribution wins. Evidence may also prove a replacement
      // in an unsaved draft, but cannot revive a superseded saved attribution.
      const params = [project, operationId, sceneId, reason, owner];
      const inserted = await client.query<Receipt>(
        `INSERT INTO storyboard_reports(project_id,operation_id,scene_id,reason,recipient,status,accepted_at)
          SELECT k.project_id,k.operation_id,$3,$4,$6,
                 CASE WHEN $7 THEN 'pending' ELSE 'accepted' END,
                 CASE WHEN $7 THEN NULL ELSE statement_timestamp() END
          FROM storyboard_closed_keys k
          WHERE k.project_id=$1 AND k.operation_id=$2 AND k.owner_id=$5 AND k.status='SUCCEEDED'
          AND (
            EXISTS (SELECT 1 FROM storyboard_scene_origins o
                    JOIN storyboards b ON b.project_id=o.project_id AND b.revision=o.revision
                    WHERE o.project_id=$1 AND o.operation_id=$2 AND o.scene_id=$3 AND o.source='ai')
            OR (k.closed_at > statement_timestamp()-interval '48 hours'
                AND EXISTS (SELECT 1 FROM storyboard_scene_evidence e
                            WHERE e.operation_id=$2 AND e.scene_id=$3 AND e.source='ai'
                            AND e.expires_at > statement_timestamp())
                AND NOT EXISTS (SELECT 1 FROM storyboard_put_audit a
                                WHERE a.project_id=$1 AND a.operation_id=$2 AND a.scene_id=$3))
          )
          ON CONFLICT (project_id,operation_id,scene_id,reason) DO NOTHING
          RETURNING report_id AS "reportId",status`,
        [...params, recipient, external],
      );
      if (inserted.rowCount)
        return { created: true, receipt: inserted.rows[0] };
      // A new statement sees the winner of a concurrent INSERT. A receipt
      // remains retrievable by its owner even after the draft evidence expires.
      const existing = await client.query<Receipt>(
        `SELECT r.report_id AS "reportId",r.status
         FROM storyboard_reports r JOIN storyboard_closed_keys k USING(project_id,operation_id)
         WHERE r.project_id=$1 AND r.operation_id=$2 AND r.scene_id=$3 AND r.reason=$4 AND k.owner_id=$5`,
        params,
      );
      if (!existing.rowCount) throw new Failure(422, "INVALID_REPORT_TARGET");
      return { created: false, receipt: existing.rows[0] };
    });
    if (!claim.created || !external) return claim.receipt;

    // Only the INSERT winner can dispatch. Never hold a transaction over I/O.
    const { reportId } = claim.receipt;
    let confirmed = false;
    try {
      confirmed = (await deliver!({ reportId, ...data })) === true;
    } catch {
      /* No raw transport errors or automatic retries. */
    }
    const result = await db.query<Receipt>(
      `UPDATE storyboard_reports SET status=$2,accepted_at=CASE WHEN $2='accepted' THEN statement_timestamp() END
       WHERE report_id=$1 AND status='pending' RETURNING report_id AS "reportId",status`,
      [reportId, confirmed ? "accepted" : "unconfirmed"],
    );
    if (!result.rowCount) throw new Failure(404, "NOT_FOUND");
    return result.rows[0];
  }
  return { enabled, submit };
}
