import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { Pool } from "pg";
import { createAuth } from "../src/auth.ts";
import type { service } from "../src/service.ts";
import { snapshot } from "../tests/isolation.ts";
import { storyboardResponse } from "../release/storyboard.mts";

export function isolated() {
  const root = realpathSync(".");
  assert.match(root, /^\/tmp\/storyboard-load\.[a-zA-Z0-9]{8}$/);
  assert.equal(realpathSync(".preview"), root + "/.preview");
  assert.equal(process.env.PGHOST, root + "/.preview");
  assert.equal(process.env.PGDATABASE, "postgres");
  assert.equal(process.env.STORYBOARD_FREE_TEST_CONFIRMED, "no");
  assert.ok(
    !Object.keys(process.env).some((k) =>
      /^(OPENAI_|SMTP_|MAIL_FROM|DATABASE_URL|BASE_URL|PREVIEW_URL)/.test(k),
    ),
  );
}

export async function seed(
  db: Pool,
  origin: string,
  auth: ReturnType<typeof createAuth>,
  handle: ReturnType<typeof service>,
  vus: number,
) {
  isolated();
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  const mode = await fetch(origin + "/mode", { redirect: "error" });
  assert.equal((await mode.json()).live, false);
  const {
    rows: [info],
  } = await db.query(
    "SELECT current_setting('data_directory') AS dir,current_setting('listen_addresses') AS tcp",
  );
  assert.equal(info.dir, process.cwd() + "/.preview/db");
  assert.equal(info.tcp, "");
  await db.query(
    "CREATE TABLE load_clients(slot int PRIMARY KEY, project_id text UNIQUE, owner_id text)",
  );
  const clients = [];
  for (let vu = 0; vu < vus; vu++) {
    // As in S5: independent Better Auth sessions, synthetic addresses and real owners.
    const email = randomUUID() + "@example.invalid",
      password = randomUUID(),
      ip = randomUUID();
    const login = async (path: string) => {
      const res = await auth.route(
        new Request(origin + path, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ email, password }),
        }),
        ip,
      );
      assert.equal(res.status, 200);
      return res;
    };
    await login("/register");
    const res = await login("/login");
    const cookie = res.headers
      .getSetCookie()
      .find((s) => s.includes("session_token="))
      ?.split(";")[0];
    assert.ok(cookie);
    const { user } = await auth.session(new Headers({ cookie }));
    const projects = [];
    for (const n of [1, 20]) {
      const id = randomUUID(),
        script = id;
      await db.query(
        "INSERT INTO projects(id,title,owner_id) VALUES($1,$2,$3)",
        [id, script, user.id],
      );
      await db.query("INSERT INTO load_clients VALUES($1,$2,$3)", [
        vu * 2 + projects.length,
        id,
        user.id,
      ]);
      const scenes = Array.from({ length: n }, (_, i) => ({
        id: randomUUID(),
        description: script + "-" + i,
        imagePrompt: script,
        durationSec: 5,
      }));
      const { provenance, ...board } = storyboardResponse.parse(
        await handle(user.id, id, "save", { script, revision: 0, scenes }),
      );
      const key = randomUUID();
      await handle(user.id, id, "regenerate", board, key, scenes[0].id);
      projects.push({ id, board, key });
    }
    clients.push({ email, cookie, projects });
  }
  const pair = clients.slice(0, 2);
  const emails = pair.map((c) => c.email);
  const before = await snapshot(db, emails);
  for (const [actor, other] of [
    [pair[0], pair[1]],
    [pair[1], pair[0]],
  ]) {
    const p = other.projects[0];
    for (const suffix of ["", "/operations"]) {
      const res = await fetch(
        origin + "/projects/" + p.id + "/storyboard" + suffix,
        {
          redirect: "error",
          headers: { cookie: actor.cookie, origin, "Idempotency-Key": p.key },
        },
      );
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: "NOT_FOUND" });
      assert.ok(!res.headers.has("storyboard-operation-id"));
      assert.deepEqual(await snapshot(db, emails), before);
    }
  }
  return clients.map(({ cookie, projects }) => ({ cookie, projects }));
}
export type Clients = Awaited<ReturnType<typeof seed>>;
