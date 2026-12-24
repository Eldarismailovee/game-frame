import type { Pool } from "pg";
import { randomUUID } from "node:crypto";

// A real temporary owner exercises the same FK and starter trigger as signup.
export async function addProject(db: Pool, project: string) {
  const owner = randomUUID();
  await db.query(
    `INSERT INTO "user"(id,email,name,"emailVerified","createdAt","updatedAt")
    VALUES ($1,$2,'QA',false,now(),now())`,
    [owner, owner + "@example.com"],
  );
  try {
    await db.query(
      "INSERT INTO projects(id,title,owner_id) VALUES ($1,'QA',$2)",
      [project, owner],
    );
    return owner;
  } catch (error) {
    await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
    throw error;
  }
}
