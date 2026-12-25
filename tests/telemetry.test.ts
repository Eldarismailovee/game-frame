import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { once, EventEmitter } from "node:events";
import { Pool } from "pg";
import { addProject } from "./owner.ts";
import { sdkTransport, deferredReply } from "./sdk-transport.ts";
import { service } from "../src/service.ts";
import { bundleInfo, type Board } from "../src/model.ts";
import { storyboardHttp } from "../src/storyboard-http.ts";
import {
  auditSigner,
  cleanupTelemetry,
  httpRecorder,
  logEvent,
  reportFailure,
  requestTrace,
} from "../src/telemetry.ts";
import bundle from "../release/storyboard-v1.json" with { type: "json" };

const card = { description: "Day", durationSec: 5, imagePrompt: "Window" };
const usage = {
  input_tokens: 1200,
  output_tokens: 80,
  input_tokens_details: { cached_tokens: 1024 },
};
function reply(
  text = JSON.stringify({ scenes: [card] }),
  extra: object = {},
  request = "req_123",
) {
  return Response.json(
    {
      object: "response",
      status: "completed",
      model: "gpt-test",
      id: "resp_123",
      usage,
      output: [{ type: "message", content: [{ type: "output_text", text }] }],
      ...extra,
    },
    { headers: { "x-request-id": request } },
  );
}
async function fixture(t: TestContext) {
  const db = new Pool();
  const project = randomUUID();
  const owner = await addProject(db, project);
  t.after(async () => {
    try {
      await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
    } finally {
      await db.end();
    }
  });
  const key = randomUUID();
  const signer = auditSigner(randomUUID(), "test-v1");
  const url = new URL(
    "https://localhost/projects/" + project + "/storyboard/generate",
  );
  const rows = async () =>
    (
      await db.query(
        `SELECT m.* FROM storyboard_operation_metrics m JOIN storyboard_closed_keys USING(operation_id) WHERE project_id=$1`,
        [project],
      )
    ).rows;
  return { db, project, owner, key, signer, url, rows };
}

test("G01 release baseline c62d169: bump versions independently for instructions and response format", () => {
  const operations = [bundle.generate, bundle.regenerate];
  // Baseline consists of hashes, so changes never print instructions in test reports.
  const check = (fields: unknown[], previous: string, version: string) => {
    const changed =
      createHash("sha256").update(JSON.stringify(fields)).digest("hex") !==
      previous;
    assert.match(version, /^\d+\.\d+\.\d+$/);
    const [major, minor, patch] = version.split(".").map(Number);
    assert.ok(
      major > 1 || (major === 1 && (minor > 0 || patch > 0 || !changed)),
    );
  };
  check(
    operations.map((x) => x.instructions),
    "1c5ec39ab9ebe2958c1559ffc52ec9b2e4b323e18187832d74e7efa62c731fdb",
    bundle.promptVersion,
  );
  check(
    operations.map((x) => x.text.format),
    "6ad4dbaa9b7cf87652590e4d238483a9b996d5d6d3d7b2aec99d37f72207b95b",
    bundle.schemaVersion,
  );
});

for (const result of [
  "ok",
  "invalid",
  "truncated",
  "refusal",
  "missing",
  "partial",
]) {
  test("G02 independent usage fields: " + result, async (t) => {
    const { db, project, owner, key, signer, rows } = await fixture(t);
    const sdk = sdkTransport(() => {
      switch (result) {
        case "invalid":
          return reply("{");
        case "truncated":
          return reply("", {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
          });
        case "refusal":
          return reply("", {
            output: [
              {
                type: "message",
                content: [{ type: "refusal", refusal: "private" }],
              },
            ],
          });
        case "missing":
          return reply(undefined, { usage: null });
        case "partial":
          return reply(undefined, {
            usage: { ...usage, output_tokens: -4 },
            model: "invalid\r\n",
            id: "bad id",
          });
        default:
          return reply();
      }
    });
    const run = service(db, sdk.generate, "ai", signer);
    const call = run(owner, project, "generate", { script: "test" }, key);
    if (["invalid", "truncated", "refusal"].includes(result))
      await assert.rejects(call, { status: 502 });
    else await call;
    const [m] = await rows();
    assert.equal(m.prompt_version, bundle.promptVersion);
    assert.equal(m.schema_version, bundle.schemaVersion);
    assert.equal(m.bundle_sha256, bundleInfo.sha256);
    assert.equal(m.requested_model, "test");
    assert.equal(m.actual_model, result === "partial" ? null : "gpt-test");
    assert.equal(m.provider_request_id, "req_123");
    assert.equal(
      m.provider_response_id,
      result === "partial" ? null : "resp_123",
    );
    assert.equal(m.input_tokens, result === "missing" ? null : 1200);
    assert.equal(
      m.output_tokens,
      ["missing", "partial"].includes(result) ? null : 80,
    );
    assert.equal(m.cached_tokens, result === "missing" ? null : 1024);
    if (result !== "missing")
      assert.equal(m.input_tokens - m.cached_tokens, 176);
    assert.equal(sdk.count(), 1);
  });
}

