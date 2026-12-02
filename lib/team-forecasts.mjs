import { forecastDailyScores } from "./neglect-score-model.mjs";

function dateKeyInTimeZone(value, timeZone) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const part = (type) => parts.find((entry) => entry.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function primaryTeam(member = {}) {
  return member.teamClassification?.primary
    || [...(member.teams || [])].sort((left, right) => String(left.name || left.slug).localeCompare(String(right.name || right.slug)))[0]
    || { slug: "unassigned", name: "Unassigned" };
}

export function buildTeamForecasts({ observations = [], members = [], people = [], timeZone = "UTC" } = {}) {
  new Intl.DateTimeFormat("en", { timeZone }).format(new Date());
  const backlogByLogin = new Map(people
    .filter((person) => person?.login)
    .map((person) => [person.login.toLowerCase(), person]));
  const teams = new Map();
  const teamByLogin = new Map();

  for (const member of members.filter((entry) => entry.activity?.status !== "inactive")) {
    if (!member?.login) continue;
    const team = primaryTeam(member);
    if (!teams.has(team.slug)) teams.set(team.slug, {
      slug: team.slug,
      name: team.name || team.slug,
      memberCount: 0,
      currentScore: 0,
      currentActions: 0
    });
    const summary = teams.get(team.slug);
    const backlog = backlogByLogin.get(member.login.toLowerCase());
    summary.memberCount += 1;
    summary.currentScore += Number(backlog?.neglectScore || 0);
    summary.currentActions += Number(backlog?.items?.length || 0);
    teamByLogin.set(member.login.toLowerCase(), team.slug);
  }

  const latestByMemberDay = new Map();
  for (const observation of observations) {
    const login = String(observation.login || "").toLowerCase();
    const teamSlug = teamByLogin.get(login);
    const date = dateKeyInTimeZone(observation.generatedAt, timeZone);
    if (!teamSlug || !date) continue;
    const key = `${login}:${date}`;
    const current = latestByMemberDay.get(key);
    if (!current || Date.parse(observation.generatedAt) > Date.parse(current.generatedAt)) {
      latestByMemberDay.set(key, {
        teamSlug,
        date,
        generatedAt: observation.generatedAt,
        score: Math.max(0, Number(observation.score || 0))
      });
    }
  }

  const dailyByTeam = new Map();
  for (const observation of latestByMemberDay.values()) {
    const key = `${observation.teamSlug}:${observation.date}`;
    if (!dailyByTeam.has(key)) dailyByTeam.set(key, { teamSlug: observation.teamSlug, date: observation.date, score: 0 });
    dailyByTeam.get(key).score += observation.score;
  }

  return [...teams.values()].map((team) => {
    const daily = [...dailyByTeam.values()]
      .filter((entry) => entry.teamSlug === team.slug)
      .sort((left, right) => left.date.localeCompare(right.date))
      .map(({ date, score }) => ({ date, score }));
    return { ...team, observedDays: daily.length, forecast: forecastDailyScores(daily) };
  }).sort((left, right) => right.currentScore - left.currentScore || left.name.localeCompare(right.name));
}
