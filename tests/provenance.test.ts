import putExample from "../examples/storyboard-put.json" with { type: "json" };
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { ZodError } from "zod";
import {
  editableCard,
  generation,
  putStoryboard,
  storyboard,
  storyboardResponse,
} from "../release/storyboard.mts";
import { service } from "../src/service.ts";
import { cleanupEvidence } from "../src/provenance.ts";
import { addProject } from "./owner.ts";
import type { Board, Card } from "../src/model.ts";

const fields = { description: "Сцена", durationSec: 5, imagePrompt: "Свет" };
const manual = () => ({ ...fields, id: randomUUID() });
const initial = (...scenes: Card[]) => ({ script: "QA", revision: 0, scenes });

async function fixture(t: TestContext, source: "ai" | "demo" = "ai") {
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
  let calls = 0;
  const app = service(
    db,
    async (input) => {
      calls++;
      return input.target ? fields : { scenes: [fields, fields] };
    },
    source,
  );
  const run = app.bind(null, owner, project);
  const get = async () => storyboardResponse.parse(await run("read", null));
  const put = async (body: unknown) =>
    storyboardResponse.parse(await run("save", body));
  async function generate(key: string = randomUUID()) {
    let operationId = "";
    const board = storyboard.parse(
      await run(
        "generate",
        { script: "QA" },
        key,
        undefined,
        undefined,
        (id) => {
          operationId = id;
        },
      ),
    );
    assert.ok(operationId);
    const operations = board.scenes.map((s) => ({
      sceneId: s.id,
      operationId,
    }));
    return { board, operations, operationId };
  }
  return {
    db,
    project,
    owner,
    app,
    run,
    get,
    put,
    generate,
    calls: () => calls,
  };
}

test("contract: partial fields belong to the form only and model output stays strict", () => {
  assert.ok(putStoryboard.safeParse(putExample).success);
  const blank = { ...manual(), description: "", imagePrompt: "  " };
  assert.ok(editableCard.safeParse(blank).success);
  assert.ok(!putStoryboard.safeParse(initial(blank)).success);
  assert.ok(generation.safeParse({ scenes: [fields] }).success);
  assert.ok(!generation.safeParse({ scenes: [manual()] }).success);
  const card = manual();
  for (const scenes of [
    [card, { ...card, id: card.id.toUpperCase() }],
    [{ ...card, id: "bad" }],
    [{ ...card, durationSec: 1.5 }],
  ])
    assert.ok(!putStoryboard.safeParse(initial(...scenes)).success);
});

test("E8: competing initial saves and conflicting edits commit exactly one document with its origins", async (t) => {
  const { put, get } = await fixture(t);
  async function race(left: Board, right: Board) {
    const results = await Promise.allSettled([put(left), put(right)]);
    const good = results.filter((r) => r.status === "fulfilled");
    const bad = results.filter((r) => r.status === "rejected");
    assert.equal(good.length, 1);
    assert.equal(bad.length, 1);
    assert.equal(bad[0].reason.status, 409);
    assert.deepEqual(await get(), good[0].value);
    return good[0].value;
  }
  const a = manual(),
    b = manual();
  const { revision, scenes } = await race(initial(a, b), initial(b, a));
  const saved = await race(
    { ...initial(scenes[0]), revision },
    { ...initial(...scenes, manual()), revision },
  );
  assert.equal(saved.revision, 2);
});

test("PUT: delete in place, append only, preserve edited AI origin and legacy JSON", async (t) => {
  const { db, project, generate, put, get } = await fixture(t);
  const { board, operations, operationId } = await generate();
  const [a, b] = board.scenes;
  const c = manual();
  const first = await put({ ...board, operations });
  assert.deepEqual(first.provenance[a.id], {
    source: "ai",
    operationId,
    editedManually: false,
  });
  for (const scenes of [
    [b, a],
    [a, c, b],
  ])
    await assert.rejects(put({ ...board, revision: 1, scenes }), {
      status: 422,
    });
  const next = await put({
    ...board,
    revision: 1,
    scenes: [{ ...a, durationSec: 8 }, c],
  });
  assert.deepEqual(next.provenance[a.id], {
    source: "ai",
    operationId,
    editedManually: true,
  });
  assert.equal(next.provenance[c.id].source, "manual");
  assert.deepEqual(await get(), next);
  const {
    rows: [stored],
  } = await db.query("SELECT document FROM storyboards WHERE project_id=$1", [
    project,
  ]);
  assert.deepEqual(stored.document, {
    script: board.script,
    scenes: next.scenes,
  });
  assert.equal(
    (
      await db.query(
        "SELECT 1 FROM storyboard_scene_origins WHERE project_id=$1 AND scene_id=$2",
        [project, b.id],
      )
    ).rowCount,
    0,
  );
});

