import { addProject } from "./owner.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import OpenAI from "openai";
import { Failure, openAI, type Board } from "../src/model.ts";
import { storyboardResponse } from "../release/storyboard.mts";
import { service } from "../src/service.ts";
import sample from "../examples/storyboard.json" with { type: "json" };

const card = { description: "Лена", durationSec: 5, imagePrompt: "Утро" };
test("PostgreSQL: deduplication, concurrent inserts and updates, stale revisions", async () => {
  const db = new Pool();
  const id = randomUUID();
  let owner: string | undefined;
  try {
    owner = await addProject(db, id);
    let count = 0;
    const handle = service(db, async (input) => {
      count++;
      return input.target ? card : { scenes: [card, card] };
    });
    const app = handle.bind(null, owner);
    const key = randomUUID();
    const generate = () => app(id, "generate", { script: sample.script }, key);
    const results = await Promise.allSettled([generate(), generate()]);
    const board = (await generate()) as Board;
    assert.ok(results.some((r) => r.status === "fulfilled"));
    assert.equal(count, 1);
    assert.equal(await app(id, "read", null), null);
    const { provenance: origins, ...draft } = storyboardResponse.parse(
      await app(id, "recover", null),
    );
    assert.deepEqual(draft, board);
    for (const card of board.scenes)
      assert.equal(origins[card.id].source, "demo");
    await db.query(
      "UPDATE storyboard_requests SET created_at=now()-interval '61 minutes' WHERE project_id=$1",
      [id],
    );
    assert.equal(await app(id, "recover", null), null);
    await db.query(
      "UPDATE storyboard_requests SET created_at=now() WHERE project_id=$1",
      [id],
    );
    await assert.rejects(app(id, "generate", { script: "Другое" }, key), {
      message: "IDEMPOTENCY_CONFLICT",
    });
    for (const revision of [0, 1]) {
      const put = () => app(id, "save", { ...board, revision });
      const saved = await Promise.allSettled([put(), put()]);
      assert.equal(saved.filter((s) => s.status === "fulfilled").length, 1);
      await assert.rejects(put(), { message: "CONFLICT" });
    }
    const { provenance, ...current } = storyboardResponse.parse(
      await app(id, "read", null),
    );
    assert.equal(current.revision, 2);
    assert.deepEqual(await app(id, "recover", null), {
      ...current,
      provenance,
    });
    assert.deepEqual(current.scenes, board.scenes);
    const target = current.scenes[1].id;
    const retry = randomUUID();
    await app(id, "regenerate", current, retry, target);
    assert.deepEqual(await app(id, "regenerate", current, retry, target), {
      ...card,
      id: target,
    });
    await assert.rejects(
      app(id, "regenerate", current, randomUUID(), randomUUID()),
      { message: "INVALID_TARGET" },
    );
    assert.equal(count, 2);
  } finally {
    if (owner) await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
    await db.end();
  }
});

test("SDK: real request serialization, strict schemas and safe errors without network", async () => {
  const calls: Array<{ url: string; body: any }> = [];
  let reply: unknown;
  const client = new OpenAI({
    apiKey: "dummy",
    fetch: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({ object: "response", ...(reply as object) });
    },
  });
  const run = openAI(client, {
    model: "test",
    generateMs: 5000,
    regenerateMs: 5000,
    maxTokens: 2000,
  });
  const response = (value: unknown) => ({
    status: "completed",
    output: [
      {
        type: "message",
        content: [{ type: "output_text", text: JSON.stringify(value) }],
      },
    ],
  });
  reply = response({ scenes: [card] });
  assert.deepEqual(await run({ script: "test" }), { scenes: [card] });
  reply = response(card);
  assert.deepEqual(
    await run({ script: "test", target: sample.scenes[0] }),
    card,
  );
  for (const { url, body } of calls) {
    assert.ok(url.endsWith("/v1/responses"));
    assert.equal(body.text.format.strict, true);
    assert.equal(body.store, false);
    assert.equal(body.response_format, undefined);
  }
  reply = {
    status: "incomplete",
    output: [],
    incomplete_details: { reason: "max_output_tokens" },
  };
  await assert.rejects(run({ script: "test" }), {
    message: "MODEL_OUTPUT_TRUNCATED",
  });
  reply = {
    status: "completed",
    output: [
      { type: "message", content: [{ type: "refusal", refusal: "secret" }] },
    ],
  };
  await assert.rejects(run({ script: "test" }), { message: "MODEL_REFUSAL" });
  reply = response({ scenes: [] });
  await assert.rejects(run({ script: "test" }), { message: "INVALID_OUTPUT" });
  assert.equal(calls.length, 5);
});

