import assert from "node:assert/strict";
import { test } from "node:test";
import { Brake } from "./stand.ts";
import { isolated } from "./seed.ts";

test("refuse the working checkout before opening a database", () => {
  assert.throws(isolated);
});

test("pool wait must be continuous and longer than thirty seconds", () => {
  const b = new Brake();
  b.sample(1, 0);
  b.sample(3, 30000);
  b.sample(0, 30001);
  b.sample(1, 60000);
  assert.equal(b.reason, "");
  b.sample(1, 90001);
  assert.equal(b.reason, "pool_wait");
});

test("discard stale errors and trip exactly once at five percent", () => {
  const b = new Brake();
  let stops = 0;
  b.abort = () => stops++;
  b.response(500, b.start);
  for (let i = 0; i < 19; i++) b.response(200, b.start + 100 + i);
  b.response(500, b.start + 30001);
  assert.equal(b.reason, "5xx_window");
  b.stop("duplicate_sdk");
  assert.equal(stops, 1);
  const below = new Brake();
  for (let i = 0; i < 20; i++) below.response(200, below.start + 100 + i);
  below.response(500, below.start + 30000);
  assert.equal(below.reason, "");
});