test("G03 parallel calls on one SDK client keep separate IDs and usage", async (t) => {
  const { db, project, owner, signer, rows } = await fixture(t);
  const gate = deferredReply();
  let first = true;
  const sdk = sdkTransport((signal) => {
    if (first) {
      first = false;
      return gate.reply(signal);
    }
    return reply(undefined, { usage: { input_tokens: 321 } }, "req_second");
  });
  const run = service(db, sdk.generate, "ai", signer).bind(
    null,
    owner,
    project,
  );
  const pending = run("generate", { script: "a" }, randomUUID());
  await sdk.accepted;
  await run("generate", { script: "b" }, randomUUID());
  gate.release(reply());
  await pending;
  const all = await rows();
  assert.equal(all.length, 2);
  assert.equal(
    all.find((m) => m.provider_request_id === "req_second").input_tokens,
    321,
  );
  assert.equal(
    all.find((m) => m.provider_request_id === "req_123").input_tokens,
    1200,
  );
  assert.equal(sdk.count(), 2);
});

test("G04 failed reservation and failed audit roll back all writes", async (t) => {
  const { db, owner, project, key, rows, signer } = await fixture(t);
  const broken = {
    ...signer,
    sign() {
      throw new Error("TEST_ROLLBACK");
    },
  };
  const sdk = sdkTransport(() => reply());
  const run = service(db, sdk.generate, "ai", broken).bind(
    null,
    owner,
    project,
  );
  const board = {
    revision: 0,
    script: "test",
    scenes: [{ ...card, id: randomUUID() }],
  };
  await assert.rejects(run("regenerate", board, key, randomUUID()), {
    status: 422,
  });
  assert.equal(sdk.count(), 0);
  assert.equal((await rows()).length, 0);
  await assert.rejects(run("save", board), { message: "TEST_ROLLBACK" });
  for (const table of [
    "storyboard_closed_keys",
    "storyboards",
    "storyboard_scene_origins",
    "storyboard_put_audit",
  ])
    assert.equal(
      (
        await db.query("SELECT 1 FROM " + table + " WHERE project_id=$1", [
          project,
        ])
      ).rowCount,
      0,
    );
});

