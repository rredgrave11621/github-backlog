// Member directory rules shared by the dashboard and server-side team forecasts.
const loginKey = (login) => String(login || "").toLowerCase();
const sharedQueues = new Set(["unassigned", "unowned-pr", "unknown"]);

export function isSharedBacklogQueue(person) {
  return [person?.id, person?.login].some((value) => {
    const key = loginKey(value);
    return sharedQueues.has(key) || key.startsWith("team-");
  });
}

export function buildMemberDirectory({ members = [], people = [] } = {}) {
  const rosterLogins = new Set(members.map((member) => loginKey(member.login)));
  const activeMembers = members.filter((member) => member.login && member.activity?.status !== "inactive");
  const backlogByLogin = new Map(people.filter((person) => person.login).map((person) => [loginKey(person.login), person]));
  // Keep GitHub's actual member roster intact, including hidden inactive members.
  // Backlog-only accounts are display entries, not inferred GitHub memberships.
  const backlogOnly = [];
  for (const [login, person] of backlogByLogin) {
    if (rosterLogins.has(login) || !person.items?.length || isSharedBacklogQueue(person)) continue;
    backlogOnly.push({ login: person.login, avatarUrl: person.avatarUrl || "", teams: [], backlogOnly: true });
  }
  return { members: [...activeMembers, ...backlogOnly], backlogByLogin, inactiveHidden: members.length - activeMembers.length, backlogOnlyCount: backlogOnly.length };
}
