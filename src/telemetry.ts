import { createHmac, randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

export function auditSigner(secret: string, version: string) {
  if (secret.length < 32 || !/^[a-zA-Z0-9._-]{1,32}$/.test(version))
    throw new Error("INVALID_AUDIT_CONFIG");
  return {
    version,
    sign(scope: "script" | "scene" | "input" | "output", value: string) {
      return createHmac("sha256", secret)
        .update("storyboard:" + scope + "\0")
        .update(value)
        .digest("hex");
    },
  };
}
export type Signer = ReturnType<typeof auditSigner>;

const tokens = z.int().nonnegative().max(2147483647);
export const modelName = z
  .string()
  .regex(/^(?:gpt-[a-z0-9.-]+|test)$/)
  .max(128);
const providerId = z
  .string()
  .regex(/^(?:req[_-][a-zA-Z0-9_-]+|[a-f0-9]{32}|[a-f0-9-]{36})$/)
  .max(128);
const responseId = z.string().regex(/^resp[_-][a-zA-Z0-9_-]{1,120}$/);
const status = z.int().min(100).max(599);
const categories = z.enum([
  "timeout",
  "cancelled",
  "provider_error",
  "provider_rejected",
  "rate_limit",
  "invalid_output",
  "model_refusal",
  "model_output_truncated",
  "incomplete",
  "not_sent",
]);
export function category(code: string) {
  return categories.safeParse(code.toLowerCase()).data ?? "provider_error";
}

// Each call owns its collector. Extract only allowlisted primitives, never an SDK object.
export class CallMetrics {
  sdkMs?: number;
  providerStatus?: number;
  actualModel?: string;
  providerRequestId?: string;
  providerResponseId?: string;
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  failure?: z.infer<typeof categories>;
  inputHmac?: string;
  outputHmac?: string;
  readonly signer: Signer;
  constructor(signer: Signer) {
    this.signer = signer;
  }
  response(value: {
    model?: unknown;
    _request_id?: unknown;
    id?: unknown;
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      input_tokens_details?: { cached_tokens?: unknown };
    } | null;
    output_text?: unknown;
  }) {
    this.providerStatus = 200;
    this.actualModel = modelName.safeParse(value.model).data;
    this.providerRequestId = providerId.safeParse(value._request_id).data;
    this.providerResponseId = responseId.safeParse(value.id).data;
    this.inputTokens = tokens.safeParse(value.usage?.input_tokens).data;
    this.outputTokens = tokens.safeParse(value.usage?.output_tokens).data;
    const cached = tokens.safeParse(
      value.usage?.input_tokens_details?.cached_tokens,
    ).data;
    if (
      cached !== undefined &&
      this.inputTokens !== undefined &&
      cached <= this.inputTokens
    )
      this.cachedTokens = cached;
    if (typeof value.output_text === "string")
      this.outputHmac = this.signer.sign("output", value.output_text);
  }
  error(value: { requestID?: unknown; status?: unknown }) {
    this.providerStatus = status.safeParse(value.status).data;
    this.providerRequestId = providerId.safeParse(value.requestID).data;
  }
}

const eventSchema = z.discriminatedUnion("event", [
  z.strictObject({
    event: z.enum([
      "DB_POOL_ERROR",
      "SERVER_ERROR",
      "RESPONSE_ERROR",
      "AUTH_SERVER_ERROR",
      "SHUTDOWN_ERROR",
    ]),
    requestId: z.uuidv4().optional(),
    code: z.enum([
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "ENOTFOUND",
      "ENOENT",
      "53300",
      "57P01",
      "42P01",
      "42703",
      "23503",
      "23505",
      "40P01",
      "57014",
      "UNKNOWN",
    ]),
  }),
  z.strictObject({
    event: z.literal("HTTP_METRICS"),
    dropped: z.int().nonnegative(),
    errors: z.int().nonnegative(),
  }),
  z.strictObject({
    event: z.literal("GENERATION"),
    operationId: z.uuidv4(),
    requestId: z.uuidv4(),
    status: z.enum(["FAILED", "SUCCEEDED", "UNKNOWN_EXPIRED"]),
    category: categories.optional(),
    sdkMs: z.number().nonnegative().optional(),
    inputTokens: tokens.optional(),
    outputTokens: tokens.optional(),
  }),
]);
export function logEvent(event: z.input<typeof eventSchema>) {
  try {
    console.error(JSON.stringify(eventSchema.parse(event)));
  } catch {
    try {
      console.error("TELEMETRY_ERROR");
    } catch {
      /* A broken sink must not fail a request. */
    }
  }
}
export function reportFailure(
  error: unknown,
  event: Extract<z.input<typeof eventSchema>, { code: string }>["event"],
  requestId?: string,
) {
  const raw =
    error && typeof error === "object" && "code" in error ? error.code : null;
  const code =
    eventSchema.options[0].shape.code.safeParse(raw).data ?? "UNKNOWN";
  logEvent({ event, requestId, code });
}