test("G05 private markers stay out of events, HTTP errors, metrics and audit", async (t) => {
  const { db, project, owner, key, url, rows, signer } = await fixture(t);
  const marker = randomUUID();
  const secret = marker + "\r\nprivate@example.invalid";
  const captured: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    t.mock.method(stream, "write", (chunk: unknown) => {
      captured.push(String(chunk));
      return true;
    });
  }
  const error = Object.assign(new Error(secret, { cause: new Error(secret) }), {
    code: secret,
    headers: { cookie: marker },
  });
  reportFailure(error, "SERVER_ERROR", randomUUID());
  const bad = {
    event: "HTTP_METRICS" as const,
    errors: 0,
    dropped: 1,
    stack: secret,
  };
  logEvent(bad);
  assert.ok(captured.some((line) => line.trim() === "TELEMETRY_ERROR"));
  url.searchParams.set("token", marker);
  for (const kind of ["ok", "error", "refusal", "timeout"]) {
    const sdk = sdkTransport(
      kind === "timeout"
        ? deferredReply().reply
        : () => {
            if (kind === "error") throw error;
            const extra =
              kind === "ok"
                ? {}
                : {
                    output: [
                      {
                        type: "message",
                        content: [{ type: "refusal", refusal: secret }],
                      },
                    ],
                  };
            return reply(
              JSON.stringify({ scenes: [{ ...card, description: secret }] }),
              extra,
              marker + "!invalid",
            );
          },
      kind === "timeout" ? 100 : 5000,
    );
    const handle = service(db, sdk.generate, "ai", signer);
    const response = await storyboardHttp(
      handle,
      owner,
      "POST",
      url,
      { script: secret },
      kind === "ok" ? key : randomUUID(),
      new AbortController().signal,
    );
    if (kind === "ok") {
      assert.equal(response.status, 200);
      await handle(owner, project, "save", await response.json());
      await db.query("DELETE FROM storyboards WHERE project_id=$1", [project]);
    } else {
      assert.ok(!response.ok);
      assert.ok(!(await response.text()).includes(marker));
    }
  }
  assert.equal((await rows()).length, 4);
  const audit = await db.query(
    "SELECT * FROM storyboard_put_audit WHERE project_id=$1",
    [project],
  );
  assert.equal(audit.rowCount, 1);
  assert.ok(
    !JSON.stringify([captured, await rows(), audit.rows]).includes(marker),
  );
  assert.ok(captured.some((line) => line.includes("GENERATION")));
  t.mock.method(console, "error", () => {
    throw error;
  });
  assert.doesNotThrow(() => reportFailure(error, "SERVER_ERROR", randomUUID()));
});

test("G05 HTTP response completes before INSERT, bounded drops and slot release", async (t) => {
  let reject!: () => void;
  const held = new Promise<void>((_, fail) => {
    reject = () => fail(new Error("test"));
  });
  let writes = 0;
  const statuses: number[] = [];
  const fake = {
    waitingCount: 0,
    async query(_sql: string, params: unknown[]) {
      writes++;
      statuses.push(Number(params[6]));
      if (writes === 1) await held;
    },
  };
  const recorder = httpRecorder(fake, 1);
  const trace = () => ({
    ...requestTrace(),
    action: "save" as const,
    kind: "save" as const,
    project: randomUUID(),
  });
  const server = createServer((req, res) => {
    recorder.watch(res, "PUT", trace());
    res.end("ok");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const put = async () =>
    assert.equal(
      await (
        await fetch("http://127.0.0.1:" + addr.port, { method: "PUT" })
      ).text(),
      "ok",
    );
  await put();
  assert.equal(writes, 1);
  await put();
  assert.deepEqual(recorder.counts(), { active: 1, dropped: 1, errors: 0 });
  reject();
  await held.catch(() => {});
  assert.deepEqual(recorder.counts(), { active: 0, dropped: 1, errors: 1 });
  fake.waitingCount = 1;
  await put();
  fake.waitingCount = 0;
  await put();
  assert.deepEqual(recorder.counts(), { active: 0, dropped: 2, errors: 1 });
  const closed = new EventEmitter();
  recorder.watch(closed as ServerResponse, "PUT", trace());
  closed.emit("close");
  closed.emit("finish");
  assert.deepEqual(statuses, [200, 200, 499]);
});

for (const deletion of ["expiry", "project", "account"]) {
  test("G06 historical PUT and retention: " + deletion, async (t) => {
    const { db, project, owner, key, signer, rows } = await fixture(t);
    const sdk = sdkTransport(() => reply());
    const run = service(db, sdk.generate, "ai", signer).bind(
      null,
      owner,
      project,
    );
    const board = (await run("generate", { script: "A" }, key)) as Board;
    const [m] = await rows();
    const sceneId = board.scenes[0].id;
    const operationId = m.operation_id;
    await run("save", { ...board, operations: [{ sceneId, operationId }] });
    board.revision = 1;
    board.scenes[0].description = "Edited";
    await run("save", board);
    const audit = async () =>
      (
        await db.query(
          "SELECT * FROM storyboard_put_audit WHERE project_id=$1 ORDER BY revision",
          [project],
        )
      ).rows;
    const history = await audit();
    assert.equal(history.length, 2);
    for (const item of history) {
      assert.equal(item.operation_id, operationId);
      assert.equal(item.hmac_version, signer.version);
      assert.equal(item.prompt_version, m.prompt_version);
      assert.equal(item.script_hmac, signer.sign("script", "A"));
    }
    assert.notEqual(history[0].scene_hmac, history[1].scene_hmac);
    assert.equal(history[1].revision, 2);
    const http = async () =>
      (
        await db.query(
          "SELECT 1 FROM storyboard_http_measurements WHERE project_id=$1",
          [project],
        )
      ).rowCount;
    const saved = new Promise<void>((resolve, reject) => {
      const recorder = httpRecorder({
        waitingCount: 0,
        async query(sql, args) {
          try {
            await db.query(sql, args);
            resolve();
          } catch (error) {
            reject(error);
          }
        },
      });
      const response = Object.assign(new EventEmitter(), {
        statusCode: 200,
        writableFinished: true,
      });
      recorder.watch(response as ServerResponse, "POST", {
        requestId: m.request_id,
        operationId,
        project,
        action: "generate",
        kind: "new",
      });
      response.emit("finish");
      response.emit("close");
    });
    await saved;
    assert.equal(await http(), 1);
    if (deletion === "expiry") {
      // Simulate a previously deployed bundle, then read with the current one.
      await db.query(
        "UPDATE storyboard_operation_metrics SET prompt_version='0.9.0',schema_version='0.8.0' WHERE operation_id=$1",
        [operationId],
      );
      await run("operations", undefined, key);
      const [old] = await rows();
      assert.equal(old.prompt_version, "0.9.0");
      assert.equal(old.schema_version, "0.8.0");
      for (const table of [
        "storyboard_operation_metrics",
        "storyboard_http_measurements",
        "storyboard_put_audit",
      ])
        await db.query(
          "UPDATE " +
            table +
            " SET recorded_at=now()-interval '31 days' WHERE operation_id=$1",
          [operationId],
        );
      await cleanupTelemetry(db);
      await run("generate", { script: "A" }, key);
      assert.equal(sdk.count(), 1);
      assert.equal(
        (
          await db.query(
            "SELECT 1 FROM storyboard_closed_keys WHERE operation_id=$1",
            [operationId],
          )
        ).rowCount,
        1,
      );
    } else if (deletion === "project")
      await db.query("DELETE FROM projects WHERE id=$1", [project]);
    else await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
    assert.equal((await audit()).length, 0);
    assert.equal(await http(), 0);
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM storyboard_operation_metrics WHERE operation_id=$1",
          [operationId],
        )
      ).rowCount,
      0,
    );
  });
}

