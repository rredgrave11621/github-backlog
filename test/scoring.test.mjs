import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeInteractions,
  daysSince,
  getItemScore,
  getRepoPolicy,
  getSeverity,
  getWorkTiming,
  isGhostInteraction,
  memberActivityFromContributions,
  mergeObservedMemberActivity,
  normalizeOrganizationMembers,
  reviewRequestTimes,
  summarizeMemberActivity
} from "../lib/github-backlog.mjs";

test("normalizes and de-duplicates token-visible organization members", () => {
  const members = normalizeOrganizationMembers([
    { login: "Zoe", avatar_url: "https://example.test/zoe", html_url: "https://github.com/Zoe", type: "User" },
    { login: "alex", avatar_url: "https://example.test/alex", html_url: "https://github.com/alex", type: "User" },
    { login: "zoe", avatar_url: "https://example.test/duplicate", type: "User" },
    { login: "bad login", type: "User" }
  ]);
  assert.deepEqual(members.map((member) => member.login), ["alex", "Zoe"]);
  assert.equal(members[1].avatarUrl, "https://example.test/zoe");
});

test("classifies member activity from the org-scoped 365-day contribution window", () => {
  const referenceTime = Date.parse("2026-08-17T12:00:00Z");
  const active = memberActivityFromContributions({
    contributionCalendar: {
      totalContributions: 3,
      weeks: [{ contributionDays: [
        { date: "2026-07-01", contributionCount: 1 },
        { date: "2026-08-12", contributionCount: 2 }
      ] }]
    },
    totalCommitContributions: 1,
    totalPullRequestReviewContributions: 2
  }, { createdAt: "2020-01-01T00:00:00Z", referenceTime });
  assert.equal(active.status, "active");
  assert.equal(active.lastActivityAt, "2026-08-12T00:00:00.000Z");
  assert.equal(active.breakdown.reviews, 2);

  const inactive = memberActivityFromContributions({
    contributionCalendar: { totalContributions: 0, weeks: [] }
  }, { createdAt: "2020-01-01T00:00:00Z", referenceTime });
  assert.equal(inactive.status, "inactive");

  const newAccount = memberActivityFromContributions({
    contributionCalendar: { totalContributions: 0, weeks: [] }
  }, { createdAt: "2026-06-01T00:00:00Z", referenceTime });
  assert.equal(newAccount.status, "new-account");
});

test("recent collected human activity keeps a member visible and refreshes activity totals", () => {
  const referenceTime = Date.parse("2026-08-17T12:00:00Z");
  const members = mergeObservedMemberActivity([
    { login: "alex", activity: { status: "inactive", windowDays: 365, lastActivityAt: null } },
    { login: "zoe", activity: { status: "unknown", windowDays: 365, lastActivityAt: null } }
  ], [
    { login: "Alex", at: "2026-08-10T09:00:00Z", kind: "comment" },
    { login: "zoe", at: "2025-01-01T00:00:00Z", kind: "review" }
  ], { referenceTime });
  assert.equal(members[0].activity.status, "active");
  assert.equal(members[0].activity.lastActivityAt, "2026-08-10T09:00:00Z");
  assert.equal(members[1].activity.status, "unknown");
  assert.deepEqual(summarizeMemberActivity(members), {
    checked: 1, active: 1, inactive: 0, newAccounts: 0, unknown: 1
  });
});

test("age thresholds are WARN at 7, CRIT at 30, and NUKE at 90", () => {
  const standard = getRepoPolicy("acme/api");
  assert.equal(getSeverity(0, standard), "new");
  assert.equal(getSeverity(6, standard), "new");
  assert.equal(getItemScore(6, standard, true), 0);
  assert.equal(getSeverity(7, standard), "warn");
  assert.equal(getSeverity(29, standard), "warn");
  assert.equal(getSeverity(30, standard), "crit");
  assert.equal(getSeverity(89, standard), "crit");
  assert.equal(getSeverity(90, standard), "nuke");
});

