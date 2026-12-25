import { test, type TestContext } from "node:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { addProject } from "./owner.ts";
import { service } from "../src/service.ts";
import { storyboardHttp } from "../src/storyboard-http.ts";
import { sdkTransport, output, deferredReply } from "./sdk-transport.ts";

const card = { description: "Утро", imagePrompt: "Окно", durationSec: 3 };
const script = "QA";
async function fixture(t: TestContext) {
  const db = new Pool();
  const project = randomUUID();
  const owner = await addProject(db, project);
  const key = randomUUID();
  const base = "/projects/" + project + "/storyboard";
  const headers = {
    "Idempotency-Key": key,
    "Content-Type": "application/json",
  };
  const workers = new Set<ReturnType<typeof fork>>();
  let attempts = 0;
  t.after(async () => {
    for (const child of workers) child.kill("SIGKILL");
    try {
      await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
    } finally {
      await db.end();
    }
  });
  async function start() {
    const child = fork(new URL("./operation-worker.ts", import.meta.url), [
      owner,
    ]);
    workers.add(child);
    child.once("exit", () => workers.delete(child));
    const [{ port }] = await once(child, "message");
    let signal!: () => void;
    const accepted = new Promise<void>((resolve) => {
      signal = resolve;
    });
    child.on("message", () => {
      attempts++;
      signal();
    });
    const url = "http://127.0.0.1:" + port + base;
    return {
      accepted,
      release: (value: object) => child.send(value),
      stop: async () => {
        const exit = once(child, "exit");
        child.kill("SIGKILL");
        await exit;
      },
      get: () => fetch(url + "/operations", { headers }),
      post: (path: string, data: object) =>
        fetch(url + path, {
          method: "POST",
          headers,
          body: JSON.stringify(data),
        }),
    };
  }
  const age = async (seconds: number) =>
    db.query(
      "UPDATE storyboard_closed_keys SET created_at=statement_timestamp()-$2*interval '1 second' WHERE project_id=$1",
      [project, seconds],
    );
  return { db, owner, key, base, project, start, age, count: () => attempts };
}

for (const regenerate of [false, true])
  test(
    "G01 / E8: concurrent HTTP POST, normalized replay and recovery " +
      (regenerate ? "regenerate" : "generate"),
    { timeout: 15000 },
    async (t) => {
      const { start, count, db, project } = await fixture(t);
      const worker = await start();
      const replica = await start();
      const target = { ...card, id: randomUUID() };
      const path = regenerate
        ? "/scenes/" + target.id + "/regenerate"
        : "/generate";
      const body = regenerate
        ? { script, revision: 0, scenes: [target] }
        : { script };
      const first = worker.post(path, body);
      await worker.accepted;
      const reading = await worker.get();
      const active = await reading.json();
      assert.equal(active.status, "IN_PROGRESS");
      const second = await replica.post(path, { ...body, script: " QA " });
      assert.equal(second.status, 409);
      assert.deepEqual(await second.json(), { error: "IN_PROGRESS" });
      const conflict = await worker.post(path, { ...body, script: "changed" });
      assert.equal(conflict.status, 409);
      assert.deepEqual(await conflict.json(), {
        error: "IDEMPOTENCY_CONFLICT",
      });
      worker.release(regenerate ? card : { scenes: [card] });
      const response = await first;
      assert.equal(response.status, 200);
      const result = await response.json();
      if (regenerate) assert.deepEqual(result, target);
      else assert.equal(result.revision, 0);
      assert.equal(
        response.headers.get("storyboard-operation-id"),
        active.operationId,
      );
      const state = await (await worker.get()).json();
      assert.deepEqual(state, {
        status: "SUCCEEDED",
        operationId: active.operationId,
        result,
      });
      const replay = await replica.post(path, body);
      assert.equal(
        replay.headers.get("storyboard-operation-id"),
        active.operationId,
      );
      assert.deepEqual(await replay.json(), result);
      const ids = [response, reading, second, replay].map((r) =>
        r.headers.get("x-request-id"),
      );
      assert.ok(ids.every((id) => id && /^[a-f0-9-]{36}$/.test(id)));
      assert.equal(new Set(ids).size, 4);
      for (const r of [reading, second, replay])
        assert.equal(
          r.headers.get("storyboard-operation-id"),
          active.operationId,
        );
      const metrics = await db.query(
        "SELECT request_id,action,base_revision,sdk_ms,input_tokens FROM storyboard_operation_metrics WHERE operation_id=$1",
        [active.operationId],
      );
      assert.equal(metrics.rowCount, 1);
      const m = metrics.rows[0];
      assert.equal(m.request_id, ids[0]);
      assert.equal(m.action, regenerate ? "regenerate" : "generate");
      assert.equal(m.base_revision, 0);
      assert.ok(typeof m.sdk_ms === "number");
      assert.equal(m.input_tokens, null);
      await db.query(
        "UPDATE storyboard_requests SET created_at=now()-interval '61 minutes' WHERE project_id=$1",
        [project],
      );
      const expired = await worker.get();
      assert.equal(expired.status, 410);
      assert.equal(
        expired.headers.get("storyboard-operation-id"),
        active.operationId,
      );
      assert.equal((await worker.post(path, body)).status, 410);
      assert.equal(count(), 1);
    },
  );

