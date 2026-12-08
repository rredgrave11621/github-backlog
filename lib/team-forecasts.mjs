import { OUTSOURCE_TEAM } from "./member-teams.mjs";
import { runAnalytics } from "./python-analytics.mjs";

function primaryTeam(member) {
  return member.teamClassification?.primary
    || [...(member.teams || [])].sort((left, right) => String(left.name || left.slug).localeCompare(String(right.name || right.slug)))[0]
    || OUTSOURCE_TEAM;
}

export function buildTeamForecasts({ observations = [], members = [], people = [], timeZone = "UTC" } = {}) {
  const backlogByLogin = new Map(people
    .filter((person) => person?.login)
    .map((person) => [person.login.toLowerCase(), person]));
  // Send roster assignments, not GitHub metadata, item titles, or credentials.
  const roster = members.filter((member) => member?.login && member.activity?.status !== "inactive").map((member) => {
    const team = primaryTeam(member);
    const backlog = backlogByLogin.get(member.login.toLowerCase());
    return {
      login: member.login,
      teamSlug: team.slug,
      teamName: team.name,
      score: backlog?.neglectScore || 0,
      actions: backlog?.items?.length || 0
    };
  });
  return runAnalytics("team-forecasts", { observations, roster, timeZone });
}