test("new work uses creation age while recently updated old work stays outside the report", () => {
  const reference = Date.parse("2026-08-12T00:00:00Z");
  assert.deepEqual(getWorkTiming({
    created_at: "2026-08-10T00:00:00Z",
    updated_at: "2026-08-11T00:00:00Z"
  }, 7, reference), { ageFrom: "2026-08-10T00:00:00Z", ageBasis: "created" });
  assert.equal(getWorkTiming({
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-08-11T00:00:00Z"
  }, 7, reference), null);
});

test("pending review age uses the latest matching review-request event", () => {
  const times = reviewRequestTimes([
    { event: "review_requested", created_at: "2026-08-01T00:00:00Z", requested_reviewer: { login: "Alex" } },
    { event: "review_requested", created_at: "2026-08-09T00:00:00Z", requested_reviewer: { login: "alex" } },
    { event: "review_requested", created_at: "2026-08-10T00:00:00Z", requested_team: { slug: "platform" } },
    { event: "commented", created_at: "2026-08-11T00:00:00Z", requested_reviewer: { login: "alex" } }
  ]);
  assert.equal(times.users.get("alex"), "2026-08-09T00:00:00Z");
  assert.equal(times.teams.get("platform"), "2026-08-10T00:00:00Z");
});

test("itim is zero-tolerance and doubles the score", () => {
  const policy = getRepoPolicy("government/itim");
  assert.equal(policy.tier, "zero");
  assert.equal(getSeverity(7, policy), "crit");
  assert.equal(getItemScore(7, policy, false), 50);
});

test("internal and experimental repositories are lenient", () => {
  const policy = getRepoPolicy("acme/payments-experimental");
  assert.equal(policy.tier, "lenient");
  assert.equal(getItemScore(7, policy, false), 4);
});

test("GHOST requires a target bot touch and zero human replies", () => {
  assert.equal(isGhostInteraction({ botTouches: 1, humanReplies: 0 }), true);
  assert.equal(isGhostInteraction({ botTouches: 1, humanReplies: 1 }), false);
  assert.equal(isGhostInteraction({ botTouches: 0, humanReplies: 0 }), false);
});

test("GHOST multiplier is applied after repository criticality", () => {
  const zero = getRepoPolicy("government/itim");
  assert.equal(getItemScore(30, zero, true), 88);
});

test("daysSince is deterministic against a reference time", () => {
  const reference = Date.parse("2026-07-31T00:00:00Z");
  assert.equal(daysSince("2026-07-24T00:00:00Z", reference), 7);
});

test("interaction evidence records the last human separately from target bots", () => {
  const result = analyzeInteractions([
    { kind: "comment", at: "2026-07-01T00:00:00Z", url: "https://example.test/1", actor: { login: "coderabbitai[bot]", type: "Bot" } },
    { kind: "comment", at: "2026-07-02T00:00:00Z", actor: { login: "alice", type: "User" } },
    { kind: "review_comment", at: "2026-07-03T00:00:00Z", url: "https://example.test/3", actor: { login: "qodo-merge-pro[bot]", type: "Bot" } },
    { kind: "review", at: "2026-07-04T00:00:00Z", url: "https://example.test/4", actor: { login: "qodo-merge-pro[bot]", type: "Bot" } }
  ]);
  assert.equal(result.botTouches, 3);
  assert.equal(result.humanReplies, 1);
  assert.deepEqual(result.lastHuman, { login: "alice", at: "2026-07-02T00:00:00Z", kind: "comment" });
  assert.equal(result.lastTargetBot.login, "qodo-merge-pro[bot]");
  assert.deepEqual(result.botActors.map((actor) => [actor.login, actor.count]), [
    ["qodo-merge-pro[bot]", 2],
    ["coderabbitai[bot]", 1]
  ]);
  assert.deepEqual(result.botActivity[1], {
    login: "qodo-merge-pro[bot]", kind: "review_comment", at: "2026-07-03T00:00:00Z", url: "https://example.test/3"
  });
});
