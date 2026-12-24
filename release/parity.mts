import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { storyboard } from "./storyboard.mts";

const data = readFileSync(0, "utf8");
const cases: [unknown, boolean][] = JSON.parse(data);
for (const [i, [doc, expected]] of cases.entries()) {
  assert.equal(storyboard.safeParse(doc).success, expected, `case ${i + 1}`);
}
console.log(`OK Zod: ${cases.length} cases`);
