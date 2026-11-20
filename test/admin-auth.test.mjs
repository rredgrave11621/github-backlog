import test from "node:test";
import assert from "node:assert/strict";
import { hashAdminPassword, validateAdminPassword, validateAdminUsername, verifyAdminPassword } from "../lib/admin-auth.mjs";

test("administrator credentials enforce useful boundaries", () => {
  assert.equal(validateAdminUsername("ops-admin"), "ops-admin");
  assert.throws(() => validateAdminUsername("x"), /3–64/);
  assert.equal(validateAdminPassword("correct-horse-42"), "correct-horse-42");
  assert.throws(() => validateAdminPassword("short1"), /12–128/);
  assert.throws(() => validateAdminPassword("letters-without-digits"), /letter and one number/);
});

test("administrator passwords use salted scrypt hashes", async () => {
  const first = await hashAdminPassword("correct-horse-42");
  const second = await hashAdminPassword("correct-horse-42");
  assert.notEqual(first, second);
  assert.match(first, /^scrypt\$/);
  assert.equal(await verifyAdminPassword("correct-horse-42", first), true);
  assert.equal(await verifyAdminPassword("wrong-password-42", first), false);
});
