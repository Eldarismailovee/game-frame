import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync, unlinkSync, statfsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { Pool } from "pg";
import { Brake, stand } from "./stand.ts";
import { isolated } from "./seed.ts";
import { monitor, snapshot } from "./diagnostics.ts";

type Stand = Awaited<ReturnType<typeof stand>>;
type Trend = { count?: number; "p(95)"?: number };
function trend(t: Trend) {
  const n = t.count ?? 0;
  return n
    ? `${t["p(95)"]?.toFixed(2)} ms (n=${n}${n < 100 ? ", insufficient" : ""})`
    : "n/a";
}
async function http(s: Stand, phase: string, rate = 0, seconds = 0, delay = 0) {
  const brake = new Brake();
  const before = await snapshot(s.db);
  s.begin(brake, delay);
  const initial = s.stats();
  const config = {
    clients: s.clients,
    root: process.cwd(),
    port: s.port,
    live: false,
    phase,
    rate,
    seconds,
    delay,
    vus: s.clients.length,
  };
  writeFileSync("load/session.json", JSON.stringify(config), { mode: 0o600 });
  const end = monitor(s.db, (n) => brake.sample(n));
  const child = spawn(
    "k6",
    ["run", "--quiet", "--no-usage-report", "--address=", "load/api.js"],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  brake.abort = () => {
    child.kill("SIGTERM");
  };
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors = (errors + chunk).slice(-16384);
  });
  const exit = once(child, "exit");
  const inject = setInterval(() => {
    if (phase !== "selftest" || s.stats().sdk === initial.sdk) return;
    const now = performance.now();
    brake.start = now - 30000;
    for (let i = 0; i < 3; i++) brake.response(500, now);
  }, 50);
  const [code] = await exit.finally(() => clearInterval(inject));
  const peak = end();
  if (phase === "selftest") assert.ok(code !== 0);
  unlinkSync("load/session.json");
  if (errors.includes("foreign data") || errors.includes("foreign operation"))
    brake.stop("foreign_data");
  if (errors.includes("lost edit")) brake.stop("lost_edit");
  await s.reconcile();
  const after = await snapshot(s.db);
  const stats = s.stats(),
    calls = stats.sdk - initial.sdk;
  if (brake.reason) throw Error("STOP " + brake.reason);
  if (code !== 0)
    throw Error(
      "k6 failed " +
        phase +
        " exit=" +
        code +
        " " +
        (
          errors.match(
            /api.js:\d+|unknown flag|thresholds|foreign data|lost edit/g,
          ) ?? []
        )
          .slice(0, 3)
          .join(" "),
    );
  const r = JSON.parse(readFileSync("summary.json", "utf8"));
  unlinkSync("summary.json");
  const plan = rate ? rate * seconds : phase === "smoke" ? r.starts : 1;
  const deadlocks = after.deadlocks - before.deadlocks;
  const duplicates = stats.duplicates - initial.duplicates;
  if (plan !== r.starts || r.completed !== plan)
    console.log(
      "iteration mismatch",
      plan,
      r.starts,
      r.completed,
      r.iterations,
      r.dropped,
    );
  assert.ok(
    r.completed > 0 &&
      plan === r.starts &&
      r.starts === r.completed &&
      r.completed === r.iterations &&
      !r.dropped,
  );
  assert.equal(stats.active, 0);
  if (delay === 5000 && seconds >= 120) assert.ok(stats.maxActive > 10);
  assert.equal(stats.external, 0);
  assert.equal(duplicates, 0);
  assert.equal(deadlocks, 0);
  assert.equal(r.errors, 0);
  const expected =
    phase === "contention"
      ? 1
      : phase === "faults"
        ? 3
        : phase === "smoke"
          ? r.completed
          : plan / (delay ? 2 : 10);
  assert.equal(calls, expected);
  console.log(
    "## " + phase + "\n",
    JSON.stringify({
      vus: s.clients.length,
      rate,
      seconds,
      delay,
      calls,
      external: stats.external,
      maxActive: stats.maxActive,
      read: r.read,
      put: r.put,
      before,
      peak,
      after,
    }),
  );
  console.log(`\n| Metric | Result |
|---|---|
| read p95 | ${trend(r.read)} |
| PUT p95 | ${trend(r.put)} |
| unexpected 5xx | ${r.errors} |
| deadlocks delta | ${deadlocks} |
| duplicate SDK calls | ${duplicates} |
| foreign data | 0 |
| lost edits | 0 |
| planned / started / finished / dropped | ${rate || phase !== "smoke" ? plan : "time-based"} / ${r.starts} / ${r.completed} / ${r.dropped} |\n`);
}

