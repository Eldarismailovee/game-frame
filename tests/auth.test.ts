import { hash } from "@node-rs/argon2";
import { after, describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { Pool } from "pg";
import { createHmac, randomUUID } from "node:crypto";
import { ServerResponse, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { sendAuthResponse } from "../src/auth-response.ts";
import { createAuth, deliveryFailure } from "../src/auth.ts";
async function checkCookies(response: Response, name: string) {
  const expected = response.headers.getSetCookie();
  assert.ok(expected.some((c) => c.includes(name + "=")));
  const output = new ServerResponse(new IncomingMessage(new Socket()));
  output.setHeader("Set-Cookie", ["existing=1"]);
  await sendAuthResponse(output, response.clone());
  assert.ok(
    JSON.stringify(output.getHeader("set-cookie")) ===
      JSON.stringify(["existing=1", ...expected]),
  );
}

const origin = "https://localhost:4174";
describe("Better Auth", () => {
  const db = new Pool();
  after(() => db.end());

  function fixture(options: Parameters<typeof createAuth>[4] = {}) {
    const email = randomUUID() + "@example.com";
    const password = randomUUID();
    const ip = randomUUID();
    const secret = randomUUID() + randomUUID();
    let link = "";
    const { route, session } = createAuth(
      db,
      origin,
      secret,
      async (_, url) => {
        link = url;
      },
      { env: {}, ...options },
    );
    const call = (
      path: string,
      body: object,
      cookie = "",
      source: string = ip,
    ) =>
      route(
        new Request(origin + path, {
          method: "POST",
          headers: { origin, cookie, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        source,
      );
    const login = async (p: string = password) => {
      const res = await call("/login", { email, password: p });
      assert.equal(res.status, 200);
      const production = options.env?.NODE_ENV === "production";
      if (production) {
        assert.deepEqual(
          res.headers.getSetCookie().map((header) => header.split("=", 1)[0]),
          ["__Host-session"],
        );
      }
      const cookie = res.headers
        .getSetCookie()
        .find((c) => c.startsWith(production ? "__Host-session=" : "session="));
      assert.ok(cookie);
      assert.equal(/; Secure/i.test(cookie), production);
      assert.doesNotMatch(cookie, /; Domain=/i);
      for (const flag of ["HttpOnly", "Path=/", "SameSite=Lax"])
        assert.ok(cookie.toLowerCase().includes(flag.toLowerCase()));
      return cookie.split(";")[0];
    };

    const get = (cookie: string) => session(new Headers({ cookie }));
    async function requestReset() {
      const response = await call("/reset-password", { email });
      assert.ok(response.ok);
      assert.ok(link.startsWith(origin + "/#reset="));
      return link.split("=")[1];
    }
    return {
      email,
      password,
      ip,
      secret,
      route,
      call,
      login,
      get,
      requestReset,
    };
  }

  async function registered(t: TestContext, env: NodeJS.ProcessEnv = {}) {
    const ctx = fixture({ env });
    const { call, email, password } = ctx;
    t.after(async () => {
      await db.query('DELETE FROM "user" WHERE email=$1', [email]);
    });
    const response = await call("/register", {
      email: email.toUpperCase(),
      password,
    });
    assert.equal(response.status, 200);
    const { rows } = await db.query(
      'SELECT u.id,u.marketing,a.password FROM "user" u JOIN account a ON a."userId"=u.id WHERE u.email=$1',
      [email],
    );
    assert.equal(rows.length, 1);
    return { ...ctx, user: rows[0] };
  }

  for (const [provider, scope] of Object.entries({
    google: ["email", "openid"],
    apple: ["email"],
    github: ["user:email"],
  })) {
    test(provider + " requests minimal scopes and sets state", async () => {
      const prefix = provider.toUpperCase();
      const { call } = fixture({
        env: {
          [prefix + "_CLIENT_ID"]: "example",
          [prefix + "_CLIENT_SECRET"]: randomUUID(),
        },
      });
      const response = await call("/auth/social", { provider });
      assert.equal(response.status, 200);
      await checkCookies(response, "state");
      const url = new URL((await response.json()).url);
      assert.deepEqual(url.searchParams.get("scope")?.split(" ").sort(), scope);
    });
  }

  test("session lists no providers without OAuth configuration", async () => {
    const { route, ip } = fixture();
    const response = await route(new Request(origin + "/auth/session"), ip);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).providers, []);
  });

  test("registration rejects a whitespace-only password", async () => {
    const { call, email } = fixture();
    await assert.rejects(
      call("/register", { email, password: " ".repeat(12) }),
      ZodError,
    );
  });

  test("registration uses Argon2id and defaults marketing to off", async (t) => {
    const { user } = await registered(t);
    assert.equal(user.marketing, false);
    assert.ok(user.password.startsWith("$argon2id$"));
  });

  test("duplicate registration succeeds without duplicating the starter project", async (t) => {
    const { user, call, email, password } = await registered(t);
    assert.equal((await call("/register", { email, password })).status, 200);
    assert.equal(
      (
        await db.query(
          "SELECT id FROM projects JOIN storyboards ON projects.id=storyboards.project_id WHERE owner_id=$1",
          [user.id],
        )
      ).rowCount,
      1,
    );
  });

  test("wrong password and unknown address give the same login failure", async (t) => {
    const { call, email, password } = await registered(t);
    const wrong = await call("/login", { email, password: randomUUID() });
    const unknown = await call("/login", { email: "test-" + email, password });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(await wrong.json(), await unknown.json());
  });

  test("production session uses the host-only secure cookie", async (t) => {
    const { login, get } = await registered(t, { NODE_ENV: "production" });
    const cookie = await login();
    await get(cookie);
    for (const name of ["session", "__Secure-better-auth.session_token"])
      await assert.rejects(get(cookie.replace("__Host-session", name)), {
        message: "UNAUTHORIZED",
      });
  });

  test("login rotates cookies and logout revokes only the selected session", async (t) => {
    const { call, user, get, login } = await registered(t);
    const first = await login();
    const second = await login();
    assert.ok(first !== second);
    assert.ok((await call("/auth/logout", {}, first)).ok);
    await assert.rejects(get(first), { message: "UNAUTHORIZED" });
    assert.equal((await get(second)).user.id, user.id);
  });

  test("passkey options preserve registration and login challenges", async (t) => {
    const { call, login } = await registered(t);
    for (const [path, cookie] of [
      ["/auth/key/register-options", await login()],
      ["/auth/key/options", ""],
    ]) {
      const options = await call(path, {}, cookie);
      await checkCookies(options, "better-auth-passkey");
      assert.ok((await options.json()).challenge);
    }
  });

  test("password reset hides account existence", async (t) => {
    const { call, email } = await registered(t);
    const reset = await call("/reset-password", { email });
    const missing = await call("/reset-password", { email: "other-" + email });
    assert.equal(reset.status, 200);
    assert.equal(missing.status, 200);
    assert.deepEqual(await reset.json(), await missing.json());
  });

  test("reset token is single-use and changing password revokes all sessions", async (t) => {
    const { call, login, get, requestReset } = await registered(t);
    const first = await login();
    const second = await login();
    const token = await requestReset();
    const newPassword = " " + randomUUID() + " ";
    await assert.rejects(
      call("/reset-password/confirm", { token, newPassword: " ".repeat(12) }),
      ZodError,
    );
    assert.equal(
      (await call("/reset-password/confirm", { token, newPassword })).status,
      200,
    );
    await assert.rejects(get(first), { message: "UNAUTHORIZED" });
    await assert.rejects(get(second), { message: "UNAUTHORIZED" });
    assert.ok(
      !(await call("/reset-password/confirm", { token, newPassword })).ok,
    );

    await login(newPassword);
  });

  test("marketing opt-in updates the session and rejects extra fields", async (t) => {
    const { call, login, get } = await registered(t);
    const last = await login();
    const updated = await call("/auth/marketing", { marketing: true }, last);
    assert.ok(updated.ok);
    await checkCookies(updated, "session");
    await assert.rejects(
      call("/auth/marketing", { marketing: false, name: "extra" }, last),
      ZodError,
    );
    assert.equal((await get(last)).user.marketing, true);
  });

  test("legacy short passwords still work for login and deletion", async (t) => {
    const { call, login, user } = await registered(t);
    // Simulate a credential created before the new minimum length.
    const legacy = randomUUID().slice(0, 9);
    await db.query(
      'UPDATE account SET password=$1 WHERE "userId"=$2 AND "providerId"=$3',
      [await hash(legacy), user.id, "credential"],
    );
    const legacySession = await login(legacy);
    assert.equal(
      (await call("/auth/delete", { password: legacy }, legacySession)).status,
      200,
    );
  });

  test("deletion removes account data, outstanding resets and other sessions", async (t) => {
    const { call, login, user, password, get, requestReset } =
      await registered(t);
    const last = await login();
    await requestReset();
    assert.ok((await call("/auth/delete", { password }, await login())).ok);
    await assert.rejects(get(last), { message: "UNAUTHORIZED" });
    for (const sql of [
      'SELECT id FROM "user" WHERE id=$1',
      'SELECT id FROM session WHERE "userId"=$1',
      'SELECT id FROM account WHERE "userId"=$1',
      "SELECT id FROM projects WHERE owner_id=$1",
      "SELECT id FROM verification WHERE value=$1",
    ]) {
      assert.equal((await db.query(sql, [user.id])).rowCount, 0);
    }
  });

  for (const path of ["/login", "/register", "/reset-password"]) {
    for (const key of ["ip", "email"] as const) {
      test(path + " limits " + key + " until the window expires", async () => {
        const client = await db.connect();
        try {
          // PostgreSQL now() stays fixed for all attempts in this transaction.
          await client.query("BEGIN");
          const ctx = fixture({ limitDb: client });
          const attempt = () => {
            const email =
              key === "email" ? ctx.email : randomUUID() + "@example.com";
            const ip = key === "ip" ? ctx.ip : randomUUID();
            return ctx.call(path, { email, extra: 1 }, "", ip);
          };
          // Invalid payloads reach validation only when the limiter allows them.
          async function allowed() {
            if (path === "/login") assert.equal((await attempt()).status, 401);
            else await assert.rejects(attempt(), ZodError);
          }
          for (let n = 0; n < 8; n++) await allowed();
          await assert.rejects(attempt(), { message: "RATE_LIMIT" });
          const bucket = createHmac("sha256", ctx.secret)
            .update(path + "|" + key + ":" + ctx[key])
            .digest("hex");
          await client.query(
            "UPDATE auth_limits SET expires=now()-interval '1 second' WHERE bucket=$1",
            [bucket],
          );
          await allowed();
          const { rows } = await client.query(
            "SELECT attempts,expires>now() AS active FROM auth_limits WHERE bucket=$1",
            [bucket],
          );
          assert.deepEqual(rows, [{ attempts: 1, active: true }]);
        } finally {
          try {
            await client.query("ROLLBACK");
          } finally {
            client.release();
          }
        }
      });
    }
  }
});

test("SMTP diagnostics exclude addresses, links and raw server responses", () => {
  const info = deliveryFailure(
    Object.assign(new Error("private"), {
      code: "EAUTH",
      responseCode: 535,
      response: "private",
    }),
    "test",
  );
  assert.deepEqual(info, {
    event: "RESET_DELIVERY_FAILED",
    code: "EAUTH",
    smtpStatus: 535,
    deliveryId: "test",
  });
  assert.equal(deliveryFailure({ code: "private" }, "test").code, "UNKNOWN");
});

test("missing template rolls back user creation", async () => {
  const db = new Pool();
  const client = await db.connect();
  const id = randomUUID();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM storyboard_starter");
    await client.query("SAVEPOINT signup");
    await assert.rejects(
      client.query(
        'INSERT INTO "user"(id,email,name,"emailVerified","createdAt","updatedAt") VALUES ($1,$2,$3,false,now(),now())',
        [id, id + "@example.com", "test"],
      ),
      { code: "P0002" },
    );
    await client.query("ROLLBACK TO SAVEPOINT signup");
    assert.equal(
      (await client.query('SELECT id FROM "user" WHERE id=$1', [id])).rowCount,
      0,
    );
    assert.equal(
      (await client.query("SELECT id FROM projects WHERE owner_id=$1", [id]))
        .rowCount,
      0,
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await db.end();
  }
});
