import assert from "node:assert/strict";
import { test } from "node:test";
import {
  credentials,
  registration,
  password,
  currentPassword,
  minPasswordLength,
  maxPasswordLength,
  type Credentials,
  type Registration,
} from "../src/credentials.ts";

test("new passwords reject whitespace without trimming passphrases", () => {
  const email = "person@example.com";
  for (const value of [
    " ".repeat(minPasswordLength),
    "\t\u00a0".repeat(minPasswordLength),
    "a".repeat(minPasswordLength - 1),
  ]) {
    assert.equal(password.safeParse(value).success, false);
    assert.equal(
      registration.safeParse({ email, password: value }).success,
      false,
    );
  }
  const value = "  a b " + "x".repeat(minPasswordLength) + "  ";
  const parsed: Registration = registration.parse({ email, password: value });
  assert.equal(parsed.password, value);
  assert.equal(parsed.marketing, false);
  assert.equal(
    password.parse("x".repeat(minPasswordLength)).length,
    minPasswordLength,
  );
});
test("login and identity confirmation accept existing short passwords", () => {
  const fields: Credentials = { email: "person@example.com", password: "old" };
  assert.deepEqual(credentials.parse(fields), fields);
  assert.equal(currentPassword.parse(fields.password), fields.password);
  assert.equal(registration.safeParse(fields).success, false);
  for (const value of ["", "a".repeat(maxPasswordLength + 1)]) {
    assert.equal(
      credentials.safeParse({ ...fields, password: value }).success,
      false,
    );
    assert.equal(password.safeParse(value).success, false);
  }
});
