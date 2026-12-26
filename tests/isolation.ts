import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type {
  Browser,
  BrowserContext,
  Page,
  APIResponse,
} from "playwright-core";
import { storyboard, storyboardResponse } from "../release/storyboard.mts";

// Compare counts and row contents, including revision, results, token usage and
// audit. Return only digests, never credentials or customer text in diagnostics.
// Rate buckets and per-request HTTP timings legitimately change on rejection.
export async function snapshot(db: Pool, emails: string[]) {
  return (
    await db.query(
      `
    WITH users AS (SELECT * FROM "user" WHERE email=ANY($1)),
    projects_owned AS (SELECT * FROM projects WHERE owner_id IN (SELECT id FROM users)),
    keys AS (SELECT * FROM storyboard_closed_keys WHERE project_id IN (SELECT id FROM projects_owned))
    SELECT * FROM (
      ${Object.entries({
        users: "users",
        sessions: 'session WHERE "userId" IN (SELECT id FROM users)',
        accounts: 'account WHERE "userId" IN (SELECT id FROM users)',
        projects: "projects_owned",
        keys: "keys",
        ...Object.fromEntries(
          [
            "storyboards",
            "storyboard_requests",
            "storyboard_scene_origins",
            "storyboard_put_audit",
            "storyboard_reports",
          ].map((table) => [
            table,
            table + " WHERE project_id IN (SELECT id FROM projects_owned)",
          ]),
        ),
        evidence:
          "storyboard_scene_evidence WHERE operation_id IN (SELECT operation_id FROM keys)",
        metrics:
          "storyboard_operation_metrics WHERE operation_id IN (SELECT operation_id FROM keys)",
      })
        .map(
          ([name, query]) => `
        SELECT '${name}' AS name, count(*)::int AS count,
        md5(string_agg(to_jsonb(r)::text, ',' ORDER BY to_jsonb(r)::text)) AS digest
        FROM (SELECT * FROM ${query}) r`,
        )
        .join(" UNION ALL ")}
    ) data ORDER BY name`,
      [emails],
    )
  ).rows;
}

type Client = BrowserContext["request"];
type Call = [method: string, path: string, data?: object, key?: string];
function call(api: Client, [method, path, data, key]: Call) {
  return api.fetch(path, {
    method,
    data,
    headers: key ? { "Idempotency-Key": key } : {},
  });
}
async function ok(response: APIResponse, status = 200) {
  assert.equal(response.status(), status, new URL(response.url()).pathname);
  return response.json();
}
function operation(response: APIResponse) {
  const id = response.headers()["storyboard-operation-id"];
  assert.ok(id);
  assert.equal(response.headers()["storyboard-source"], "ai");
  return id;
}
function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

