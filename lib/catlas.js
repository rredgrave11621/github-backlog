import { buildMonthlyBacklogCalendar } from "./backlog-calendar.js";

export const catlasQuestionLimit = 240;
const priority = { nuke: 2, crit: 1 };
const dayMs = 86_400_000;
const number = new Intl.NumberFormat("en");
const points = (value) => number.format(value);
const signed = (value) => `${value > 0 ? "+" : ""}${points(value)}`;

export function classifyCatlasQuestion(question) {
  const text = question.toLowerCase();
  if (/\b(forecast|outlook|projection|predict|projected|seven[- ]day|7[- ]day|next week)\b/.test(text)) return "outlook";
  if (/\b(yesterday|since yesterday)\b/.test(text)) return "yesterday";
  if (/\b(change[ds]?|delta|moved|previous (?:scan|snapshot)|go (?:up|down)|went (?:up|down))\b/.test(text)) return "changes";
  if (/\b(attention|priorities|priority|nuke|crit|critical|urgent|tackle|focus)\b/.test(text)) return "priority";
  return "unsupported";
}

function localDate(value, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(value)).map(({ type, value: part }) => [type, part]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function githubLink(value, org) {
  try {
    const url = new URL(value);
    const match = url.pathname.match(/^\/([a-z0-9-]+)\/[\w.-]+\/(?:issues|pull)\/\d+\/?$/i);
    if (url.origin === "https://github.com" && !url.username && !url.password && match?.[1].toLowerCase() === org.toLowerCase()) {
      return `${url.origin}${url.pathname}`;
    }
  } catch {}
  return null;
}

function priorityAnswer(snapshot) {
  const actions = snapshot.people.flatMap((person) => person.items
    .filter((item) => Object.hasOwn(priority, item.level))
    .map((item) => ({ item, owner: person.login || person.name || "Unassigned" })));
  if (!actions.length) return { text: "No NUKE or CRIT actions appear in this snapshot." };
  actions.sort((a, b) => priority[b.item.level] - priority[a.item.level]
    || b.item.score - a.item.score || b.item.age - a.item.age);
  const nuke = actions.filter(({ item }) => item.level === "nuke").length;
  return {
    text: `I found ${nuke} NUKE and ${actions.length - nuke} CRIT actions. Here are the first ${Math.min(3, actions.length)}, ranked by severity, then points.`,
    items: actions.slice(0, 3).map(({ item, owner }) => ({
      title: item.title || "Untitled work item",
      details: `${item.level.toUpperCase()} · ${points(item.score)} pts · ${item.repository}#${item.number} · ${owner}`,
      url: githubLink(item.url, snapshot.org)
    }))
  };
}

export async function answerCatlasQuestion({ intent, snapshot, timeZone, loadObservations }) {
  if (intent === "unsupported") return { status: "unsupported", text: "I can compare snapshots, rank NUKE and CRIT actions, or explain the seven-day outlook. Try one of the suggested questions." };
  if (!snapshot) return { status: "insufficient", text: "This organization does not have a saved backlog snapshot yet." };
  const answer = { status: "answered", org: snapshot.org, generatedAt: snapshot.generatedAt, timeZone };
  if (intent === "priority") return { ...answer, ...priorityAnswer(snapshot) };
  if (intent === "changes") {
    const trend = snapshot.trend;
    if (trend?.status !== "compared") return { ...answer, status: "insufficient", text: "There is only one saved snapshot available, so I can’t compare it with an earlier one yet." };
    return { ...answer, comparedAt: trend.previousGeneratedAt,
      text: `Since the previous snapshot, the neglect score changed from ${points(snapshot.summary.neglectScore - trend.scoreDelta)} to ${points(snapshot.summary.neglectScore)} (${signed(trend.scoreDelta)} pts). ${trend.newWorkItems} work items entered the backlog, ${trend.resolvedWorkItems} left, and ${trend.escalatedWorkItems} moved to a higher severity.` };
  }

  const anchor = new Date(snapshot.generatedAt);
  const today = localDate(anchor, timeZone);
  const until = new Date(anchor.getTime() + 1);
  const since = new Date(anchor.getTime() - (intent === "yesterday" ? 3 : 21) * dayMs);
  const observed = (await loadObservations({ since, until })).filter(({ generatedAt }) => new Date(generatedAt) < until);
  if (intent === "yesterday") {
    const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - dayMs).toISOString().slice(0, 10);
    const previous = observed.filter(({ generatedAt }) => localDate(generatedAt, timeZone) === yesterday)
      .sort((a, b) => Date.parse(b.generatedAt) - Date.parse(a.generatedAt))[0];
    const score = (previous?.summary?.backlog ?? previous?.summary)?.neglectScore;
    if (!Number.isFinite(score)) return { ...answer, status: "insufficient", text: `There’s no comparable score for ${yesterday}, the day before the latest snapshot (${today}). I won’t treat a missing day as zero.` };
    const current = snapshot.summary.neglectScore;
    return { ...answer, comparedAt: previous.generatedAt,
      text: `Comparing the latest snapshots on ${yesterday} and ${today}, the neglect score went from ${points(score)} to ${points(current)} (${signed(current - score)} pts). This daily comparison shows the score change, not which items caused it.` };
  }

  const observations = [{ generatedAt: snapshot.generatedAt, summary: snapshot.summary }, ...observed];
  const { forecast } = await buildMonthlyBacklogCalendar(observations, { month: today.slice(0, 7), timeZone });
  if (!forecast.available) return { ...answer, status: "insufficient", text: `I can’t project a seven-day score yet. ${forecast.reason} There are ${forecast.sampleDays} so far.` };
  return { ...answer,
    text: `The seven-day outlook is ${points(forecast.projectedScore)} neglect points (${signed(forecast.change)} pts from ${points(forecast.currentScore)}). The trend is ${forecast.direction === "increase" ? "increasing" : forecast.direction === "decrease" ? "decreasing" : "stable"}, with ${forecast.confidence} confidence based on ${forecast.sampleDays} observed days. It’s a projection, not a guaranteed result.` };
}
