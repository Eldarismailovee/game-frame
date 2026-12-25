import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "lock-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  const write = (name, value) =>
    writeFileSync(
      join(cwd, name),
      typeof value === "string" ? value : JSON.stringify(value, null, 2),
    );
  const manifest = { dependencies: { app: "1.0.0" } };
  const pkg = {
    version: "1.0.0",
    integrity: "sha512-example",
    resolved: "https://registry.npmjs.org/app",
  };
  const packages = { "": structuredClone(manifest), "node_modules/app": pkg };
  function save() {
    write("package.json", manifest);
    write("package-lock.json", { lockfileVersion: 3, packages });
  }
  function commit() {
    git("add", "-A");
    git("commit", "--allow-empty", "-qm", "fixture");
  }
  write(".npmrc", "legacy-peer-deps=true");
  save();
  commit();
  git("switch", "-qc", "candidate");
  function check(expected) {
    commit();
    const res = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./check-lock.mjs", import.meta.url)),
        "main",
        "HEAD",
      ],
      { cwd, encoding: "utf8" },
    );
    assert.equal(res.status, expected);
    return res.stdout;
  }
  return { write, save, check, manifest, packages, pkg, cwd };
}

test("clean and matching manifest plus lock", (t) => {
  const f = fixture(t);
  f.check(0);
  f.manifest.dependencies.app = "2.0.0";
  f.packages[""] = f.manifest;
  f.pkg.version = "2.0.0";
  f.save();
  f.check(0);
});
for (const name of ["pnpm-lock.yaml", "yarn.lock", ".npmrc"]) {
  test("reject " + name, (t) => {
    const f = fixture(t);
    f.write(name, "changed");
    f.check(1);
  });
}
test("renamed lock", (t) => {
  const f = fixture(t);
  renameSync(join(f.cwd, "package-lock.json"), join(f.cwd, "old"));
  f.check(1);
});
test("manifest drift", (t) => {
  const f = fixture(t);
  f.manifest.dependencies.app = "2";
  f.save();
  f.check(1);
});
test("lock-only including unrelated script edit", (t) => {
  const f = fixture(t);
  f.pkg.integrity = "changed";
  f.save();
  assert.match(f.check(1), /integrity changed/);
  f.manifest.scripts = { test: "example" };
  f.save();
  f.check(1);
});
test("large lock diff has bounded ordinary output and separate critical details", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 1200; i++)
    f.packages["node_modules/library" + i] = { ...f.pkg };
  f.pkg.version = "2.0.0";
  f.pkg.resolved = "https://other.invalid/path-secret";
  f.pkg.hasInstallScript = true;
  f.packages["node_modules/<tag>"] = {
    ...f.pkg,
    resolved: "git+ssh://host.invalid/private",
  };
  f.packages["node_modules/local"] = { ...f.pkg, resolved: "file:private" };
  f.save();
  const out = f.check(1);
  assert.equal(
    out.split("\n").filter((s) => s.startsWith("package ")).length,
    20,
  );
  for (const value of [
    "1.0.0 -> 2.0.0",
    "registry.npmjs.org -> other.invalid",
    "hasInstallScript=true",
    " -> git",
    " -> file",
    "omitted",
  ])
    assert.ok(out.includes(value));
  assert.doesNotMatch(out, /path-secret|private|<tag>/);
});
test("manifest-only script edit needs approval", (t) => {
  const f = fixture(t);
  f.manifest.scripts = { postinstall: "example" };
  f.save();
  f.check(1);
});
test("registry change is blocked even with matching direct versions", (t) => {
  const f = fixture(t);
  f.manifest.dependencies.app = "2.0.0";
  f.packages[""] = f.manifest;
  f.pkg.version = "2.0.0";
  f.pkg.resolved = "https://registry.example.invalid/app";
  f.save();
  f.check(1);
});
