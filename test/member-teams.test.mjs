import test from "node:test";
import assert from "node:assert/strict";
import { applyMemberTeamPreferences, normalizeTeamSlug } from "../lib/member-teams.mjs";

const snapshot = {
  org: "example",
  generatedAt: "2026-11-27T01:00:00.000Z",
  membership: {
    teams: {
      available: true,
      evidenceComplete: true,
      catalog: [
        { slug: "sre", name: "SRE" },
        { slug: "devops", name: "DevOps" }
      ]
    }
  },
  members: [
    { login: "alice", teams: [{ slug: "sre", name: "SRE" }, { slug: "devops", name: "DevOps" }] },
    { login: "bob", teams: [] }
  ]
};

test("normalizes optional GitHub team slugs without accepting arbitrary labels", () => {
  assert.equal(normalizeTeamSlug(" SRE-Core "), "sre-core");
  assert.equal(normalizeTeamSlug(" CI "), "sre");
  assert.equal(normalizeTeamSlug(""), null);
  assert.throws(() => normalizeTeamSlug("Team with spaces"), /valid GitHub team slug/);
});

test("merges CI into a normal SRE membership without forcing it to be primary", () => {
  const result = applyMemberTeamPreferences({
    org: "example",
    membership: {
      teams: {
        available: true,
        evidenceComplete: true,
        visibleTeams: 4,
        mappedMembers: 1,
        memberships: 4,
        catalog: [
          { slug: "ci", name: "CI" },
          { slug: "devops", name: "DevOps" },
          { slug: "network", name: "Network" },
          { slug: "sre", name: "SRE", url: "https://github.com/orgs/example/teams/sre" }
        ]
      }
    },
    members: [{
      login: "alice",
      teams: [
        { slug: "ci", name: "CI" },
        { slug: "devops", name: "DevOps" },
        { slug: "network", name: "Network" },
        { slug: "sre", name: "SRE", url: "https://github.com/orgs/example/teams/sre" }
      ]
    }]
  });

  assert.deepEqual(result.members[0].teams.map((team) => team.slug), ["devops", "network", "sre"]);
  assert.equal(result.members[0].teamClassification.primary.slug, "devops");
  assert.deepEqual(result.membership.teams.catalog.map((team) => team.slug), ["devops", "network", "sre"]);
  assert.equal(result.membership.teams.visibleTeams, 3);
  assert.equal(result.membership.teams.mappedMembers, 1);
  assert.equal(result.membership.teams.memberships, 3);
});

test("maps a saved CI primary override to the SRE category", () => {
  const result = applyMemberTeamPreferences(snapshot, [{
    githubLogin: "alice",
    primaryTeamSlug: "ci",
    updatedAt: "2026-11-27T02:00:00.000Z"
  }]);
  assert.equal(result.members[0].teamClassification.primary.slug, "sre");
  assert.equal(result.members[0].teamClassification.overrideSlug, "sre");
  assert.equal(result.members[0].teamClassification.source, "admin");
});

test("preserves multi-team evidence and deterministically selects an automatic primary team", () => {
  const result = applyMemberTeamPreferences(snapshot);
  assert.deepEqual(result.members[0].teams.map((team) => team.slug), ["devops", "sre"]);
  assert.equal(result.members[0].teamClassification.primary.slug, "devops");
  assert.equal(result.members[0].teamClassification.source, "github");
  assert.equal(result.members[1].teamClassification.primary.slug, "outsource");
  assert.equal(result.members[1].teamClassification.primary.name, "Outsource");
  assert.equal(result.members[1].teamClassification.source, "fallback");
});

test("an administrator primary-team override changes grouping without deleting GitHub memberships", () => {
  const result = applyMemberTeamPreferences(snapshot, [{
    githubLogin: "Alice",
    primaryTeamSlug: "sre",
    updatedAt: "2026-11-27T02:00:00.000Z"
  }]);
  assert.equal(result.members[0].teamClassification.primary.slug, "sre");
  assert.equal(result.members[0].teamClassification.source, "admin");
  assert.deepEqual(result.members[0].teamClassification.memberships.map((team) => team.slug), ["devops", "sre"]);
  assert.equal(result.teamPreferencesUpdatedAt, "2026-11-27T02:00:00.000Z");
});
