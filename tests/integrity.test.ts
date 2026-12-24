import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";

test("deletion matches exact reset and WebAuthn owners and cascades only owned projects", async () => {
  const db = new Pool();
  const client = await db.connect();
  const owner = randomUUID().slice(0, 8);
  const other = owner + "0";
  try {
    await client.query("BEGIN");
    for (const id of [owner, other]) {
      await client.query(
        `INSERT INTO "user"(id,email,name,"emailVerified","createdAt","updatedAt")
        VALUES ($1,$2,'QA',false,now(),now())`,
        [id, id + "@example.com"],
      );
    }
    const {
      rows: [project],
    } = await client.query("SELECT id FROM projects WHERE owner_id=$1", [
      owner,
    ]);
    await client.query(
      "INSERT INTO storyboard_requests(project_id,request_key,fingerprint) VALUES($1,$2,'test')",
      [project.id, randomUUID()],
    );
    const deleted = [
      owner,
      ...["registration", "authentication"].map((type) =>
        JSON.stringify({ type, userData: { id: owner } }),
      ),
    ];
    const kept = [
      other,
      JSON.stringify({
        type: "registration",
        userData: { id: other, name: owner },
      }),
      JSON.stringify({ type: "other", userData: { id: owner } }),
      "{broken" + owner,
    ];
    const ids: string[] = [];
    for (const value of [...deleted, ...kept]) {
      const id = randomUUID();
      ids.push(id);
      await client.query(
        `INSERT INTO verification(id,identifier,value,"expiresAt","createdAt","updatedAt")
        VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`,
        [id, randomUUID(), value],
      );
    }
    await client.query("SET LOCAL enable_seqscan=off");
    const plan = await client.query(
      "EXPLAIN SELECT id FROM verification WHERE storyboard_verification_owner(value)=$1",
      [owner],
    );
    assert.match(JSON.stringify(plan.rows), /verification_owner_idx/);
    await client.query("SET LOCAL enable_seqscan=on");
    await client.query('DELETE FROM "user" WHERE id=$1', [owner]);
    const { rows } = await client.query(
      "SELECT value FROM verification WHERE id=ANY($1::text[])",
      [ids],
    );
    assert.deepEqual(new Set(rows.map((r) => r.value)), new Set(kept));
    assert.equal(
      (await client.query("SELECT id FROM projects WHERE owner_id=$1", [other]))
        .rowCount,
      1,
    );
    assert.equal(
      (await client.query("SELECT id FROM projects WHERE id=$1", [project.id]))
        .rowCount,
      0,
    );
    for (const table of ["storyboards", "storyboard_requests"]) {
      assert.equal(
        (
          await client.query(
            "SELECT project_id FROM " + table + " WHERE project_id=$1",
            [project.id],
          )
        ).rowCount,
        0,
      );
    }
    assert.equal(
      (
        await client.query(
          "SELECT relpersistence FROM pg_class WHERE oid='auth_limits'::regclass",
        )
      ).rows[0].relpersistence,
      "u",
    );
    await assert.rejects(
      client.query(
        "INSERT INTO projects(id,owner_id,title) VALUES ($1,$2,'QA')",
        [randomUUID(), owner],
      ),
      { code: "23503" },
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await db.end();
  }
});