test("failed claims: require a fresh key after known and ambiguous failures", async () => {
  const db = new Pool();
  const project = randomUUID();
  let owner: string | undefined;
  try {
    owner = await addProject(db, project);
    for (const code of [
      "RATE_LIMIT",
      "INVALID_OUTPUT",
      "TIMEOUT",
      "CANCELLED",
    ]) {
      let calls = 0;
      const handle = service(db, async () => {
        if (++calls === 1) {
          if (code === "INVALID_OUTPUT") return {};
          throw new Failure(code === "RATE_LIMIT" ? 429 : 504, code);
        }
        return { scenes: [card] };
      });
      const app = handle.bind(null, owner);
      const key = randomUUID();
      const run = (token = key) =>
        app(project, "generate", { script: "QA" }, token);
      const message =
        code === "TIMEOUT" || code === "CANCELLED" ? "OUTCOME_UNKNOWN" : code;
      await assert.rejects(run(), { message });
      await assert.rejects(run(), { message });
      assert.equal(calls, 1);
      await run(randomUUID());
      assert.equal(calls, 2);
    }
  } finally {
    if (owner) await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
    await db.end();
  }
});

test("SDK abort reaches the outgoing request", { timeout: 3000 }, async () => {
  const controller = new AbortController();
  let aborted = false;
  const client = new OpenAI({
    apiKey: "dummy",
    fetch: async (_, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
        controller.abort();
      }),
  });
  const run = openAI(client, {
    model: "test",
    generateMs: 5000,
    regenerateMs: 5000,
    maxTokens: 2000,
  });
  await assert.rejects(run({ script: "QA" }, controller.signal), {
    message: "CANCELLED",
  });
  assert.equal(aborted, true);
});

test("ownership is checked again after generation without holding a connection", async () => {
  const db = new Pool({ max: 1, connectionTimeoutMillis: 3000 });
  const project = randomUUID();
  const users: string[] = [];
  try {
    const owner = await addProject(db, project);
    users.push(owner);
    const next = await addProject(db, randomUUID());
    users.push(next);
    let calls = 0;
    const handle = service(db, async () => {
      calls++;
      await db.query("UPDATE projects SET owner_id=$2 WHERE id=$1", [
        project,
        next,
      ]);
      return { scenes: [card] };
    });
    for (const action of [
      "read",
      "recover",
      "save",
      "generate",
      "regenerate",
    ] as const) {
      await assert.rejects(handle(next, project, action, {}, randomUUID()), {
        message: "NOT_FOUND",
      });
    }
    assert.equal(calls, 0);
    const key = randomUUID();
    await assert.rejects(
      handle(owner, project, "generate", { script: "QA" }, key),
      { message: "NOT_FOUND" },
    );
    assert.equal(calls, 1);
    const { rows } = await db.query(
      "SELECT result FROM storyboard_requests WHERE project_id=$1 AND request_key=$2",
      [project, key],
    );
    assert.deepEqual(rows, [{ result: null }]);
    await assert.rejects(
      handle(next, project, "generate", { script: "QA" }, key),
      { message: "IDEMPOTENCY_CONFLICT" },
    );
    assert.equal(calls, 1);
  } finally {
    await db.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
    await db.end();
  }
});
