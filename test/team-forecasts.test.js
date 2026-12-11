import test from "node:test";
import assert from "node:assert/strict";
import { buildTeamForecasts } from "../lib/team-forecasts.js";

test("team forecasts aggregate the latest daily member scores under the current primary roster", async () => {
  const members = [
    { login: "alice", teamClassification: { primary: { slug: "sre", name: "SRE" } } },
    { login: "bob", teamClassification: { primary: { slug: "sre", name: "SRE" } } },
    { login: "carol", teams: [] },
    { login: "inactive", activity: { status: "inactive" } }
  ];
  const people = [
    { login: "alice", neglectScore: 30, items: [{}, {}] },
    { login: "bob", neglectScore: 15, items: [{}] }
  ];
  const observations = [
    ["alice", "2026-11-01T01:00:00.000Z", 10], ["bob", "2026-11-01T01:00:00.000Z", 5],
    ["alice", "2026-11-02T01:00:00.000Z", 20], ["bob", "2026-11-02T01:00:00.000Z", 10],
    ["alice", "2026-11-03T00:30:00.000Z", 25], ["alice", "2026-11-03T02:00:00.000Z", 30],
    ["bob", "2026-11-03T01:00:00.000Z", 15]
  ].map(([login, generatedAt, score]) => ({ login, generatedAt, score }));

  const result = await buildTeamForecasts({ observations, members, people, timeZone: "UTC" });
  const sre = result.find((team) => team.slug === "sre");
  assert.equal(sre.memberCount, 2);
  assert.equal(sre.currentScore, 45);
  assert.equal(sre.currentActions, 3);
  assert.equal(sre.observedDays, 3);
  assert.equal(sre.forecast.currentScore, 45);
  assert.equal(sre.forecast.projectedScore, 150);
  assert.equal(sre.forecast.direction, "increase");
  const outsource = result.find((team) => team.slug === "outsource");
  assert.equal(outsource.name, "Outsource");
  assert.equal(outsource.memberCount, 1);
  assert.equal(outsource.currentScore, 0);
  assert.equal(outsource.forecast.available, false);
});

test("Outsource forecasts count backlog-only accounts but not shared queues", async () => {
  const result = await buildTeamForecasts({
    members: [{ login: "no-team", teams: [] }],
    people: [
      { login: "contributor", items: [{}, {}], neglectScore: 8 },
      { login: "unassigned", items: [{}], neglectScore: 60 },
      { login: "team-sre", items: [{}], neglectScore: 60 }
    ],
    observations: [3, 5, 8].map((score, index) => ({ login: "contributor", generatedAt: `2026-11-0${index + 1}T01:00:00.000Z`, score }))
  });
  const outsource = result.find((team) => team.slug === "outsource");
  assert.equal(outsource.memberCount, 2);
  assert.equal(outsource.currentScore, 8);
  assert.equal(outsource.currentActions, 2);
  assert.equal(outsource.forecast.available, true);
});