test("E10: reject foreign owners, operations, mismatched scenes and client-supplied origin before PUT", async (t) => {
  const { app, project, put, generate, run } = await fixture(t);
  const other = await fixture(t);
  const { board, operations } = await generate();
  const foreign = await other.generate();
  await assert.rejects(app(other.owner, project, "save", board), {
    status: 404,
  });
  for (const invalid of [foreign.operations[0].operationId, randomUUID()]) {
    await assert.rejects(
      put({
        ...board,
        operations: [{ ...operations[0], operationId: invalid }],
      }),
      { status: 422, message: "INVALID_OPERATION" },
    );
  }
  const wrong = manual();
  await assert.rejects(
    put({
      ...initial(wrong),
      operations: [{ ...operations[0], sceneId: wrong.id }],
    }),
    { status: 422 },
  );
  await assert.rejects(put({ ...board, provenance: {} }), ZodError);
  await assert.rejects(
    put({ ...board, scenes: [{ ...wrong, source: "ai" }] }),
    ZodError,
  );
  await assert.rejects(
    put({ ...board, operations: [operations[0], operations[0]] }),
    ZodError,
  );
  assert.equal(await run("read", null), null);
});

test("E10: legacy reads are unknown, regenerated manual additions use the server's source", async (t) => {
  const { db, project, get, put, run } = await fixture(t, "demo");
  const a = manual(),
    b = manual();
  const old = { script: "QA", scenes: [a] };
  await db.query("INSERT INTO storyboards VALUES($1,$2,1)", [project, old]);
  assert.equal((await get()).provenance[a.id].source, "unknown");
  const draft = { ...old, revision: 1, scenes: [a, b] };
  let operationId = "";
  const replacement = await run(
    "regenerate",
    draft,
    randomUUID(),
    b.id,
    undefined,
    (id) => {
      operationId = id;
    },
  );
  const saved = await put({
    ...draft,
    scenes: [a, replacement],
    operations: [{ sceneId: b.id, operationId }],
  });
  assert.equal(saved.provenance[a.id].source, "unknown");
  assert.deepEqual(saved.provenance[b.id], {
    source: "demo",
    operationId,
    editedManually: false,
  });
});

test("E13: 48h proof expires independently of the response cache, retained origins and closed keys", async (t) => {
  const { db, project, generate, put, calls } = await fixture(t);
  const key = randomUUID();
  const { board, operations, operationId } = await generate(key);
  assert.equal((await generate(key)).operationId, operationId);
  assert.equal(calls(), 1);
  await db.query("DELETE FROM storyboard_requests WHERE project_id=$1", [
    project,
  ]);
  await assert.rejects(generate(key), { status: 410 });
  assert.equal(calls(), 1);
  const [a, b] = board.scenes;
  const { rows } = await db.query(
    "SELECT expires_at > now()+interval '47 hours' AND expires_at <= now()+interval '48 hours' AS live FROM storyboard_scene_evidence WHERE operation_id=$1",
    [operationId],
  );
  assert.deepEqual(rows, [{ live: true }, { live: true }]);
  const first = await put({ ...initial(a), operations: [operations[0]] });
  assert.equal(first.provenance[a.id].source, "ai");
  await db.query(
    "UPDATE storyboard_scene_evidence SET expires_at=now()-interval '1 second' WHERE operation_id=$1",
    [operationId],
  );
  const second = await put({ ...board, revision: 1, operations });
  assert.equal(second.provenance[b.id].source, "unknown");
  await cleanupEvidence(db);
  assert.equal(
    (
      await db.query(
        "SELECT 1 FROM storyboard_scene_evidence WHERE operation_id=$1",
        [operationId],
      )
    ).rowCount,
    0,
  );
  const next = await put({
    ...board,
    revision: 2,
    operations,
    scenes: [a, { ...b, description: "Правка" }],
  });
  assert.equal(next.provenance[a.id].source, "ai");
  assert.equal(next.provenance[b.id].source, "unknown");
  assert.equal(next.scenes[1].description, "Правка");
  const fake = manual();
  await assert.rejects(
    put({
      ...initial(fake),
      revision: 3,
      operations: [{ sceneId: fake.id, operationId }],
    }),
    { status: 422 },
  );
});

