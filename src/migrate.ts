import { repairLegacyOperations } from "./legacy-operations.ts";
import { getMigrations } from "better-auth/db/migration";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { databaseConfig } from "./config.ts";
import { Pool } from "pg";
import { authConfig } from "./auth.ts";
import sample from "../examples/storyboard.json" with { type: "json" };
import { storyboard } from "../release/storyboard.mts";

// The migration owns a transaction while Better Auth inspects the schema on a second client.
// This is a short-lived CLI pool, independent of DB_POOL_MAX on the HTTP server.
const db = new Pool({ ...databaseConfig(process.env), max: 2 });
const connection = await db.connect();
try {
  await connection.query("BEGIN");
  // Serialize schema inspection and DDL, including concurrent local launches.
  await connection.query("SET LOCAL lock_timeout = '2s'");
  await connection.query("SELECT pg_advisory_xact_lock(841739,1)");
  const options = authConfig(
    db,
    "https://localhost",
    randomBytes(48).toString("hex"),
  );
  const plan = await getMigrations(options);
  const ddl = await plan.compileMigrations();
  await connection.query(ddl);
  await connection.query(`CREATE TABLE IF NOT EXISTS storyboard_migrations (
    version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  // The first three migrations also support installations predating this ledger.
  for (const file of [
    "001_storyboards",
    "002_auth",
    "003_starter",
    "004_auth_integrity",
    "005_scene_provenance",
    "006_storyboard_operations",
    "007_storyboard_telemetry",
    "008_storyboard_reports",
    "009_operation_integrity",
  ]) {
    const claimed = await connection.query(
      "INSERT INTO storyboard_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING",
      [file],
    );
    if (claimed.rowCount) {
      await connection.query(
        readFileSync(new URL("./" + file + ".sql", import.meta.url), "utf8"),
      );
      if (file === "009_operation_integrity")
        await repairLegacyOperations(connection);
    }
  }
  const { script, scenes } = storyboard.parse(sample);
  await connection.query(
    `INSERT INTO storyboard_starter(singleton,document) VALUES (true,$1)
      ON CONFLICT (singleton) DO UPDATE SET document=EXCLUDED.document
      WHERE storyboard_starter.document IS DISTINCT FROM EXCLUDED.document`,
    [{ script, scenes }],
  );
  await connection.query("COMMIT");
} catch (error) {
  await connection.query("ROLLBACK");
  throw error;
} finally {
  connection.release();
  await db.end();
}
