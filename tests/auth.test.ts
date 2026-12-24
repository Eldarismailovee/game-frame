import { hash } from "@node-rs/argon2";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { ServerResponse, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { sendAuthResponse } from "../src/auth-response.ts";
import { createHmac } from "node:crypto";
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
test("Better Auth registration, login, revocation, reset, consent, deletion and limits", async () => {
  const db = new Pool();
  const email = randomUUID() + "@example.com",
    password = randomUUID(),
    ip = randomUUID();
  try {
    let link = "";
    for (const provider of ["GOOGLE", "APPLE", "GITHUB"]) {
      process.env[provider + "_CLIENT_ID"] = "example";
      process.env[provider + "_CLIENT_SECRET"] = randomUUID();
    }
    const secret = randomUUID() + randomUUID();
    const { route, session } = createAuth(
      db,
      origin,
      secret,
      async (_, url) => {
        link = url;
      },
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
    for (const [provider, scope] of Object.entries({
      google: ["openid", "email"],
      apple: ["email"],
      github: ["user:email"],
    })) {
      const response = await call("/auth/social", { provider });
      await checkCookies(response, "state");
      const data = await response.json();
      assert.equal(response.status, 200);
      const url = new URL(data.url);
      assert.deepEqual(
        url.searchParams.get("scope")?.split(" ").sort(),
        scope.sort(),
      );
    }
    await assert.rejects(
      call("/register", { email, password: " ".repeat(12) }),
      ZodError,
    );
    const register = await call("/register", {
      email: email.toUpperCase(),
      password,
    });
    assert.equal(register.status, 200);
    assert.equal((await call("/register", { email, password })).status, 200);
    const account = await db.query(
      'SELECT u.id,u.marketing,a.password FROM "user" u JOIN account a ON a."userId"=u.id WHERE u.email=$1',
      [email],
    );
    const user = account.rows[0];
    assert.equal(user.marketing, false);
    assert.ok(user.password.startsWith("$argon2id$"));
    const wrong = await call("/login", { email, password: randomUUID() });
    const unknown = await call("/login", { email: "test-" + email, password });
    assert.equal(wrong.status, 401);
    assert.deepEqual(await wrong.json(), await unknown.json());
    const login = async (p: string = password) => {
      const res = await call("/login", { email, password: p });
      assert.equal(res.status, 200);
      const cookie = res.headers
        .getSetCookie()
        .find((c) => c.includes("session_token="))!;
      for (const flag of ["HttpOnly", "Secure", "SameSite=Lax"])
        assert.ok(cookie.toLowerCase().includes(flag.toLowerCase()));
      return cookie.split(";")[0];
    };
    const first = await login(),
      second = await login();
    assert.ok(first !== second);
    for (const [path, cookie] of [
      ["/auth/key/register-options", second],
      ["/auth/key/options", ""],
    ]) {
      const options = await call(path, {}, cookie);
      await checkCookies(options, "better-auth-passkey");
      assert.ok((await options.json()).challenge);
    }
    assert.equal(
      (
        await db.query(
          "SELECT id FROM projects JOIN storyboards ON projects.id=storyboards.project_id WHERE owner_id=$1",
          [user.id],
        )
      ).rowCount,
      1,
    );
    const get = (cookie: string) => session(new Headers({ cookie }));
    await call("/auth/logout", {}, first);
    await assert.rejects(get(first));
    assert.equal((await get(second)).user.id, user.id);
    const reset = await call("/reset-password", { email });
    const missing = await call("/reset-password", { email: "other-" + email });
    assert.deepEqual(await reset.json(), await missing.json());
    assert.ok(link.startsWith(origin + "/#reset="));
    const newPassword = " " + randomUUID() + " ";
    const token = link.split("=")[1];
    await assert.rejects(
      call("/reset-password/confirm", { token, newPassword: " ".repeat(12) }),
      ZodError,
    );
    assert.equal(
      (await call("/reset-password/confirm", { token, newPassword })).status,
      200,
    );
    await assert.rejects(get(second));
    assert.ok(
      !(await call("/reset-password/confirm", { token, newPassword })).ok,
    );
    const last = await login(newPassword);
    const updated = await call("/auth/marketing", { marketing: true }, last);
    assert.ok(updated.ok);
    await checkCookies(updated, "session_token");
    await assert.rejects(
      call("/auth/marketing", { marketing: false, name: "extra" }, last),
      ZodError,
    );
    assert.equal((await get(last)).user.marketing, true);
    await call("/reset-password", { email });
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
    await assert.rejects(get(last));
    for (const sql of [
      'SELECT id FROM "user" WHERE id=$1',
      'SELECT id FROM session WHERE "userId"=$1',
      'SELECT id FROM account WHERE "userId"=$1',
      "SELECT id FROM projects WHERE owner_id=$1",
      "SELECT id FROM verification WHERE value=$1",
    ]) {
      assert.equal((await db.query(sql, [user.id])).rowCount, 0);
    }
    for (const path of ["/login", "/register", "/reset-password"]) {
      const fixed = randomUUID(),
        address = randomUUID() + "@example.com";
      for (let n = 0; n < 8; n++) {
        for (const [target, source] of [
          [address, randomUUID()],
          [randomUUID() + "@example.com", fixed],
        ]) {
          const attempt = call(path, { email: target, extra: 1 }, "", source);
          if (path === "/login") assert.equal((await attempt).status, 401);
          else await assert.rejects(attempt, ZodError);
        }
      }
      await assert.rejects(call(path, { email: address }, "", randomUUID()), {
        message: "RATE_LIMIT",
      });
      await assert.rejects(
        call(path, { email: randomUUID() + "@example.com" }, "", fixed),
        { message: "RATE_LIMIT" },
      );
      const bucket = createHmac("sha256", secret)
        .update(path + "|ip:" + fixed)
        .digest("hex");
      await db.query(
        "UPDATE auth_limits SET expires=now()-interval '1 second' WHERE bucket=$1",
        [bucket],
      );
      const next = call(
        path,
        { email: randomUUID() + "@example.com", extra: 1 },
        "",
        fixed,
      );
      if (path === "/login") assert.equal((await next).status, 401);
      else await assert.rejects(next, ZodError);
      const { rows } = await db.query(
        "SELECT attempts,expires>now() AS active FROM auth_limits WHERE bucket=$1",
        [bucket],
      );
      assert.deepEqual(rows, [{ attempts: 1, active: true }]);
    }
  } finally {
    await db.query('DELETE FROM "user" WHERE email=$1', [email]);
    await db.end();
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
