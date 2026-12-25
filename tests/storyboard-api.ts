import { request, type APIRequestContext } from "playwright-core";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { storyboard, storyboardResponse } from "../release/storyboard.mts";

export async function checkStoryboardApi(
  api: APIRequestContext,
  base: string,
  foreign: string,
) {
  const headers = { origin: base };
  const create = await api.post(base + "/projects", {
    headers,
    data: { title: "API QA" },
  });
  assert.equal(create.status(), 201);
  const url = base + "/projects/" + (await create.json()).id + "/storyboard";
  const key = randomUUID();
  const generateRequest = {
    headers: { ...headers, "Idempotency-Key": key, "X-Request-Id": key },
    data: { script: "API QA" },
  };
  const generate = await api.post(url + "/generate", generateRequest);
  assert.equal(generate.status(), 200);
  const requestId = generate.headers()["x-request-id"];
  assert.ok(requestId && requestId !== key);
  const operationId = generate.headers()["storyboard-operation-id"];
  assert.ok(operationId);
  const board = storyboard.parse(await generate.json());
  const options = { headers: { "Idempotency-Key": key } };
  const operationsUrl = url + "/operations";
  const recovered = await api.get(operationsUrl, options);
  assert.equal(recovered.status(), 200);
  assert.deepEqual(await recovered.json(), {
    operationId,
    status: "SUCCEEDED",
    result: board,
  });
  const invalid = await api.get(operationsUrl);
  assert.equal(invalid.status(), 422);
  assert.equal(
    new Set(
      [
        requestId,
        recovered.headers()["x-request-id"],
        invalid.headers()["x-request-id"],
      ].filter(Boolean),
    ).size,
    3,
  );
  assert.equal(
    (
      await api.get(operationsUrl, {
        headers: { "Idempotency-Key": randomUUID() },
      })
    ).status(),
    404,
  );
  assert.equal(
    (
      await api.get(
        base + "/projects/" + foreign + "/storyboard/operations",
        options,
      )
    ).status(),
    404,
  );
  const outsider = await request.newContext({ ignoreHTTPSErrors: true });
  const credentials = {
    email: randomUUID() + "@example.com",
    password: randomUUID(),
  };
  try {
    assert.equal((await outsider.get(operationsUrl, options)).status(), 401);
    for (const path of ["/register", "/login"])
      assert.ok(
        (await outsider.post(base + path, { headers, data: credentials })).ok(),
      );
    assert.equal((await outsider.get(operationsUrl, options)).status(), 404);
  } finally {
    await outsider.post(base + "/auth/delete", {
      headers,
      data: { password: credentials.password },
    });
    await outsider.dispose();
  }
  const sceneId = board.scenes[0].id;
  const data = { ...board, operations: [{ sceneId, operationId }] };
  assert.equal(
    (
      await api.put(base + "/projects/" + foreign + "/storyboard", {
        headers,
        data,
      })
    ).status(),
    404,
  );
  assert.equal(
    (await api.put(url, { headers, data: { ...data, source: "ai" } })).status(),
    422,
  );
  assert.equal(
    (
      await api.put(url, {
        headers,
        data: { ...data, operations: [{ sceneId, operationId: randomUUID() }] },
      })
    ).status(),
    422,
  );
  const race = await Promise.all([
    api.put(url, { headers, data }),
    api.put(url, { headers, data }),
  ]);
  assert.deepEqual(race.map((r) => r.status()).sort(), [200, 409]);
  const saved = storyboardResponse.parse(
    await race.find((r) => r.ok())!.json(),
  );
  assert.deepEqual(saved.provenance[sceneId], {
    source: "demo",
    operationId,
    editedManually: false,
  });
  assert.deepEqual(await (await api.get(url)).json(), saved);
  const legacy = storyboard.parse(
    await (await api.get(url + "?recover=1")).json(),
  );
  legacy.scenes[0].description = "Правка";
  const updated = storyboard.parse(
    await (await api.put(url, { headers, data: legacy })).json(),
  );
  assert.equal(updated.revision, 2);
  const replay = await api.post(url + "/generate", generateRequest);
  assert.equal(replay.headers()["storyboard-operation-id"], operationId);
  assert.deepEqual(await replay.json(), board);
  const read = storyboardResponse.parse(await (await api.get(url)).json());
  assert.deepEqual(read.provenance[sceneId], {
    source: "demo",
    operationId,
    editedManually: true,
  });
}