export const routes = {
  generate: "/projects/:projectId/storyboard/generate",
  regenerate: "/projects/:projectId/storyboard/scenes/:sceneId/regenerate",
  operations: "/projects/:projectId/storyboard/operations",
  read: "/projects/:projectId/storyboard",
  recover: "/projects/:projectId/storyboard",
  save: "/projects/:projectId/storyboard",
} as const;
export type RequestTrace = {
  requestId: string;
  project?: string;
  operationId?: string;
  action?: keyof typeof routes;
  kind: "read" | "new" | "replay" | "save" | "rejected";
};
export function requestTrace(): RequestTrace {
  return { requestId: randomUUID(), kind: "rejected" };
}
const httpSchema = z.strictObject({
  requestId: z.uuidv4(),
  project: z.string().regex(/^[\w-]+$/),
  operationId: z.uuidv4().optional(),
  route: z.enum(Object.values(routes)),
  method: z.enum(["GET", "POST", "PUT"]),
  kind: z.enum(["read", "new", "replay", "save", "rejected"]),
  status,
  httpMs: z.number().nonnegative(),
});
type Measurement = z.infer<typeof httpSchema>;
export function httpRecorder(
  db: {
    waitingCount: number;
    idleCount?: number;
    totalCount?: number;
    options?: { max?: number };
    query: (sql: string, params: unknown[]) => Promise<unknown>;
  },
  slots = 2,
) {
  let active = 0,
    dropped = 0,
    errors = 0;
  async function write(snapshot: Measurement) {
    // pg queues even its first waiter when all connections are in use.
    const full =
      db.idleCount === 0 &&
      db.totalCount !== undefined &&
      db.totalCount >= (db.options?.max ?? 10);
    if (active >= slots || db.waitingCount > 0 || full) {
      dropped++;
      return;
    }
    active++;
    try {
      const m = httpSchema.parse(snapshot);
      await db.query(
        `INSERT INTO storyboard_http_measurements
       (request_id,project_id,operation_id,route_template,method,handling_kind,status_code,http_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          m.requestId,
          m.project,
          m.operationId,
          m.route,
          m.method,
          m.kind,
          m.status,
          m.httpMs,
        ],
      );
    } catch {
      errors++;
    } finally {
      active--;
    }
  }
  function watch(res: ServerResponse, method: string, trace: RequestTrace) {
    const start = performance.now();
    function end() {
      const httpMs = performance.now() - start;
      res.off("finish", end);
      res.off("close", end);
      if (
        !trace.project ||
        !trace.action ||
        !(method === "GET" || method === "PUT" || method === "POST")
      )
        return;
      void write({
        requestId: trace.requestId,
        project: trace.project,
        operationId: trace.operationId,
        route: routes[trace.action],
        method,
        kind: trace.kind,
        status: res.writableFinished ? res.statusCode : 499,
        httpMs,
      });
    }
    res.once("finish", end);
    res.once("close", end);
  }
  function flush() {
    if (dropped || errors) logEvent({ event: "HTTP_METRICS", dropped, errors });
    dropped = errors = 0;
  }
  return { watch, flush, counts: () => ({ active, dropped, errors }) };
}

export async function cleanupTelemetry(db: Pool | PoolClient) {
  // Constant identifiers only. One bounded batch per table per cleanup tick.
  for (const table of [
    "storyboard_http_measurements",
    "storyboard_put_audit",
    "storyboard_operation_metrics",
  ]) {
    await db.query(`DELETE FROM ${table} WHERE ctid IN
     (SELECT ctid FROM ${table} WHERE recorded_at<=statement_timestamp()-interval '30 days'
       ORDER BY recorded_at LIMIT 500 FOR UPDATE SKIP LOCKED)`);
  }
}