test("G03 abort after dispatch records cancellation without another SDK attempt", async (t) => {
  const { db, owner, project, key, rows } = await fixture(t);
  const sdk = sdkTransport(deferredReply().reply);
  const controller = new AbortController();
  const run = service(db, sdk.generate, "ai").bind(null, owner, project);
  const call = run(
    "generate",
    { script: "test" },
    key,
    undefined,
    controller.signal,
  );
  await sdk.accepted;
  controller.abort();
  await assert.rejects(call, { message: "OUTCOME_UNKNOWN" });
  const [metrics] = await rows();
  assert.equal(metrics.failure_category, "cancelled");
  assert.equal(metrics.input_tokens, null);
  assert.ok(typeof metrics.sdk_ms === "number");
  await assert.rejects(run("generate", { script: "test" }, key), {
    message: "OUTCOME_UNKNOWN",
  });
  assert.equal(sdk.count(), 1);
});

test("G04 missing cache entry rolls back terminal state and SDK metrics together", async (t) => {
  const { db, project, owner, key, rows } = await fixture(t);
  const gate = deferredReply();
  const sdk = sdkTransport(gate.reply);
  const run = service(db, sdk.generate, "ai").bind(null, owner, project);
  const pending = run("generate", { script: "test" }, key);
  await sdk.accepted;
  await db.query("DELETE FROM storyboard_requests WHERE project_id=$1", [
    project,
  ]);
  gate.release(reply());
  await assert.rejects(pending, { message: "IDEMPOTENCY_CONFLICT" });
  const [m] = await rows();
  assert.equal(m.sdk_ms, null);
  assert.equal(m.input_tokens, null);
  const state = await run("operations", undefined, key);
  assert.ok(state && "status" in state && state.status === "IN_PROGRESS");
  assert.equal(sdk.count(), 1);
});
