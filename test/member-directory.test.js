import test from "node:test";
import assert from "node:assert/strict";
import { buildMemberDirectory } from "../public/js/shared/member-directory.js";

test("the Members directory includes backlog-only accounts without changing the GitHub roster", () => {
  const members = [
    { login: "Member", teams: [] },
    { login: "inactive", activity: { status: "inactive" } }
  ];
  const people = [
    { login: "member", items: [{}] },
    { login: "INACTIVE", items: [{}] },
    { login: "Contributor", avatarUrl: "https://example.com/avatar.png", items: [{}], neglectScore: 8 },
    { login: "no-work", items: [] },
    ...["unassigned", "unowned-pr", "team-network", "unknown"].map((login) => ({ login, items: [{}] }))
  ];

  const directory = buildMemberDirectory({ members, people });
  assert.deepEqual(directory.members, [members[0], { login: "Contributor", avatarUrl: "https://example.com/avatar.png", teams: [], backlogOnly: true }]);
  assert.equal(directory.backlogByLogin.get("contributor").neglectScore, 8);
  assert.equal(directory.inactiveHidden, 1);
  assert.equal(directory.backlogOnlyCount, 1);
  assert.equal(members.some((entry) => entry.backlogOnly), false);
  assert.equal(buildMemberDirectory({ people }).backlogOnlyCount, 3);
});
