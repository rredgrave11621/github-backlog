import { forecastDailyScores } from "./neglect-score-model.mjs";

export { forecastDailyScores };

const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;
const HISTORY_VIEWS = new Set(["monthly", "quarterly", "yearly"]);
const DAY_MS = 86_400_000;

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

function nonNegative(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? Math.max(0, number) : 0;
}

function normalizedSummary(summary = {}) {
  return {
    score: nonNegative(summary.score ?? summary.neglectScore),
    total: nonNegative(summary.total ?? summary.totalActions),
    new: nonNegative(summary.new ?? summary.newActions),
    warn: nonNegative(summary.warn ?? summary.warnActions),
    crit: nonNegative(summary.crit ?? summary.criticalActions),
    nuke: nonNegative(summary.nuke ?? summary.nukeActions),
    ghosts: nonNegative(summary.ghosts ?? summary.ghostActions)
  };
}

function validateHistoryOptions({ month, timeZone = "UTC", view = "monthly" }) {
  const match = String(month || "").match(MONTH_PATTERN);
  if (!match) throw new Error("Month must use YYYY-MM format.");
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  if (year < 2000 || year > 2200 || monthNumber < 1 || monthNumber > 12) throw new Error("Month is outside the supported range.");
  try {
    new Intl.DateTimeFormat("en", { timeZone }).format(new Date());
  } catch {
    throw new Error("Timezone is not supported by this server.");
  }
  const normalizedView = String(view || "monthly").toLowerCase();
  if (!HISTORY_VIEWS.has(normalizedView)) throw new Error("History view must be monthly, quarterly, or yearly.");
  return { month: `${match[1]}-${match[2]}`, timeZone, view: normalizedView, year, monthIndex: monthNumber - 1 };
}

function periodBounds(month, view = "monthly") {
  const request = validateHistoryOptions({ month, view, timeZone: "UTC" });
  const startMonth = view === "yearly" ? 0 : view === "quarterly" ? Math.floor(request.monthIndex / 3) * 3 : request.monthIndex;
  const monthSpan = view === "yearly" ? 12 : view === "quarterly" ? 3 : 1;
  return {
    start: new Date(Date.UTC(request.year, startMonth, 1)),
    end: new Date(Date.UTC(request.year, startMonth + monthSpan, 1))
  };
}

export function personHistoryQueryWindow(month, view = "monthly", lookbackDays = 21) {
  const bounds = periodBounds(month, view);
  return {
    since: new Date(bounds.start.getTime() - lookbackDays * DAY_MS),
    until: new Date(bounds.end.getTime() + 2 * DAY_MS)
  };
}

function dateKey(value) {
  return value.toISOString().slice(0, 10);
}

function average(entries, field) {
  return entries.length ? Math.round(entries.reduce((sum, entry) => sum + Number(entry[field] || 0), 0) / entries.length) : 0;
}

function aggregateWeeks(days) {
  const buckets = new Map();
  for (const day of days) {
    const date = new Date(`${day.date}T00:00:00Z`);
    const weekday = (date.getUTCDay() + 6) % 7;
    const monday = dateKey(new Date(date.getTime() - weekday * DAY_MS));
    if (!buckets.has(monday)) buckets.set(monday, []);
    buckets.get(monday).push(day);
  }
  return [...buckets.values()].map((entries, index) => {
    const observed = entries.filter((day) => day.observed);
    const base = { index: index + 1, startDate: entries[0].date, endDate: entries.at(-1).date, observed: observed.length > 0, observedDays: observed.length };
    if (!observed.length) return base;
    return {
      ...base,
      generatedAt: observed.reduce((latest, day) => !latest || Date.parse(day.generatedAt) > Date.parse(latest) ? day.generatedAt : latest, null),
      ...Object.fromEntries(["score", "total", "new", "warn", "crit", "nuke", "ghosts"].map((field) => [field, average(observed, field)]))
    };
  });
}

export function buildPersonHistory(observations, { month, timeZone, view = "monthly" }) {
  const request = validateHistoryOptions({ month, timeZone, view });
  const bounds = periodBounds(request.month, request.view);
  const periodStart = dateKey(bounds.start);
  const periodEnd = dateKey(new Date(bounds.end.getTime() - DAY_MS));

  const latestByDay = new Map();
  for (const observation of observations || []) {
    const date = dateKeyInTimeZone(observation.generatedAt, timeZone);
    if (!date) continue;
    const current = latestByDay.get(date);
    if (!current || Date.parse(observation.generatedAt) > Date.parse(current.generatedAt)) {
      latestByDay.set(date, { ...observation, date, ...normalizedSummary(observation.summary) });
    }
  }
  const daily = [...latestByDay.values()].sort((left, right) => left.date.localeCompare(right.date));
  const days = [];
  for (let value = bounds.start.getTime(); value < bounds.end.getTime(); value += DAY_MS) {
    const date = dateKey(new Date(value));
    const observation = latestByDay.get(date);
    if (!observation) {
      days.push({ date, observed: false });
      continue;
    }
    days.push({
      date,
      observed: true,
      generatedAt: observation.generatedAt,
      score: observation.score,
      total: observation.total,
      new: observation.new,
      warn: observation.warn,
      crit: observation.crit,
      nuke: observation.nuke,
      ghosts: observation.ghosts
    });
  }
  const observed = days.filter((day) => day.observed);
  return {
    month: request.month,
    view: request.view,
    timeZone,
    period: { startDate: periodStart, endDate: periodEnd },
    days,
    weeks: request.view === "quarterly" ? aggregateWeeks(days) : [],
    observedDays: observed.length,
    latestGeneratedAt: observed.at(-1)?.generatedAt || null,
    forecast: forecastDailyScores(daily.filter((day) => day.date <= periodEnd))
  };
}

export function buildMonthlyPersonHistory(observations, options) {
  return buildPersonHistory(observations, { ...options, view: "monthly" });
}