export async function isolation(browser: Browser, db: Pool, enabled: boolean) {
  const child = fork(
    new URL("./report-preview.ts", import.meta.url),
    [enabled ? "on" : "off", "isolation"],
    { silent: true },
  );
  const emails = [randomUUID() + "@example.com", randomUUID() + "@example.com"];
  const contexts: BrowserContext[] = [];
  try {
    const [{ origin }] = await Promise.race([
      once(child, "message"),
      once(child, "exit").then(() => {
        throw Error("S5 preview failed");
      }),
    ]);
    async function counts(): Promise<{ sdk: number; mail: number }> {
      const message = once(child, "message");
      child.send("counts");
      const [reply] = await message;
      assert.ok(reply.counts);
      return reply.counts;
    }
    async function context() {
      const ctx = await browser.newContext({
        baseURL: origin,
        ignoreHTTPSErrors: true,
        extraHTTPHeaders: { origin },
      });
      contexts.push(ctx);
      ctx.setDefaultTimeout(6000);
      return ctx;
    }
    const guest = (await context()).request;
    assert.deepEqual(await ok(await guest.get("/mode")), {
      live: true,
      reportsEnabled: enabled,
    });
    async function setup(email: string) {
      const ctx = await context();
      const api = ctx.request;
      const password = randomUUID();
      await ok(await api.post("/register", { data: { email, password } }));
      await ok(await api.post("/login", { data: { email, password } }));
      const { id: owner } = (
        await db.query('SELECT id FROM "user" WHERE email=$1', [email])
      ).rows[0];
      const script = randomUUID();
      const { id } = await ok(
        await api.post("/projects", { data: { title: script } }),
        201,
      );
      const url = "/projects/" + id + "/storyboard";
      const page = await ctx.newPage();
      return { email, password, api, ctx, page, id, owner, url, script };
    }
    const a = await setup(emails[0]);
    const b = await setup(emails[1]);
    const both = [a, b];
    // Use a valid session and writable empty project so that only Origin
    // prevents a real operation, including the SDK transport.
    await unchanged(async () => {
      const headers = {
        origin: "https://other.invalid",
        referer: origin + "/form",
        "Idempotency-Key": randomUUID(),
      };
      for (const [path, data] of [
        [a.url + "/generate", { script: a.script }],
        ["/projects", { title: a.script }],
        ["/auth/logout", {}],
      ] as const) {
        const res = await a.api.post(path, { headers, data });
        assert.deepEqual(await ok(res, 403), { error: "FORBIDDEN" });
      }
    });
    const shared = randomUUID();
    const start = await counts();
    const generated = await Promise.all(
      both.map((u) =>
        call(u.api, [
          "POST",
          u.url + "/generate",
          { script: u.script },
          shared,
        ]),
      ),
    );
    assert.deepEqual(await counts(), { ...start, sdk: start.sdk + 2 });
    assert.notEqual(operation(generated[0]), operation(generated[1]));

    async function exercise(u: typeof a, response: APIResponse) {
      const { api, script, url } = u;
      const draft = storyboard.parse(await ok(response));
      assert.equal(draft.script, script);
      assert.deepEqual(
        draft.scenes.map((s) => s.description),
        [script, script + "-2"],
      );
      const op = operation(response);
      const cached = await ok(
        await call(api, ["GET", url + "/operations", undefined, shared]),
      );
      assert.equal(cached.operationId, op);
      assert.deepEqual(cached.result, draft);
      assert.deepEqual(await ok(await api.get(url + "?recover=1")), draft);
      const operations = draft.scenes.map((s) => ({
        sceneId: s.id,
        operationId: op,
      }));
      const saved = storyboardResponse.parse(
        await ok(await api.put(url, { data: { ...draft, operations } })),
      );
      assert.equal(saved.revision, 1);
      for (const s of draft.scenes)
        assert.equal(saved.provenance[s.id].operationId, op);
      for (const suffix of ["", "?metadata=1", "?recover=1&metadata=1"])
        assert.deepEqual(await ok(await api.get(url + suffix)), saved);
      const { provenance, ...board } = saved;
      const sceneId = board.scenes[0].id;
      const key = randomUUID();
      const regenerate: Call = [
        "POST",
        url + "/scenes/" + sceneId + "/regenerate",
        board,
        key,
      ];
      const replaced = await call(api, regenerate);
      const result = await ok(replaced);
      assert.equal(result.id, sceneId);
      assert.equal(result.description, script);
      const ref = { sceneId, operationId: operation(replaced) };
      const state = await ok(
        await call(api, ["GET", url + "/operations", undefined, key]),
      );
      assert.equal(state.operationId, ref.operationId);
      assert.deepEqual(state.result, result);
      if (enabled) {
        const before = await counts();
        const receipt = await ok(
          await api.post(url + "/reports", {
            data: { ...ref, reason: "other" },
          }),
        );
        assert.equal(receipt.status, "accepted");
        assert.deepEqual(await counts(), { ...before, mail: before.mail + 1 });
      }
      await u.page.goto("/#" + u.id);
      await u.page.getByRole("article").nth(1).waitFor();
      assert.equal(await u.page.locator("p.script").textContent(), script);
      return { ...u, board, ref, key, regenerate };
    }
    const A = await exercise(a, generated[0]);
    const B = await exercise(b, generated[1]);
    const totals = await db.query(
      `SELECT count(*)::int n,sum(input_tokens)::int i,sum(output_tokens)::int o
      FROM storyboard_operation_metrics JOIN storyboard_closed_keys USING(operation_id)
      WHERE project_id=ANY($1)`,
      [[a.id, b.id]],
    );
    assert.deepEqual(totals.rows[0], { n: 4, i: 28, o: 12 });

    async function unchanged(work: () => Promise<void>) {
      const before = await snapshot(db, emails);
      const calls = await counts();
      await work();
      assert.deepEqual(await counts(), calls);
      assert.deepEqual(await snapshot(db, emails), before);
    }
    async function denied(
      api: Client,
      req: Call,
      status = 404,
      code = "NOT_FOUND",
    ) {
      await unchanged(async () => {
        const res = await call(api, req);
        assert.equal(res.status(), status, req[0] + " " + req[1]);
        assert.deepEqual(await res.json(), { error: code });
        for (const name of ["storyboard-operation-id", "storyboard-source"])
          assert.equal(res.headers()[name], undefined);
      });
    }
    const reads = ["", "?recover=1", "?metadata=1", "?recover=1&metadata=1"];
    for (const [me, other] of [
      [A, B],
      [B, A],
    ]) {
      await unchanged(async () => {
        const own = await ok(await me.api.get("/projects"));
        const expected = await db.query(
          "SELECT id,title FROM projects WHERE owner_id=$1 ORDER BY created_at",
          [me.owner],
        );
        assert.deepEqual(own, expected.rows);
        assert.ok(own.some((p: { id: string }) => p.id === me.id));
      });
      const requests: Call[] = [
        ...reads.map((s): Call => ["GET", other.url + s]),
        ["PUT", other.url, { ...other.board, script: me.script }],
        ["POST", other.url + "/generate", { script: other.script }, shared],
        ["POST", other.url + "/generate", { script: me.script }, randomUUID()],
        other.regenerate,
        ["POST", other.regenerate[1], other.board, randomUUID()],
        ["GET", other.url + "/operations", undefined, other.key],
        ["GET", me.url + "/operations", undefined, other.key],
      ];
      for (const req of requests) await denied(me.api, req);
      await denied(
        me.api,
        [
          "PUT",
          me.url,
          {
            ...me.board,
            operations: [
              { sceneId: me.ref.sceneId, operationId: other.ref.operationId },
            ],
          },
        ],
        422,
        "INVALID_OPERATION",
      );
      await denied(
        me.api,
        ["PUT", me.url, { ...me.board, revision: 0 }],
        409,
        "CONFLICT",
      );
      // A matching foreign scene + operation pair must also fail when appended.
      await denied(
        me.api,
        [
          "PUT",
          me.url,
          {
            ...me.board,
            scenes: [...me.board.scenes, other.board.scenes[0]],
            operations: [other.ref],
          },
        ],
        422,
        "INVALID_OPERATION",
      );
      const report = { ...other.ref, reason: "unsafe" };
      for (const expired of [false, true]) {
        if (expired) {
          const update = await db.query(
            "UPDATE storyboard_scene_evidence SET expires_at=now()-interval '1 second' WHERE operation_id=$1",
            [other.ref.operationId],
          );
          assert.equal(update.rowCount, 1);
        }
        await denied(me.api, ["POST", other.url + "/reports", report]);
        await denied(
          me.api,
          ["POST", me.url + "/reports", report],
          enabled ? 422 : 404,
          enabled ? "INVALID_REPORT_TARGET" : "NOT_FOUND",
        );
        if (expired || !enabled)
          await denied(
            other.api,
            ["POST", other.url + "/reports", report],
            enabled ? 422 : 404,
            enabled ? "INVALID_REPORT_TARGET" : "NOT_FOUND",
          );
      }
      // Do not leave an expired fixture for a different server's periodic cleanup
      // to remove during the subsequent comparisons of B's data.
      await db.query(
        "DELETE FROM storyboard_scene_evidence WHERE operation_id=$1 AND expires_at<=now()",
        [other.ref.operationId],
      );
    }
    const protectedCalls: Call[] = [
      ["GET", "/projects"],
      ["POST", "/projects", { title: "guest" }],
      ...reads.map((s): Call => ["GET", A.url + s]),
      ["PUT", A.url, A.board],
      ["POST", A.url + "/generate", { script: A.script }, shared],
      A.regenerate,
      ["GET", A.url + "/operations", undefined, A.key],
    ];
    for (const req of protectedCalls)
      await denied(guest, req, 401, "UNAUTHORIZED");
    await denied(
      guest,
      ["POST", A.url + "/reports", { ...A.ref, reason: "other" }],
      enabled ? 401 : 404,
      enabled ? "UNAUTHORIZED" : "NOT_FOUND",
    );

    // Hold the first SDK response until the competing HTTP request has completed.
    async function pending(user: typeof A) {
      const key = randomUUID();
      const draft = { ...user.board, script: "hold-" + user.script };
      const req: Call = ["POST", user.regenerate[1], draft, key];
      const before = await counts();
      const waiting = once(child, "message");
      const result = call(user.api, req);
      const [event] = await Promise.race([
        waiting,
        result.then((r) => {
          throw Error("Unexpected early response " + r.status());
        }),
      ]);
      assert.ok(event.pending);
      const expected = { ...before, sdk: before.sdk + 1 };
      assert.deepEqual(await counts(), expected);
      return { req, result, expected, key, draft };
    }
    const first = await pending(A);
    await unchanged(async () => {
      const duplicate = await call(A.api, first.req);
      assert.deepEqual(await ok(duplicate, 409), { error: "IN_PROGRESS" });
    });
    child.send("release");
    const single = await first.result;
    assert.equal((await ok(single)).description, first.draft.script);
    assert.equal(
      (
        await ok(
          await call(A.api, [
            "GET",
            A.url + "/operations",
            undefined,
            first.key,
          ]),
        )
      ).operationId,
      operation(single),
    );
    assert.deepEqual(await counts(), first.expected);

    const late = await pending(A);
    await db.query("UPDATE projects SET owner_id=$1 WHERE id=$2", [
      B.owner,
      A.id,
    ]);
    try {
      await unchanged(async () => {
        child.send("release");
        const rejected = await late.result;
        assert.deepEqual(await ok(rejected, 404), { error: "NOT_FOUND" });
        assert.equal(rejected.headers()["storyboard-operation-id"], undefined);
        assert.equal(rejected.headers()["storyboard-source"], undefined);
      });
      await denied(B.api, ["GET", A.url + "/operations", undefined, late.key]);
      await denied(A.api, ["GET", A.url + "/operations", undefined, late.key]);
    } finally {
      await db.query("UPDATE projects SET owner_id=$1 WHERE id=$2", [
        A.owner,
        A.id,
      ]);
    }

    // Replay the actual old cookies from independent contexts, even after
    // Better Auth has removed them in the browser that initiated sign-out.
    async function savedSession(ctx: BrowserContext) {
      const old = await context();
      await old.addCookies(await ctx.cookies());
      await ok(await old.request.get("/projects"));
      return old.request;
    }
    async function mark(page: Page, user: typeof A) {
      await page.getByRole("article").nth(1).waitFor();
      await page.evaluate(
        (data) =>
          sessionStorage.setItem("storyboard.operation", JSON.stringify(data)),
        {
          project: user.id,
          key: shared,
          type: "generate",
          target: null,
          time: Date.now(),
        },
      );
    }
    const second = await A.ctx.newPage();
    await second.goto("/#" + A.id);
    await mark(B.page, B);
    const otherState = await snapshot(db, [B.email]);
    const baseline = await counts();
    for (const action of ["logout", "reset", "delete"]) {
      if (action !== "logout") {
        await ok(
          await A.api.post("/login", {
            data: { email: A.email, password: A.password },
          }),
        );
        for (const tab of [A.page, second]) {
          await tab.goto("about:blank");
          await tab.goto("/#" + A.id);
        }
      }
      for (const tab of [A.page, second]) await mark(tab, A);
      const revoked = [await savedSession(A.ctx)];
      if (action !== "logout") {
        const extra = await context();
        await ok(
          await extra.request.post("/login", {
            data: { email: A.email, password: A.password },
          }),
        );
        revoked.push(await savedSession(extra));
      }
      if (action === "reset") {
        const sent = once(child, "message");
        await ok(
          await guest.post("/reset-password", { data: { email: A.email } }),
        );
        const [{ reset }] = await sent;
        assert.ok(reset.startsWith(origin + "/#reset="));
        A.password = randomUUID();
        const resetPage = await A.ctx.newPage();
        await resetPage.goto(reset);
        await resetPage.locator("input[type=password]").fill(A.password);
        await button(resetPage, "Сохранить пароль").click();
        await resetPage.getByText("Пароль изменён. Войдите заново.").waitFor();
        await resetPage.close();
      } else {
        await button(A.page, "Профиль").click();
        if (action === "logout") await button(A.page, "Выйти").click();
        else {
          await button(A.page, "Удалить аккаунт").click();
          await A.page.getByPlaceholder("Текущий пароль").fill(A.password);
          await button(A.page, "Удалить навсегда").click();
        }
      }
      for (const page of [A.page, second]) {
        await button(page, "Войти").waitFor();
        assert.equal(
          await page.evaluate(() =>
            sessionStorage.getItem("storyboard.operation"),
          ),
          null,
        );
      }
      for (const api of revoked) {
        await denied(api, ["GET", "/projects"], 401, "UNAUTHORIZED");
        await denied(
          api,
          ["GET", A.url + "/operations", undefined, A.key],
          401,
          "UNAUTHORIZED",
        );
      }
      assert.equal(
        (await db.query('SELECT 1 FROM session WHERE "userId"=$1', [A.owner]))
          .rowCount,
        0,
      );
      assert.equal(
        (await db.query('SELECT 1 FROM "user" WHERE id=$1', [A.owner]))
          .rowCount,
        action === "delete" ? 0 : 1,
      );
      assert.deepEqual(await counts(), {
        ...baseline,
        mail: baseline.mail + (action === "logout" ? 0 : 1),
      });
      assert.deepEqual(await snapshot(db, [B.email]), otherState);
      assert.equal(
        await B.page.evaluate(
          () => JSON.parse(sessionStorage.getItem("storyboard.operation")!).key,
        ),
        shared,
      );
      assert.equal((await ok(await B.api.get(B.url))).script, B.script);
      if (action === "logout") {
        // Sign in as B in the same browser profile that previously held A.
        await A.page.locator("input[type=email]").fill(B.email);
        await A.page.locator("input[type=password]").fill(B.password);
        await button(A.page, "Войти").click();
        await A.page.locator("select").selectOption(B.id);
        await A.page
          .getByText(B.script, { exact: true })
          .and(A.page.locator("p.script"))
          .waitFor();
        assert.equal(
          await A.page.locator("select").getByText(A.script).count(),
          0,
        );
        assert.equal(
          await A.page.evaluate(() =>
            sessionStorage.getItem("storyboard.operation"),
          ),
          null,
        );
        await denied(A.api, ["GET", A.url]);
        await button(A.page, "Профиль").click();
        await button(A.page, "Выйти").click();
        await button(A.page, "Войти").waitFor();
        await denied(A.api, ["GET", "/projects"], 401, "UNAUTHORIZED");
      }
    }
  } finally {
    if (child.connected) {
      const exit = once(child, "exit");
      child.disconnect();
      await exit;
    }
    await Promise.allSettled(contexts.map((ctx) => ctx.close()));
    await db.query('DELETE FROM "user" WHERE email=ANY($1)', [emails]);
  }
}
