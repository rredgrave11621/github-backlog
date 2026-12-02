import test from "node:test";
import assert from "node:assert/strict";
import { collectRepositoryOwnership, resolveRepositoryOwnership } from "../lib/repository-ownership.mjs";

test("ownership evidence never turns ambiguous GitHub access into an invented owner", () => {
  const ownership = resolveRepositoryOwnership({
    adminEntries: [{ login: "alice" }, { login: "bob" }],
    teamEntries: [
      { slug: "devops", name: "DevOps", permission: "push" },
      { slug: "sre", name: "SRE", permission: "push" }
    ]
  });
  assert.equal(ownership.admin.status, "multiple");
  assert.deepEqual(ownership.admin.candidates.map((entry) => entry.login), ["alice", "bob"]);
  assert.equal(ownership.teams.status, "multiple");
  assert.deepEqual(ownership.teams.teams.map((entry) => entry.slug), ["devops", "sre"]);
});

test("ownership collection joins reverse team mappings and preserves per-repository API failures", async () => {
  const repositories = [
    { fullName: "example/api", name: "api" },
    { fullName: "example/web", name: "web" },
    { fullName: "example/ops", name: "ops" }
  ];
  const pagedGetFn = async (endpoint) => {
    if (endpoint === "orgs/example/teams") return [
      { slug: "platform", name: "Platform", parent: null },
      { slug: "sre", name: "SRE", parent: { slug: "platform" } }
    ];
    if (endpoint === "orgs/example/teams/platform/repos") return [
      { full_name: "example/api", permissions: { push: true, pull: true } }
    ];
    if (endpoint === "orgs/example/teams/sre/repos") return [
      { full_name: "example/api", permissions: { maintain: true, push: true, pull: true } },
      { full_name: "example/ops", permissions: { push: true, pull: true } }
    ];
    if (endpoint === "orgs/example/teams/platform/members") return [{ login: "alice" }, { login: "carol" }];
    if (endpoint === "orgs/example/teams/sre/members") return [{ login: "alice" }, { login: "dana" }];
    if (endpoint === "repos/example/api/collaborators") return [{ login: "alice", role_name: "admin" }];
    if (endpoint === "repos/example/web/collaborators") return [];
    if (endpoint === "repos/example/ops/collaborators") throw new Error("gh: Not Found (HTTP 404)");
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };

  const result = await collectRepositoryOwnership({ org: "example", repositories, concurrency: 2, pagedGetFn });
  const byName = new Map(result.repositories.map((repository) => [repository.fullName, repository]));
  assert.equal(byName.get("example/api").ownership.admin.status, "single");
  assert.equal(byName.get("example/api").ownership.teams.status, "multiple");
  assert.equal(byName.get("example/api").ownership.teams.teams[0].permission, "maintain");
  assert.equal(byName.get("example/web").ownership.admin.status, "none");
  assert.equal(byName.get("example/web").ownership.teams.status, "none");
  assert.equal(byName.get("example/ops").ownership.admin.status, "unavailable");
  assert.equal(byName.get("example/ops").ownership.admin.failure.code, "not-visible");
  assert.deepEqual(result.memberTeams.get("alice").map((team) => team.slug), ["platform", "sre"]);
  assert.deepEqual(result.memberTeams.get("carol").map((team) => team.slug), ["platform"]);
  assert.equal(result.teamDirectory.evidenceComplete, true);
  assert.deepEqual(result.teamDirectory.catalog.map((team) => team.slug), ["platform", "sre"]);
  assert.equal(result.collection.memberTeamLinks, 4);
  assert.deepEqual(result.summary, {
    repositories: 3,
    adminSingle: 1,
    adminMultiple: 0,
    adminNone: 1,
    adminUnavailable: 1,
    withTeams: 2,
    withoutTeams: 1,
    teamsUnavailable: 0,
    visibleTeams: 2,
    repositoryTeamLinks: 3
  });
});

test("a failed team inventory marks absence as unavailable instead of no team", async () => {
  const result = await collectRepositoryOwnership({
    org: "example",
    repositories: [{ fullName: "example/api" }],
    pagedGetFn: async (endpoint) => {
      if (endpoint === "orgs/example/teams") throw new Error("HTTP 403");
      if (endpoint === "repos/example/api/collaborators") return [];
      throw new Error(`Unexpected endpoint ${endpoint}`);
    }
  });
  assert.equal(result.repositories[0].ownership.teams.status, "unavailable");
  assert.equal(result.repositories[0].ownership.teams.evidenceComplete, false);
  assert.equal(result.summary.teamsUnavailable, 1);
  assert.equal(result.teamDirectory.evidenceComplete, false);
  assert.equal(result.collection.memberTeamEvidenceComplete, false);
});
