import test from "node:test";
import assert from "node:assert/strict";
import { normalizeMemberRole, normalizeWorkEmail } from "../lib/google-chat-delivery-store.mjs";
import { normalizeTeamSlug } from "../lib/member-teams.mjs";

test("normalizes optional work-email identity mappings", () => {
  assert.equal(normalizeWorkEmail("  Alice.Ops@Company.COM "), "alice.ops@company.com");
  assert.equal(normalizeWorkEmail(""), null);
  assert.throws(() => normalizeWorkEmail("alice@localhost"), /valid work email/);
  assert.throws(() => normalizeWorkEmail("alice company.com"), /valid work email/);
});

test("normalizes the two explicit member roles and defaults legacy mappings to developer", () => {
  assert.equal(normalizeMemberRole(" Manager "), "manager");
  assert.equal(normalizeMemberRole("developer"), "developer");
  assert.equal(normalizeMemberRole(""), "developer");
  assert.throws(() => normalizeMemberRole("tech-lead"), /Developer or Manager/);
});

test("normalizes optional primary-team overrides as GitHub team slugs", () => {
  assert.equal(normalizeTeamSlug(" Platform-SRE "), "platform-sre");
  assert.equal(normalizeTeamSlug(" CI "), "sre");
  assert.equal(normalizeTeamSlug(""), null);
  assert.throws(() => normalizeTeamSlug("Platform SRE"), /valid GitHub team slug/);
});
