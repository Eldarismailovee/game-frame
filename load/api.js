import http from "k6/http";
import exec from "k6/execution";
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

// Only the orchestrator writes this private file, alongside the disposable script.
const cfg = JSON.parse(open("./session.json"));
if (
  !/^\/tmp\/storyboard-load\.[A-Za-z0-9]{8}$/.test(cfg.root) ||
  !Number.isInteger(cfg.port) ||
  cfg.port === 4173 ||
  cfg.port < 1024 ||
  cfg.port > 65535 ||
  cfg.live !== false ||
  cfg.clients.length < cfg.vus
)
  throw Error("unsafe fixture");
const origin = "https://127.0.0.1:" + cfg.port;
const unexpected = new Counter("unexpected_5xx");
const started = new Counter("planned_starts");
const finished = new Counter("completed_actions");
const reads = new Trend("read_ms", true),
  writes = new Trend("put_ms", true);
const thresholds = {
  checks: ["rate==1"],
  unexpected_5xx: ["count==0"],
  completed_actions: ["count>0"],
};
if (cfg.rate) thresholds.dropped_iterations = ["count==0"];
if (cfg.phase === "normal" && __ENV.S6_STAND === "dedicated") {
  thresholds["http_req_duration{route:read}"] = ["p(95)<=300"];
  thresholds["http_req_duration{route:put}"] = ["p(95)<=500"];
}
// Half-open time window. k6 can otherwise schedule one extra iteration at the endpoint.
const scenario = cfg.rate
  ? {
      executor: "constant-arrival-rate",
      rate: cfg.rate,
      timeUnit: "1s",
      duration: cfg.seconds * 1000 - Math.floor(500 / cfg.rate) + "ms",
      preAllocatedVUs: cfg.vus,
      maxVUs: cfg.vus,
    }
  : cfg.phase === "smoke"
    ? { executor: "constant-vus", vus: 2, duration: cfg.seconds + "s" }
    : { executor: "shared-iterations", vus: 1, iterations: 1 };
export const options = {
  scenarios: { measure: { ...scenario, gracefulStop: "15s" } },
  thresholds,
  systemTags: ["method", "status", "name", "scenario"],
  batch: 10,
  batchPerHost: 10,
  maxRedirects: 0,
  summaryTrendStats: ["count", "avg", "p(50)", "p(95)", "p(99)"],
};

