import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { storyboardReport } from "../src/report.ts";
import tariffs from "../reports/example-rates.json" with { type: "json" };
import { addProject } from "./owner.ts";

const from = "2026-11-01T00:00:00Z",
  to = "2027-01-01T00:00:00Z";

test("G07 SQL: UTC bounds, price changes, failures, missing usage and distinct primary HTTP timings", async () => {
  const db = new Pool();
  const project = randomUUID();
  const owner = await addProject(db, project);
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL TIME ZONE 'Pacific/Auckland'");
    const run = () => storyboardReport(c, { from, to, tariffs, project });
    async function seed({
      at = from,
      error = null,
      ms = 10,
      model = "gpt-test",
      source = "ai",
      cache = 20,
      usage = true,
      legacy = false,
    }: {
      at?: string;
      error?: string | null;
      ms?: number | null;
      model?: string | null;
      source?: string;
      cache?: number | null;
      usage?: boolean;
      legacy?: boolean;
    } = {}) {
      const op = randomUUID(),
        req = randomUUID();
      const status =
        error === "OUTCOME_UNKNOWN"
          ? "UNKNOWN_EXPIRED"
          : error
            ? "FAILED"
            : "SUCCEEDED";
      await c.query(
        `INSERT INTO storyboard_closed_keys(operation_id,owner_id,project_id,key_hash,fingerprint,status,error_code,created_at,closed_at)
      VALUES($1,$2,$3,$4,'test',$5,$6,$7,$7)`,
        [op, owner, project, randomUUID(), status, error, at],
      );
      if (!legacy)
        await c.query(
          `INSERT INTO storyboard_operation_metrics(operation_id,request_id,action,source,base_revision,
      prompt_version,schema_version,actual_model,sdk_ms,input_tokens,output_tokens,cached_tokens)
      VALUES($1,$2,'generate',$3,0,'v1','s1',$4,$5,$6,$7,$8)`,
          [
            op,
            req,
            source,
            model,
            ms,
            usage ? 100 : null,
            usage ? 10 : null,
            usage ? cache : null,
          ],
        );
      return { op, req };
    }
    async function http(
      { op, req }: { op: string | null; req: string },
      ms: number,
      status: number,
      kind = "new",
    ) {
      const method = kind === "save" ? "PUT" : kind === "read" ? "GET" : "POST";
      await c.query(
        `INSERT INTO storyboard_http_measurements(request_id,project_id,operation_id,recorded_at,method,route_template,handling_kind,status_code,http_ms)
      VALUES($1,$2,$3,$4,$5,'/storyboard',$6,$7,$8)`,
        [req, project, op, from, method, kind, status, ms],
      );
    }
    await seed({ at: to });
    await seed({ at: "2026-10-31T23:59:59.999Z" });
    await seed({ source: "demo" });
    await seed({ error: "NOT_SENT" });
    await seed({ legacy: true });
    const a = await seed();
    const b = await seed({ at: tariffs[1].valid_from, ms: 30 });
    await http(a, 100, 200);
    await http(b, 200, 201);
    await http({ op: a.op, req: randomUUID() }, 9999, 200, "replay");
    await http({ op: a.op, req: randomUUID() }, 9999, 200, "read");
    await http({ op: null, req: randomUUID() }, 9999, 403, "rejected");
    await http({ op: null, req: randomUUID() }, 33, 200, "save");
    await http({ op: null, req: randomUUID() }, 77, 409, "save");
    const first = await run();
    assert.equal(first.total.sdk_calls, 2);
    assert.equal(first.without_metrics, 1);
    assert.equal(first.total.estimated_cost, (220 + 310) / 1e6);
    assert.deepEqual(first.total.tariff_versions, ["example-v1", "example-v2"]);
    assert.equal(first.total.cost_complete, true);
    assert.equal(first.missing_http, 0);
    assert.equal(first.dropped, null);
    const noPrice = await storyboardReport(c, {
      from,
      to,
      project,
      tariffs: [],
    });
    assert.equal(noPrice.total.estimated_cost, null);
    assert.equal(noPrice.total.cost_complete, false);
    await http(await seed({ ms: 90, error: "MODEL_REFUSAL" }), 300, 502);
    const truncated = await seed({
      ms: 110,
      error: "MODEL_OUTPUT_TRUNCATED",
      cache: null,
    });
    await http(truncated, 500, 502);
    await seed({ error: "RATE_LIMIT", model: null, usage: false });
    await seed({
      error: "OUTCOME_UNKNOWN",
      model: null,
      usage: false,
      ms: null,
    });
    const report = await run();
    const t = report.total;
    assert.equal(t.sdk_calls, 5);
    assert.equal(t.unknown_dispatch, 1);
    assert.equal(t.usage_coverage, 0.8);
    assert.equal(t.input_tokens, 400);
    assert.equal(t.output_tokens, 40);
    assert.equal(t.cached_tokens, 60);
    assert.equal(t.estimated_cost, (220 + 310 + 220 + 240) / 1e6);
    assert.equal(t.fully_priced, 3);
    assert.equal(t.cost_complete, false);
    assert.equal(t.reliability, 0.333333);
    for (const field of [
      "rate_limit",
      "incomplete",
      "refusal",
      "outcome_unknown",
    ])
      assert.equal(t[field], 1);
    assert.equal(report.groups.length, 2);
    assert.equal(report.groups[1].model, "unknown");
    assert.equal(report.missing_http, 2);
    const latency = (action: string, layer: string, result: string) =>
      report.latencies.find(
        (r: Record<string, unknown>) =>
          r.action === action && r.layer === layer && r.result === result,
      );
    assert.equal(latency("generate", "sdk", "success").p95_ms, 29);
    assert.equal(latency("generate", "sdk", "error").p50_ms, 100);
    assert.equal(latency("generate", "http", "success").samples, 2);
    assert.equal(latency("generate", "http", "success").p95_ms, 195);
    assert.equal(latency("generate", "http", "error").p50_ms, 400);
    assert.equal(latency("PUT", "http", "success").p50_ms, 33);
    assert.equal(latency("PUT", "http", "error").p50_ms, 77);
    // The 007 CHECK prevents anomalies. Shadow the table in this transaction to test imported bad data.
    await c.query(
      "CREATE TEMP TABLE storyboard_operation_metrics ON COMMIT DROP AS SELECT * FROM public.storyboard_operation_metrics WHERE operation_id=$1",
      [a.op],
    );
    await c.query(
      "UPDATE storyboard_operation_metrics SET cached_tokens=input_tokens+1",
    );
    const bad = await run();
    assert.equal(bad.total.cache_anomalies, 1);
    assert.equal(bad.total.estimated_cost, null);
  } finally {
    await c.query("ROLLBACK");
    c.release();
    await db.query('DELETE FROM "user" WHERE id=$1', [owner]);
    await db.end();
  }
});

test("G07 rejects local times, inverted intervals and overlapping rates", async () => {
  const db = new Pool();
  try {
    await assert.rejects(storyboardReport(db, { from: to, to: from, tariffs }));
    await assert.rejects(
      storyboardReport(db, { from: from.slice(0, -1), to, tariffs }),
    );
    await assert.rejects(
      storyboardReport(db, { from, to, tariffs: [...tariffs, tariffs[0]] }),
      { message: "INVALID_TARIFF_PERIOD" },
    );
    const empty = await storyboardReport(db, {
      from: "1999-01-01T00:00:00Z",
      to: "1999-01-02T00:00:00Z",
      tariffs,
      dropped: 4,
    });
    assert.equal(empty.dropped, 4);
    assert.equal(empty.total.reliability, "нет данных");
  } finally {
    await db.end();
  }
});
