import test from "node:test";
import assert from "node:assert/strict";
import { auditReport, compareSnapshots, computeSummary } from "../lib/report-core.mjs";

function item(number, overrides = {}) {
  return {
    id: `issue-example-api-${number}`,
    kind: "issue",
    repository: "example/api",
    number,
    age: 30,
    level: "crit",
    score: 25,
    ghost: false,
    interaction: { botTouches: 0, humanReplies: 1 },
    repoPolicy: { tier: "standard" },
    ...overrides
  };
}

function person(id, items) {
  return { id, login: id, name: id, items };
}

function snapshot(generatedAt, people) {
  return { org: "example", generatedAt, people, repositories: [], summary: computeSummary(people) };
}

test("summary distinguishes unique work items from accountability actions", () => {
  const shared = item(1, { ghost: true, interaction: { botTouches: 1, humanReplies: 0 } });
  const people = [
    person("author", [{ ...shared, id: "pr-author", kind: "pull_request" }]),
    person("reviewer", [{ ...shared, id: "review-reviewer", kind: "review" }])
  ];
  const summary = computeSummary(people);
  assert.equal(summary.totalActions, 2);
  assert.equal(summary.uniqueWorkItems, 1);
  assert.equal(summary.ghosts, 1);
  assert.equal(summary.ghostActions, 2);
  assert.equal(summary.neglectScore, 50);
  assert.equal(summary.botTouchedWorkItems, 1);
  assert.equal(summary.botTouchedActions, 2);
  assert.equal(summary.botTouches, 1);
});

test("NEW work is counted but contributes zero neglect points", () => {
  const people = [person("owner", [item(1, { level: "new", age: 2, score: 0 })])];
  const summary = computeSummary(people);
  assert.equal(summary.totalActions, 1);
  assert.equal(summary.new, 1);
  assert.equal(summary.newActions, 1);
  assert.equal(summary.neglectScore, 0);
});

test("audit accepts valid GHOST evidence and flags high prevalence", () => {
  const ghost = item(1, {
    ghost: true,
    interaction: { botTouches: 2, humanReplies: 0 }
  });
  const report = snapshot("2026-07-31T00:00:00Z", [person("author", [ghost])]);
  const audit = auditReport(report);
  assert.equal(audit.invalidGhosts, 0);
  assert.equal(audit.ghostItems, 1);
  assert.equal(audit.warnings.length, 1);
});

test("snapshot comparison reports real additions, resolutions, and escalation", () => {
  const previous = snapshot("2026-07-24T00:00:00Z", [
    person("owner", [item(1, { level: "warn", score: 8 }), item(2)])
  ]);
  const current = snapshot("2026-07-31T00:00:00Z", [
    person("owner", [item(1, { level: "crit", score: 25 }), item(3, { ghost: true })])
  ]);
  const trend = compareSnapshots(current, previous);
  assert.equal(trend.status, "compared");
  assert.equal(trend.newWorkItems, 1);
  assert.equal(trend.resolvedWorkItems, 1);
  assert.equal(trend.escalatedWorkItems, 1);
  assert.equal(trend.newGhostItems, 1);
  assert.equal(trend.scoreDelta, 17);
});