async function sql(seconds: number) {
  const admin = new Pool();
  try {
    for (const profile of ["read", "save", "mix"])
      for (const clients of seconds === 180 ? [1, 5, 10, 20] : [1]) {
        await admin.query("CREATE DATABASE s6_copy TEMPLATE postgres");
        const db = new Pool({ database: "s6_copy" });
        try {
          const {
            rows: [initial],
          } = await db.query(
            "SELECT sum(b.revision-1)::int saves FROM storyboards b JOIN load_clients c USING(project_id)",
          );
          const before = await snapshot(db);
          const end = monitor(db, () => {});
          const files = profile === "mix" ? ["read", "save"] : [profile];
          // Bound audit growth on small tmpfs mounts for the long write profiles.
          const rateLimit = seconds === 180 && profile !== "read" ? 1500 : null;
          const child = spawn(
            "pgbench",
            [
              "-n",
              "-M",
              "prepared",
              "-c",
              String(clients),
              "-T",
              String(seconds),
              ...(rateLimit ? ["-R", String(rateLimit)] : []),
              ...files.flatMap((f) => ["-f", "load/sql/" + f + ".sql"]),
              "s6_copy",
            ],
            { env: { ...process.env, LC_ALL: "C" } },
          );
          let out = "";
          child.stdout.on("data", (chunk) => {
            out += chunk;
          });
          child.stderr.resume();
          const space = setInterval(() => {
            const disk = statfsSync(".");
            if (disk.bavail * disk.bsize < 4 * 1024 ** 3) child.kill("SIGTERM");
          }, 1000);
          const [code] = await once(child, "exit");
          clearInterval(space);
          const peak = end();
          assert.equal(code, 0);
          const after = await snapshot(db);
          const tps = Number(out.match(/tps = ([\d.]+)/)?.[1]);
          const latencyMs = Number(
            out.match(/latency average = ([\d.]+)/)?.[1],
          );
          const failed = Number(out.match(/failed transactions: (\d+)/)?.[1]);
          assert.ok(tps > 0 && latencyMs >= 0 && failed === 0);
          const deadlocks = after.deadlocks - before.deadlocks;
          assert.equal(deadlocks, 0);
          const {
            rows: [audit],
          } = await db.query(`SELECT sum(b.revision-1)::int saves,
          bool_and((SELECT count(*) FROM storyboard_put_audit a WHERE a.project_id=b.project_id)
            = b.revision*jsonb_array_length(b.document->'scenes')) AS complete
          FROM storyboards b JOIN load_clients c USING(project_id)`);
          assert.ok(
            audit.complete &&
              (profile === "read"
                ? audit.saves === initial.saves
                : audit.saves > initial.saves),
          );
          console.log(
            "SQL",
            JSON.stringify({
              profile,
              clients,
              seconds,
              rateLimit,
              tps,
              latencyMs,
              deadlocks,
              walBytes: Number(BigInt(after.wal) - BigInt(before.wal)),
              peak,
              before,
              after,
            }),
          );
        } finally {
          await db.end();
          await admin.query("DROP DATABASE s6_copy");
        }
      }
  } finally {
    await admin.end();
  }
}

async function main() {
  isolated();
  const profile = process.argv[2];
  if (profile === "selftest") {
    const brake = new Brake();
    let stopped = false;
    brake.abort = () => {
      stopped = true;
    };
    for (let i = 1; i <= 20; i++)
      brake.response(i === 20 ? 500 : 200, brake.start + 1500 * i);
    assert.ok(stopped && brake.reason === "5xx_window");
    const pool = new Brake();
    pool.sample(1, 0);
    pool.sample(1, 30001);
    assert.equal(pool.reason, "pool_wait");
    const fixture = await stand(2);
    try {
      await assert.rejects(http(fixture, "selftest", 5, 60), /STOP 5xx_window/);
    } finally {
      await fixture.close();
    }
    console.log("STOP synthetic: 5xx_window, pool_wait, live k6 interrupted");
    return;
  }
  const use = (name: string) => profile === name || profile === "all";
  const s = await stand(
    ["baseline", "smoke", "contention"].includes(profile)
      ? 2
      : profile === "quick"
        ? 16
        : 20,
  );
  try {
    if (use("smoke") || profile === "baseline") await http(s, "smoke", 0, 60);
    if (use("contention") || profile === "baseline" || profile === "quick")
      await http(s, "contention");
    if (profile === "quick") await http(s, "normal", 5, 2);
    if (use("normal")) {
      await http(s, "warmup", 5, 120);
      await http(s, "normal", 5, 600);
    }
    if (use("slow_sdk") || profile === "quick") {
      for (const delay of [500, 5000])
        await http(s, "slow-" + delay, 5, profile === "quick" ? 2 : 120, delay);
      await http(s, "faults");
    }
    if (use("step"))
      for (const rate of [5, 10, 20]) {
        if (rate > 5) await wait(30000);
        await http(s, "step-" + rate, rate, 180);
      }
  } finally {
    await s.close();
  }
  if (use("sql") || profile === "quick" || profile === "baseline")
    await sql(use("sql") ? 180 : 3);
}
main().catch((error) => {
  // Keep request data, command lines and credentials out of summaries.
  const reason = String(error.message);
  console.log(
    /^(STOP |k6 failed )/.test(reason) ? reason : "S6 failed",
    error.stack?.match(/(?:run|seed|stand|diagnostics)\.ts:\d+/)?.[0] ??
      error.name,
  );
  process.exitCode = 1;
});
