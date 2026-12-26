import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { repairLegacyOperations } from "../src/legacy-operations.ts";
import { service } from "../src/service.ts";
import { storyboard, storyboardResponse } from "../release/storyboard.mts";

test("concurrent_migration_respects_lock_timeout", async () => {
  const pool = new Pool();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(841739,1)");
    await assert.rejects(
      promisify(execFile)(process.execPath, ["src/migrate.ts"], {
        timeout: 12000,
      }),
      { code: 1, killed: false, stderr: /55P03|lock timeout/ },
    );
  } finally {
    await db.query("ROLLBACK");
    db.release();
    await pool.end();
  }
});

test("migration_006_preserves_confirmed_legacy_results", async () => {
  const schema = "legacy_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ options: "-c search_path=" + schema });
  const db = await pool.connect();
  const sql = (name: string) =>
    readFileSync(new URL("../src/" + name + ".sql", import.meta.url), "utf8");
  const board = storyboard.parse({
    revision: 0,
    script: "QA",
    scenes: [
      {
        id: randomUUID(),
        description: "Scene",
        imagePrompt: "Light",
        durationSec: 5,
      },
    ],
  });
  const card = board.scenes[0];
  const keys = Array.from({ length: 6 }, () => randomUUID());
  try {
    await db.query("CREATE SCHEMA " + schema);
    await db.query(`CREATE TABLE "user"(id text PRIMARY KEY);
     INSERT INTO "user" VALUES ('a');
     CREATE TABLE storyboard_migrations(version text PRIMARY KEY,applied_at timestamptz DEFAULT now());`);
    await db.query(sql("001_storyboards"));
    await db.query(
      "INSERT INTO projects(id,owner_id,title) VALUES('p','a','QA')",
    );
    await db.query(sql("005_scene_provenance"));
    const outcomes = [
      board,
      card,
      { error: "RATE_LIMIT" },
      null,
      { error: "OUTCOME_UNKNOWN" },
      { ...board, scenes: [] },
    ];
    for (const [i, result] of outcomes.entries()) {
      const input =
        i === 1
          ? ["regenerate", card.id, board]
          : ["generate", undefined, "QA"];
      const fingerprint = createHash("sha256")
        .update(JSON.stringify(input))
        .digest("hex");
      await db.query(
        "INSERT INTO storyboard_requests(project_id,request_key,fingerprint,result) VALUES ('p',$1,$2,$3)",
        [keys[i], fingerprint, result],
      );
    }
    await db.query(
      "INSERT INTO storyboard_migrations(version) VALUES('006_storyboard_operations')",
    );
    for (const name of [
      "006_storyboard_operations",
      "007_storyboard_telemetry",
      "008_storyboard_reports",
      "009_operation_integrity",
    ])
      await db.query(sql(name));
    await repairLegacyOperations(db);
    const run = service(pool, async () =>
      assert.fail("unexpected SDK dispatch"),
    ).bind(null, "a", "p");
    assert.deepEqual(await run("generate", { script: "QA" }, keys[0]), board);
    assert.deepEqual(await run("regenerate", board, keys[1], card.id), card);
    assert.equal(
      storyboardResponse.parse(await run("recover", null)).provenance[card.id]
        .source,
      "unknown",
    );
    await assert.rejects(run("generate", { script: "changed" }, keys[0]), {
      status: 409,
    });
    await assert.rejects(run("generate", { script: "QA" }, keys[2]), {
      status: 429,
      message: "RATE_LIMIT",
    });
    for (const key of keys.slice(3))
      await assert.rejects(run("generate", { script: "QA" }, key), {
        message: "OUTCOME_UNKNOWN",
      });
    await db.query(
      "UPDATE storyboard_requests SET created_at=now()-interval '2 hours'",
    );
    await assert.rejects(run("generate", { script: "QA" }, keys[0]), {
      status: 410,
    });
  } finally {
    await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    db.release();
    await pool.end();
  }
});