function prepare(p, route, key, fault) {
  const headers = { Origin: origin, Cookie: cfg.clients[__VU - 1].cookie };
  let method = "GET",
    path = "",
    body = null;
  if (route === "put") {
    method = "PUT";
    body = JSON.stringify(p.board);
  }
  if (route === "replace") {
    method = "POST";
    path = "/scenes/" + p.board.scenes[0].id + "/regenerate";
    body = JSON.stringify(p.board);
  }
  if (route === "operations") path = "/operations";
  if (key) headers["Idempotency-Key"] = key;
  if (body) headers["Content-Type"] = "application/json";
  if (fault) headers["X-Fixture"] = fault;
  return {
    method,
    url: origin + "/projects/" + p.id + "/storyboard" + path,
    body,
    params: {
      headers,
      timeout: "12s",
      redirects: 0,
      tags: { name: route, route },
    },
  };
}
function requireCheck(pass) {
  if (!check(pass, { expected: (v) => v === true }))
    exec.test.abort("response contract failed");
}
function record(res, route, expected) {
  unexpected.add(res.status >= 500 && !expected ? 1 : 0);
  if (route === "read") reads.add(res.timings.duration);
  if (route === "put") writes.add(res.timings.duration);
  requireCheck(expected);
}
function inspect(res, p, route) {
  const data = res.json();
  if (route === "read" || route === "put") {
    if (
      data.script !== p.board.script ||
      data.scenes.some(
        (s, i) =>
          s.id !== p.board.scenes[i]?.id || s.imagePrompt !== p.board.script,
      )
    )
      exec.test.abort("foreign data");
    if (
      data.revision !== p.board.revision + (route === "put" ? 1 : 0) ||
      data.scenes.length !== p.board.scenes.length ||
      data.scenes.some(
        (s, i) =>
          s.description !== p.board.scenes[i].description ||
          s.durationSec !== p.board.scenes[i].durationSec,
      )
    )
      exec.test.abort("lost edit");
    p.board.revision = data.revision;
  } else {
    const scene = route === "operations" ? data.result : data;
    if (route === "operations") requireCheck(data.status === "SUCCEEDED");
    if (
      scene?.id !== p.board.scenes[0].id ||
      scene.imagePrompt !== p.board.script
    )
      exec.test.abort("foreign operation");
  }
}
function one(p, route, key, fault) {
  if (route === "put")
    p.board.scenes[0].description = "edit-" + crypto.randomUUID();
  const req = prepare(p, route, key, fault);
  const res = http.request(req.method, req.url, req.body, req.params);
  const expected = { rate: 429, timeout: 504, lost: 0 }[fault] ?? 200;
  record(res, route, res.status === expected);
  if (!fault) inspect(res, p, route);
  if (fault === "rate")
    requireCheck(
      res.json().error === "RATE_LIMIT" && res.headers["Retry-After"] === "1",
    );
  if (fault === "timeout") requireCheck(res.json().error === "OUTCOME_UNKNOWN");
}
function contention(p) {
  for (const route of ["put", "replace"]) {
    const key = route === "replace" ? crypto.randomUUID() : undefined;
    if (route === "put") p.board.scenes[0].description = "winner";
    const responses = http.batch(
      Array.from({ length: 10 }, () => prepare(p, route, key)),
    );
    let wins = 0;
    for (const res of responses) {
      const conflict = route === "put" ? "CONFLICT" : "IN_PROGRESS";
      record(
        res,
        route,
        res.status === 200 ||
          (res.status === 409 && res.json().error === conflict),
      );
      if (res.status === 200) {
        wins++;
        inspect(res, p, route);
      }
    }
    requireCheck(route === "put" ? wins === 1 : wins >= 1);
    if (key) one(p, "operations", key);
  }
  one(p, "read");
}
export default function () {
  started.add(1);
  const i = exec.scenario.iterationInTest;
  const p = cfg.clients[__VU - 1].projects[Math.floor(i / 10) % 2];
  if (cfg.phase === "contention") contention(p);
  else if (cfg.phase === "faults") {
    for (const fault of ["rate", "timeout", "lost"]) {
      const key = crypto.randomUUID();
      one(p, "replace", key, fault);
      if (fault === "lost") one(p, "operations", key);
      else {
        const req = prepare(p, "operations", key);
        const res = http.get(req.url, req.params);
        record(res, "operations", res.status === 200);
        requireCheck(
          res.json().status ===
            (fault === "rate" ? "FAILED" : "UNKNOWN_EXPIRED"),
        );
      }
    }
  } else if (cfg.phase === "smoke") {
    const key = crypto.randomUUID();
    one(p, "read");
    one(p, "put");
    one(p, "replace", key);
    one(p, "operations", key);
    sleep(0.5);
  } else {
    const route = cfg.delay
      ? i % 2
        ? "read"
        : "replace"
      : [
          "read",
          "read",
          "put",
          "read",
          "replace",
          "read",
          "read",
          "put",
          "read",
          "operations",
        ][i % 10];
    one(
      p,
      route,
      route === "replace"
        ? crypto.randomUUID()
        : route === "operations"
          ? p.key
          : undefined,
    );
  }
  finished.add(1);
}
export function handleSummary(data) {
  const values = (name) => data.metrics[name]?.values ?? {};
  const summary = {
    starts: values("planned_starts").count,
    completed: values("completed_actions").count,
    iterations: values("iterations").count,
    dropped: values("dropped_iterations").count ?? 0,
    errors: values("unexpected_5xx").count,
    read: values("read_ms"),
    put: values("put_ms"),
  };
  return { [cfg.root + "/summary.json"]: JSON.stringify(summary) };
}
