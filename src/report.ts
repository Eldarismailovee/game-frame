import { databaseConfig } from "./config.ts";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";

const sql = readFileSync(
  new URL("../reports/storyboard-v1.sql", import.meta.url),
  "utf8",
);
const utc = z.iso
  .datetime()
  .refine((s) => s.endsWith("Z") && !/\.\d{4}/.test(s));
const rate = z.number().nonnegative().nullish();
const tariff = z.strictObject({
  model: z.string().min(1),
  version: z.string().min(1),
  valid_from: utc,
  valid_to: utc.nullish(),
  input_rate: rate,
  cached_rate: rate,
  output_rate: rate,
});
const options = z
  .strictObject({
    from: utc,
    to: utc,
    tariffs: z.array(tariff),
    project: z.string().min(1).optional(),
    dropped: z.int().nonnegative().optional(),
  })
  .refine(
    (x) =>
      Date.parse(x.from) < Date.parse(x.to) &&
      !(x.project && x.dropped !== undefined),
  );

export async function storyboardReport(
  db: Pool | PoolClient,
  input: z.input<typeof options>,
) {
  const { from, to, tariffs, project, dropped } = options.parse(input);
  const lastEnd = new Map<string, number>();
  for (const row of tariffs.sort(
    (a, b) => Date.parse(a.valid_from) - Date.parse(b.valid_from),
  )) {
    const start = Date.parse(row.valid_from);
    const end = row.valid_to ? Date.parse(row.valid_to) : Infinity;
    if (start >= end || start < (lastEnd.get(row.model) ?? -Infinity))
      throw new Error("INVALID_TARIFF_PERIOD");
    lastEnd.set(row.model, end);
  }
  const { rows } = await db.query(sql, [
    from,
    to,
    JSON.stringify(tariffs),
    project,
    dropped,
  ]);
  return { from, to, ...rows[0].report };
}

if (import.meta.main) {
  const db = new Pool(databaseConfig(process.env));
  try {
    const [from, to, file, dropped] = process.argv.slice(2);
    const tariffs = JSON.parse(readFileSync(file, "utf8"));
    const report = await storyboardReport(db, {
      from,
      to,
      tariffs,
      dropped:
        dropped === undefined
          ? undefined
          : z.string().regex(/^\d+$/).transform(Number).parse(dropped),
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(
      error instanceof z.ZodError ||
        (error instanceof Error && error.message === "INVALID_TARIFF_PERIOD")
        ? "INVALID_REPORT_PARAMETERS"
        : "REPORT_FAILED",
    );
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}
