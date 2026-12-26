import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { databaseConfig, serverConfig, serverSchema } from "../src/config.ts";
import { allowedOrigin, ready, requestPeer } from "../src/http-policy.ts";

const production = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://editor@db.example.invalid/storyboard",
  SESSION_SECRET: randomBytes(48).toString("hex"),
  OPENAI_API_KEY: "synthetic",
  APP_ORIGIN: "https://editor.example.invalid",
};
const auditPair = {
  STORYBOARD_AUDIT_KEY: randomBytes(48).toString("hex"),
  STORYBOARD_AUDIT_KEY_VERSION: "v1",
};
test("production derives the existing audit key when the pair is omitted", () => {
  const { audit } = serverConfig(production);
  const key = createHmac("sha256", production.SESSION_SECRET)
    .update("storyboard/audit/local-v1")
    .digest("hex");
  assert.equal(audit.version, "local-v1");
  assert.equal(
    audit.sign("script", "fixture"),
    createHmac("sha256", key)
      .update("storyboard:script\0fixture")
      .digest("hex"),
  );
});
test("production accepts an independent versioned audit key", () => {
  const { audit } = serverConfig({ ...production, ...auditPair });
  assert.equal(audit.version, "v1");
  assert.equal(
    audit.sign("script", "fixture"),
    createHmac("sha256", auditPair.STORYBOARD_AUDIT_KEY)
      .update("storyboard:script\0fixture")
      .digest("hex"),
  );
});
for (const [label, patch] of [
  ["missing version", { STORYBOARD_AUDIT_KEY: auditPair.STORYBOARD_AUDIT_KEY }],
  ["missing key", { STORYBOARD_AUDIT_KEY_VERSION: "v1" }],
  ["short key", { ...auditPair, STORYBOARD_AUDIT_KEY: "short" }],
  [
    "reused session secret",
    { ...auditPair, STORYBOARD_AUDIT_KEY: production.SESSION_SECRET },
  ],
] as const)
  test("rejects audit configuration with " + label, () => {
    assert.throws(
      () => serverConfig({ ...production, ...patch }),
      /INVALID_AUDIT_CONFIG/,
    );
  });

test("production port and database pool defaults", () => {
  const config = serverConfig({ ...production, ...auditPair });
  assert.equal(config.port, 3000);
  assert.equal(config.database.max, 15);
  assert.equal(config.database.idleTimeoutMillis, 30000);
  assert.equal(config.database.connectionTimeoutMillis, 3000);
  assert.deepEqual(config.database.ssl, { rejectUnauthorized: true });
  assert.equal(databaseConfig({ ...production, DB_POOL_MAX: "1" }).max, 1);
});
function invalidField(field: string, value: string | undefined) {
  const parsed = serverSchema.safeParse({ ...production, [field]: value });
  assert.ok(!parsed.success);
  assert.ok(parsed.error.issues.some((issue) => issue.path[0] === field));
}
for (const field of Object.keys(production))
  test("production requires " + field, () => invalidField(field, undefined));
for (const origin of [
  "http://editor.example.invalid",
  "https://localhost",
  "https://127.0.0.1:8080",
  "https://[::1]",
  "https://0.0.0.0",
  "https://[::]",
  "https://[::ffff:0:0]",
  "https://a.invalid/",
  "https://a.invalid/path",
  "https://a.invalid?q=1",
  "https://a.invalid#fragment",
  "https://user@a.invalid",
  "invalid",
])
  test("production rejects origin " + origin, () =>
    invalidField("APP_ORIGIN", origin),
  );

for (const [field, value] of [
  ["DB_POOL_MAX", "0"],
  ["PORT", "3.2"],
  ["PORT", "65536"],
  ["SESSION_SECRET", " ".repeat(32)],
  ["OPENAI_API_KEY", " "],
  ["NODE_ENV", "prod"],
  ["DATABASE_URL", "https://bad.invalid"],
  ["DATABASE_URL", production.DATABASE_URL + "?sslmode=disable"],
])
  test("rejects " + field + " = " + value, () => invalidField(field, value));

