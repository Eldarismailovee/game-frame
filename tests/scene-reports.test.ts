import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import { createSceneReports } from "../src/scene-reports.ts";
import { digest } from "../src/provenance.ts";
import { service } from "../src/service.ts";
import type { Board } from "../src/model.ts";
import { addProject } from "./owner.ts";

const config = {
  STORYBOARD_REPORTS_ENABLED: "true",
  STORYBOARD_REPORTS_RECIPIENT: "qa",
};
const external = { ...config, STORYBOARD_REPORTS_CHANNEL: "smtp" };
const card = { description: "Test", durationSec: 5, imagePrompt: "Test" };
async function fixture(t: TestContext, source: "ai" | "demo" = "ai") {
  const db = new Pool();
  const project = randomUUID();
  const owner = await addProject(db, project);
  t.after(async () => {
    try {
      await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
      await db.query("DELETE FROM auth_limits WHERE bucket=$1", [
        digest("storyboard-report:" + owner),
      ]);
    } finally {
      await db.end();
    }
  });
  const run = service(
    db,
    async (input) => (input.target ? card : { scenes: [card] }),
    source,
  ).bind(null, owner, project);
  let operationId = "";
  const board = (await run(
    "generate",
    { script: "QA" },
    randomUUID(),
    undefined,
    undefined,
    (id) => (operationId = id),
  )) as Board;
  const sceneId = board.scenes[0].id;
  const data = { sceneId, operationId, reason: "unsafe" };
  const registry = async () =>
    (
      await db.query("SELECT * FROM storyboard_reports WHERE project_id=$1", [
        project,
      ])
    ).rows;
  const send = createSceneReports(db, config).submit.bind(null, owner, project);
  return { db, project, owner, board, data, registry, run, send };
}

test("G08 disabled, unknown channel and missing recipient short circuit before SQL", async () => {
  const db = new Pool();
  let calls = 0;
  const adapter = async () => {
    calls++;
    return true;
  };
  try {
    for (const env of [
      {},
      { ...config, STORYBOARD_REPORTS_ENABLED: "TRUE" },
      { ...config, STORYBOARD_REPORTS_ENABLED: "false" },
      { STORYBOARD_REPORTS_ENABLED: "true" },
      { ...config, STORYBOARD_REPORTS_RECIPIENT: " " },
      { ...config, STORYBOARD_REPORTS_CHANNEL: "bad" },
    ]) {
      const reports = createSceneReports(db, env, adapter);
      assert.equal(reports.enabled, false);
      await assert.rejects(reports.submit("nobody", "none", {}), {
        status: 404,
      });
    }
    assert.equal(createSceneReports(db, external).enabled, false);
    assert.equal(calls, 0);
    assert.equal(db.totalCount, 0);
  } finally {
    await db.end();
  }
});

test("G08 registry enforces strict reasons, scene ownership and evidence TTL", async (t) => {
  const { db, project, data, send, registry } = await fixture(t);
  const other = await fixture(t);
  for (const input of [
    { ...data, comment: "forbidden" },
    { ...data, reason: "arbitrary" },
    { ...data, sceneId: "bogus" },
  ])
    await assert.rejects(send(input), z.ZodError);
  await assert.rejects(
    createSceneReports(db, config).submit(other.owner, project, data),
    { status: 404 },
  );
  await assert.rejects(send(other.data), { status: 422 });
  await assert.rejects(send({ ...data, sceneId: randomUUID() }), {
    status: 422,
  });
  await db.query(
    "UPDATE storyboard_scene_evidence SET expires_at=statement_timestamp() WHERE operation_id=$1",
    [data.operationId],
  );
  await assert.rejects(send(data), { status: 422 });
  assert.equal((await registry()).length, 0);
});

