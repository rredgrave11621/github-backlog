import test from "node:test";
import assert from "node:assert/strict";
import { mergeOrganizations, normalizeOrganization } from "../lib/organization-registry.mjs";

test("normalizes GitHub organization logins", () => {
  assert.equal(normalizeOrganization(" SvTechNMAA "), "svtechnmaa");
  assert.deepEqual(mergeOrganizations(["Team-B", "team-b", "team-a"]), ["team-a", "team-b"]);
});

test("rejects invalid organization logins", () => {
  for (const value of ["", "-team", "team-", "team/name", "team name", "a".repeat(40)]) {
    assert.throws(() => normalizeOrganization(value), /valid GitHub login/);
  }
});