for (const mode of ["project", "user"])
  test("E13: cascading deletion through " + mode, async (t) => {
    const { db, owner, project, generate, put } = await fixture(t);
    const { board, operations, operationId } = await generate();
    await put({ ...board, operations });
    if (mode === "project")
      await db.query("DELETE FROM projects WHERE id=$1", [project]);
    else await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
    for (const sql of [
      "SELECT 1 FROM storyboard_scene_origins WHERE project_id=$1",
      "SELECT 1 FROM storyboard_closed_keys WHERE project_id=$1",
      "SELECT 1 FROM storyboard_requests WHERE project_id=$1",
    ])
      assert.equal((await db.query(sql, [project])).rowCount, 0);
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM storyboard_scene_evidence WHERE operation_id=$1",
          [operationId],
        )
      ).rowCount,
      0,
    );
  });

async function savedWithReport(t: TestContext) {
  const f = await fixture(t);
  const key = randomUUID();
  const generated = await f.generate(key);
  await f.put({ ...generated.board, operations: generated.operations });
  await f.db.query(
    `INSERT INTO storyboard_reports(project_id,operation_id,scene_id,reason,recipient,status)
    VALUES ($1,$2,$3,'other','qa','pending')`,
    [f.project, generated.operationId, generated.board.scenes[0].id],
  );
  return { ...f, ...generated, key };
}

test("deleting the previous owner preserves transferred project history and closes the key", async (t) => {
  const a = await savedWithReport(t);
  const b = await fixture(t);
  await a.db.query("UPDATE projects SET owner_id=$1 WHERE id=$2", [
    b.owner,
    a.project,
  ]);
  await a.db.query('DELETE FROM "user" WHERE id=$1', [a.owner]);
  const { rows } = await a.db.query(
    `SELECT owner_id,status,
    (SELECT count(*)::int FROM storyboard_scene_origins WHERE operation_id=k.operation_id) AS origins,
    (SELECT count(*)::int FROM storyboard_put_audit WHERE operation_id=k.operation_id) AS audit,
    (SELECT count(*)::int FROM storyboard_reports WHERE operation_id=k.operation_id) AS reports
    FROM storyboard_closed_keys k WHERE operation_id=$1`,
    [a.operationId],
  );
  assert.deepEqual(rows, [
    { owner_id: null, status: "SUCCEEDED", origins: 2, audit: 2, reports: 1 },
  ]);
  const run = a.app.bind(null, b.owner, a.project);
  await assert.rejects(run("operations", undefined, a.key), { status: 404 });
  await assert.rejects(run("generate", { script: "QA" }, a.key), {
    message: "IDEMPOTENCY_CONFLICT",
  });
  assert.equal(a.calls(), 1);
  const saved = storyboardResponse.parse(
    await run("save", { ...a.board, revision: 1, operations: a.operations }),
  );
  assert.equal(
    saved.provenance[a.operations[0].sceneId].operationId,
    a.operationId,
  );
});

test("project and operation must agree across history tables", async (t) => {
  const a = await savedWithReport(t);
  const b = await fixture(t);
  const { operationId } = await b.generate();
  await a.db.query(
    `INSERT INTO storyboard_http_measurements(request_id,route_template,method,handling_kind,status_code,http_ms,operation_id,project_id)
    VALUES(gen_random_uuid(),'generate','POST','new',200,1,$1,$2)`,
    [a.operationId, a.project],
  );
  for (const table of [
    "storyboard_scene_origins",
    "storyboard_put_audit",
    "storyboard_reports",
    "storyboard_http_measurements",
  ]) {
    await assert.rejects(
      a.db.query(
        "UPDATE " + table + " SET operation_id=$1 WHERE project_id=$2",
        [operationId, a.project],
      ),
      { code: "23503" },
      table,
    );
  }
});

test("cached tokens require known and sufficient input tokens", async (t) => {
  const f = await fixture(t);
  const { operationId } = await f.generate();
  for (const [input, cached, valid] of [
    [1000, 500, true],
    [1000, 1500, false],
    [null, 500, false],
    [null, null, true],
    [1000, -1, false],
  ] as const) {
    const update = f.db.query(
      "UPDATE storyboard_operation_metrics SET input_tokens=$2,cached_tokens=$3 WHERE operation_id=$1",
      [operationId, input, cached],
    );
    if (valid) assert.equal((await update).rowCount, 1);
    else await assert.rejects(update, { code: "23514" });
  }
});