for (const NODE_ENV of ["preview", "development"])
  test(NODE_ENV + " allows local HTTP", () => {
    assert.equal(
      serverConfig({
        ...production,
        NODE_ENV,
        APP_ORIGIN: "http://localhost:3000",
      }).tls,
      undefined,
    );
  });

test("production cannot follow preview links", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".preview"));
  writeFileSync(join(dir, ".preview", "key"), "fixture");
  symlinkSync(join(dir, ".preview"), join(dir, "alias"));
  const path = join(dir, "alias", "key");
  assert.throws(
    () =>
      serverConfig({
        ...production,
        ...auditPair,
        TLS_KEY_PATH: path,
        TLS_CERT_PATH: path,
      }),
    /TLS_KEY_PATH/,
  );
});
test("production launchers reject preview initialization", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "cfg-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    ...production,
    PATH: process.env.PATH,
    APP_ORIGIN: "http://localhost",
  };
  for (const script of ["start.sh", "preview.sh"]) {
    const child = spawnSync("sh", [resolve(script)], { cwd, env });
    assert.equal(child.status, 2);
    assert.equal(existsSync(join(cwd, ".preview")), false);
  }
});
const smtpMarker = randomBytes(16).toString("hex");
for (const [label, field, patch] of [
  ["invalid origin", "APP_ORIGIN", { APP_ORIGIN: "http://localhost" }],
  ["missing secret", "SESSION_SECRET", { SESSION_SECRET: undefined }],
  ["empty secret", "SESSION_SECRET", { SESSION_SECRET: "" }],
  ["whitespace secret", "SESSION_SECRET", { SESSION_SECRET: " ".repeat(32) }],
  [
    "malformed SMTP URL",
    "SMTP_URL",
    {
      SMTP_URL: "smtp://user:" + smtpMarker + "@%bad",
      MAIL_FROM: "test@example.invalid",
    },
  ],
] as const)
  test("startup rejects " + label + " without exposing credentials", (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "cfg-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const child = spawnSync(process.execPath, [resolve("src/server.ts")], {
      cwd,
      env: { ...production, ...auditPair, ...patch },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(child.status, 1);
    const output = child.stdout + child.stderr;
    for (const marker of [
      production.SESSION_SECRET,
      production.OPENAI_API_KEY,
      auditPair.STORYBOARD_AUDIT_KEY,
      smtpMarker,
    ])
      assert.ok(!output.includes(marker), "startup leaked credentials");
    assert.match(child.stderr, new RegExp(field));
    if (field === "SMTP_URL")
      assert.equal(
        child.stderr.trim(),
        "Invalid environment:\nINVALID_CONFIG: SMTP_URL",
      );
  });
test("proxy headers only from trusted peers, Origin precedes Referer", () => {
  const origin = production.APP_ORIGIN;
  const headers = {
    "cf-connecting-ip": "192.0.2.1",
    "x-forwarded-proto": "https",
  };
  const remote = "127.0.0.1";
  assert.deepEqual(requestPeer(remote, false, headers, []), {
    ip: remote,
    protocol: "http:",
  });
  assert.deepEqual(requestPeer(remote, false, headers, [remote]), {
    ip: "192.0.2.1",
    protocol: "https:",
  });
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.ok(allowedOrigin(method, { origin }, origin));
    assert.ok(allowedOrigin(method, { referer: origin + "/form" }, origin));
    for (const input of [
      {},
      { referer: "invalid" },
      { origin: "null", referer: origin },
      { origin: "", referer: origin },
      { origin: "https://other.invalid", referer: origin },
      { referer: origin + ".invalid" },
      { origin: "https://appleid.apple.com" },
    ])
      assert.equal(allowedOrigin(method, input, origin), false);
  }
});
test("readiness probes PostgreSQL and checks shutdown before and after the query", async () => {
  const db = new Pool({ max: 1 });
  try {
    assert.ok(await ready(db, () => false));
    let n = 0;
    assert.equal(await ready(db, () => ++n > 1), false);
    assert.equal(await ready(db, () => true), false);
  } finally {
    await db.end();
  }
  assert.equal(await ready(db, () => false), false);
});