test(
  "G04 / E12: process killed after SDK dispatch, GET expires the claim on PostgreSQL time",
  { timeout: 15000 },
  async (t) => {
    const { start, age, count, db, project } = await fixture(t);
    const worker = await start();
    const lost = worker.post("/generate", { script }).catch(() => null);
    await worker.accepted;
    await worker.stop();
    assert.equal(await lost, null);
    const next = await start();
    const before = await (await next.get()).json();
    assert.equal(before.status, "IN_PROGRESS");
    await age(120);
    const after = await (await next.get()).json();
    assert.equal(after.operationId, before.operationId);
    assert.equal(after.status, "UNKNOWN_EXPIRED");
    assert.equal(after.error, "OUTCOME_UNKNOWN");
    assert.equal((await next.post("/generate", { script })).status, 409);
    const { rows } = await db.query(
      "SELECT status FROM storyboard_closed_keys WHERE project_id=$1",
      [project],
    );
    assert.deepEqual(rows, [{ status: "UNKNOWN_EXPIRED" }]);
    await assertNoFinalMetrics(db, project);
    assert.equal(count(), 1);
  },
);

for (const readFirst of [true, false])
  test(
    "G04 / E12: delayed success cannot overwrite expiry, prior GET=" +
      readFirst,
    { timeout: 15000 },
    async (t) => {
      const { start, age, count, db, project } = await fixture(t);
      const worker = await start();
      const request = worker.post("/generate", { script });
      await worker.accepted;
      await age(121);
      if (readFirst)
        assert.equal(
          (await (await worker.get()).json()).status,
          "UNKNOWN_EXPIRED",
        );
      worker.release({ scenes: [card] });
      const late = await request;
      assert.equal(late.status, 409);
      await assertNoFinalMetrics(db, project);
      assert.deepEqual(await late.json(), { error: "OUTCOME_UNKNOWN" });
      assert.equal(
        (await (await worker.get()).json()).status,
        "UNKNOWN_EXPIRED",
      );
      assert.equal(
        (
          await db.query(
            "SELECT result FROM storyboard_requests WHERE project_id=$1",
            [project],
          )
        ).rows[0].result,
        null,
      );
      assert.equal(count(), 1);
    },
  );

async function assertNoFinalMetrics(db: Pool, project: string) {
  const result = await db.query(
    `SELECT sdk_ms,output_tokens,output_hmac FROM storyboard_operation_metrics JOIN storyboard_closed_keys USING(operation_id) WHERE project_id=$1`,
    [project],
  );
  assert.deepEqual(result.rows, [
    { sdk_ms: null, output_tokens: null, output_hmac: null },
  ]);
}

const failures = [
  [
    "MODEL_REFUSAL",
    () =>
      Response.json({
        object: "response",
        status: "completed",
        output: [
          {
            type: "message",
            content: [{ type: "refusal", refusal: "private" }],
          },
        ],
      }),
  ],
  [
    "MODEL_OUTPUT_TRUNCATED",
    () =>
      Response.json({
        object: "response",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
      }),
  ],
  [
    "INCOMPLETE",
    () =>
      Response.json({ object: "response", status: "incomplete", output: [] }),
  ],
  ["INVALID_OUTPUT", () => output("{private")],
  ["INVALID_OUTPUT", () => output('{"scenes":[]}')],
  [
    "RATE_LIMIT",
    () =>
      Response.json(
        { error: { message: "private" } },
        {
          status: 429,
          headers: { "Retry-After": "60", "x-request-id": "req_throttle" },
        },
      ),
  ],
  ["OUTCOME_UNKNOWN", () => new Response("private", { status: 502 })],
  [
    "OUTCOME_UNKNOWN",
    () => {
      throw new Error("private");
    },
  ],
  ["OUTCOME_UNKNOWN", deferredReply().reply],
] as const;

