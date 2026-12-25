import { execFileSync } from "node:child_process";
import { isDeepStrictEqual as equal } from "node:util";

const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
const fail = (message) => {
  console.error("Blocked:", message);
  process.exitCode = 1;
};
const safe = (text) =>
  String(text)
    .replace(
      /[^a-zA-Z0-9./@_-]/gu,
      (c) => "\\u" + c.codePointAt(0).toString(16).padStart(4, "0"),
    )
    .slice(0, 180);
const sections = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

function read(rev) {
  const names = git("ls-tree", "-rz", "--name-only", rev).split("\0");
  for (const path of names) {
    if (
      /(^|\/)(yarn\.lock|pnpm-lock\.ya?ml|bun\.lockb?|npm-shrinkwrap\.json|deno\.lock)$|\/(package-lock\.json|\.npmrc)$/i.test(
        path,
      )
    )
      fail("foreign lock or npm configuration");
  }
  const content = (name) => git("cat-file", "blob", rev + ":" + name);
  const manifest = JSON.parse(content("package.json"));
  const raw = content("package-lock.json");
  const lock = JSON.parse(raw);
  if (lock.lockfileVersion !== 3 || !lock.packages?.[""]) throw Error();
  return { manifest, raw, packages: lock.packages, rc: content(".npmrc") };
}

function source(value) {
  if (!value) return "missing";
  if (/^(git[+:]|github:|gitlab:|bitbucket:)/i.test(value)) return "git";
  if (/^(file:|link:|[./])/i.test(value)) return "file";
  try {
    const u = new URL(value);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.port
    )
      return "non-registry";
    return u.hostname;
  } catch {
    return "unknown";
  }
}
function summarize(before, after) {
  let added = 0,
    removed = 0,
    updated = 0;
  const changes = [],
    critical = [];
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!path) continue;
    const a = before[path],
      b = after[path];
    if (equal(a, b)) continue;
    if (!a) added++;
    else if (!b) removed++;
    else updated++;
    const key = safe(path);
    changes.push(
      key + " " + safe(a?.version ?? "-") + " -> " + safe(b?.version ?? "-"),
    );
    if (a && b && a.version === b.version && a.integrity !== b.integrity)
      critical.push(key + " integrity changed");
    if (b?.hasInstallScript === true && !a?.hasInstallScript)
      critical.push(key + " hasInstallScript=true");
    const from = source(a?.resolved),
      to = source(b?.resolved);
    if (b && (to !== "registry.npmjs.org" || (a && from !== to))) {
      critical.push(key + " source " + safe(from) + " -> " + safe(to));
      fail("registry or package source changed");
    }
    if (b && (!b.integrity || b.link)) fail("missing integrity or link");
  }
  console.log("added=" + added, "removed=" + removed, "updated=" + updated);
  for (const line of changes.slice(0, 20)) console.log("package", line);
  if (changes.length > 20) console.log("omitted", changes.length - 20);
  console.log("critical", critical.length);
  for (const line of critical) console.log("review", line);
}

try {
  const [
    baseRef = process.env.BASE_SHA,
    headRef = process.env.HEAD_SHA ?? "HEAD",
  ] = process.argv.slice(2);
  const commit = (ref) =>
    git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
  const head = commit(headRef);
  const base = git("merge-base", commit(baseRef), head).trim();
  const before = read(base),
    after = read(head);
  summarize(before.packages, after.packages);
  if (before.rc !== after.rc) fail(".npmrc changed");
  const root = after.packages[""];
  const manifest = after.manifest;
  for (const key of [...sections, "name", "version", "workspaces"]) {
    if (!equal(root[key], manifest[key]))
      fail("manifest/lock mismatch: " + key);
  }
  const dependencyChange = [...sections, "overrides", "workspaces"].some(
    (key) => !equal(before.manifest[key], manifest[key]),
  );
  const lockChange = after.raw !== before.raw;
  if (!dependencyChange && !equal(before.manifest, manifest))
    fail("manifest changes outside dependency sections require trusted review");
  if (lockChange && !dependencyChange)
    fail("lock-only requires trusted review");
  if (dependencyChange && !lockChange)
    fail("dependency change without lock update");
  if (
    !equal(
      before.manifest.publishConfig?.registry,
      manifest.publishConfig?.registry,
    )
  )
    fail("registry changed");
  for (const name of Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
  })) {
    const installed = after.packages["node_modules/" + name];
    if (!installed) fail("missing direct dependency");
    const spec =
      manifest.dependencies?.[name] ?? manifest.devDependencies[name];
    if (/^\d+\.\d+\.\d+$/.test(spec) && installed?.version !== spec)
      fail("direct version mismatch");
  }
} catch {
  fail("invalid revision, missing required file or invalid manifest/lock");
}