test("G08 rejects demo and manual cards and unsuccessful operations", async (t) => {
  const demo = await fixture(t, "demo");
  await assert.rejects(demo.send(demo.data), { status: 422 });
  const { db, project, owner, board, send, data, run } = await fixture(t);
  const manual = { ...card, id: randomUUID() };
  await run("save", { ...board, scenes: [manual], operations: [] });
  await assert.rejects(send({ ...data, sceneId: manual.id }), { status: 422 });
  const failed = service(db, async () => ({}), "ai");
  let operationId = "";
  await assert.rejects(
    failed(
      owner,
      project,
      "regenerate",
      { ...board, revision: 1, scenes: [manual] },
      randomUUID(),
      manual.id,
      undefined,
      (id) => (operationId = id),
    ),
    { status: 502 },
  );
  await assert.rejects(send({ ...data, operationId, sceneId: manual.id }), {
    status: 422,
  });
});

test("G08 saved AI survives evidence expiry, old attribution cannot replace the new one", async (t) => {
  const { db, data, board, send, run } = await fixture(t);
  const ref = { sceneId: data.sceneId, operationId: data.operationId };
  await run("save", { ...board, operations: [ref] });
  const draft = { ...board, revision: 1 };
  let operationId = "";
  await run(
    "regenerate",
    draft,
    randomUUID(),
    data.sceneId,
    undefined,
    (id) => (operationId = id),
  );
  const replacement = { ...ref, operationId };
  await run("save", { ...draft, operations: [replacement] });
  await assert.rejects(send(data), { status: 422 });
  await db.query(
    "DELETE FROM storyboard_scene_evidence WHERE operation_id=$1",
    [operationId],
  );
  const receipt = await send({ ...replacement, reason: "other" });
  assert.equal(receipt.status, "accepted");
  assert.deepEqual(await send({ ...replacement, reason: "other" }), receipt);
});

test("G08 concurrent dispatch is committed once before delivery and replays the receipt", async (t) => {
  const { db, project, owner, data, registry } = await fixture(t);
  let resolve!: (confirmed: boolean) => void;
  const gate = new Promise<boolean>((r) => (resolve = r));
  let notify!: () => void;
  const started = new Promise<void>((r) => (notify = r));
  let calls = 0;
  const api = createSceneReports(db, external, async () => {
    calls++;
    notify();
    return gate;
  });
  const submit = () => api.submit(owner, project, data);
  const first = submit();
  await Promise.race([started, first]);
  const pending = await submit();
  assert.equal(pending.status, "pending");
  assert.equal((await registry())[0].accepted_at, null);
  resolve(true);
  const accepted = await first;
  assert.deepEqual(accepted, { ...pending, status: "accepted" });
  assert.deepEqual(await submit(), accepted);
  assert.equal(calls, 1);
  const off = createSceneReports(
    db,
    { ...external, STORYBOARD_REPORTS_ENABLED: "false" },
    async () => {
      calls++;
      return true;
    },
  );
  await assert.rejects(off.submit(owner, project, data), { status: 404 });
  assert.equal((await registry()).length, 1);
  assert.equal(calls, 1);
  await db.query("DELETE FROM projects WHERE id=$1", [project]);
  assert.equal((await registry()).length, 0);
});

test("G08 missing acknowledgement never claims delivery or dispatches twice", async (t) => {
  const { db, project, owner, data, registry } = await fixture(t);
  let calls = 0;
  const api = createSceneReports(db, external, async () => {
    calls++;
    throw new Error("test");
  });
  const response = await api.submit(owner, project, data);
  assert.equal(response.status, "unconfirmed");
  assert.deepEqual(await api.submit(owner, project, data), response);
  assert.equal(calls, 1);
  await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
  assert.equal((await registry()).length, 0);
});

test("G08 rate limit is shared across service instances for an account", async (t) => {
  const { db, owner, data, send, registry } = await fixture(t);
  await send(data);
  await db.query(
    "UPDATE auth_limits SET attempts=8,expires=now()+interval '1 minute' WHERE bucket=$1",
    [digest("storyboard-report:" + owner)],
  );
  await assert.rejects(send({ ...data, reason: "other" }), { status: 429 });
  assert.equal((await registry()).length, 1);
});