for (const [i, [code, reply]] of failures.entries())
  test("G03 SDK outcome " + i + " " + code, { timeout: 10000 }, async (t) => {
    const { db, project, base, owner, key } = await fixture(t);
    const sdk = sdkTransport(reply, i === failures.length - 1 ? 100 : 4000);
    const handle = service(db, sdk.generate, "ai");
    const request = (method: string) =>
      storyboardHttp(
        handle,
        owner,
        method,
        new URL(
          "https://localhost" +
            base +
            (method === "GET" ? "/operations" : "/generate"),
        ),
        { script },
        key,
        new AbortController().signal,
      );
    const first = await request("POST");
    const second = await request("POST");
    for (const res of [first, second]) {
      assert.deepEqual(await res.json(), { error: code });
      assert.equal(res.status, first.status);
      if (code === "RATE_LIMIT") {
        assert.equal(res.status, 429);
        assert.equal(res.headers.get("retry-after"), "60");
      }
    }
    const state = await (await request("GET")).json();
    assert.equal(
      state.status,
      code === "OUTCOME_UNKNOWN" ? "UNKNOWN_EXPIRED" : "FAILED",
    );
    assert.equal(state.error, code);
    const {
      rows: [metric],
    } = await db.query(
      "SELECT * FROM storyboard_operation_metrics WHERE operation_id=$1",
      [state.operationId],
    );
    assert.ok(typeof metric.sdk_ms === "number" && metric.sdk_ms >= 0);
    assert.equal(metric.request_id, first.headers.get("x-request-id"));
    assert.equal(metric.input_tokens, null);
    assert.equal(metric.output_tokens, null);
    assert.equal(
      metric.failure_category,
      code === "OUTCOME_UNKNOWN"
        ? i === failures.length - 1
          ? "timeout"
          : "provider_error"
        : code.toLowerCase(),
    );
    if (code === "RATE_LIMIT") {
      assert.equal(metric.provider_status, 429);
      assert.equal(metric.provider_request_id, "req_throttle");
    }
    const rows = await db.query(
      "SELECT result FROM storyboard_requests WHERE project_id=$1",
      [project],
    );
    assert.deepEqual(rows.rows, [{ result: { error: code } }]);
    assert.equal(sdk.count(), 1);
  });

test("deadline before dispatch closes the key without SDK traffic", async (t) => {
  const { db, owner, project, key } = await fixture(t);
  const sdk = sdkTransport(() => output("private"));
  const run = service(db, sdk.generate).bind(null, owner, project);
  await assert.rejects(
    run(
      "generate",
      { script },
      key,
      undefined,
      undefined,
      undefined,
      performance.now() - 1,
    ),
    { message: "NOT_SENT" },
  );
  await assert.rejects(run("generate", { script }, key), {
    message: "NOT_SENT",
  });
  assert.equal(
    ((await run("operations", undefined, key)) as { status: string }).status,
    "FAILED",
  );
  assert.equal(sdk.count(), 0);
});

test("operation access follows both project ownership and the original caller", async (t) => {
  const { db, project, owner, key } = await fixture(t);
  const other = await fixture(t);
  const sdk = sdkTransport(() => output(JSON.stringify({ scenes: [card] })));
  const handle = service(db, sdk.generate, "ai");
  await handle(owner, project, "generate", { script }, key);
  await db.query("UPDATE projects SET owner_id=$1 WHERE id=$2", [
    other.owner,
    project,
  ]);
  for (const user of [owner, other.owner]) {
    await assert.rejects(handle(user, project, "operations", undefined, key), {
      status: 404,
    });
  }
  assert.equal(sdk.count(), 1);
});

test("regenerate validates revision before dispatch and accepts a new unsaved target", async (t) => {
  const { db, owner, project, key } = await fixture(t);
  const sdk = sdkTransport(() => output(JSON.stringify(card)));
  const run = service(db, sdk.generate, "ai").bind(null, owner, project);
  const a = { ...card, id: randomUUID() };
  const target = { ...card, id: randomUUID(), description: "Manual" };
  await run("save", { script, revision: 0, scenes: [a] });
  const draft = { script, revision: 1, scenes: [a, target] };
  await assert.rejects(
    run("regenerate", { ...draft, revision: 0 }, key, target.id),
    { status: 409 },
  );
  assert.equal(sdk.count(), 0);
  const result = await run("regenerate", draft, key, target.id);
  assert.deepEqual(result, { ...card, id: target.id });
  await assert.rejects(run("regenerate", draft, key, a.id), {
    message: "IDEMPOTENCY_CONFLICT",
  });
  assert.equal(sdk.count(), 1);
});
