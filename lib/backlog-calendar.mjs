import { forecastDailyScores } from "./neglect-score-model.mjs";

const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;
const CALENDAR_VIEWS = new Set(["monthly", "quarterly", "yearly"]);
const DAY_MS = 24 * 60 * 60 * 1000;

function validTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat("en", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function validateCalendarRequest({ month, timeZone, view = "monthly" }) {
  const match = String(month || "").match(MONTH_PATTERN);
  if (!match) throw new Error("Month must use YYYY-MM format.");
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  if (year < 2000 || year > 2200 || monthNumber < 1 || monthNumber > 12) {
    throw new Error("Month is outside the supported range.");
  }
  if (!validTimeZone(timeZone)) throw new Error("Timezone is not supported by this server.");
  const normalizedView = String(view || "monthly").toLowerCase();
  if (!CALENDAR_VIEWS.has(normalizedView)) throw new Error("Calendar view must be monthly, quarterly, or yearly.");
  return { month: `${match[1]}-${match[2]}`, timeZone, view: normalizedView };
}

function periodBounds(month, view = "monthly") {
  const match = String(month).match(MONTH_PATTERN);
  if (!match) throw new Error("Month must use YYYY-MM format.");
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const startMonth = view === "yearly" ? 0 : view === "quarterly" ? Math.floor(monthIndex / 3) * 3 : monthIndex;
  const monthSpan = view === "yearly" ? 12 : view === "quarterly" ? 3 : 1;
  return {
    start: new Date(Date.UTC(year, startMonth, 1)),
    end: new Date(Date.UTC(year, startMonth + monthSpan, 1))
  };
}

export function calendarQueryWindow(month, view = "monthly") {
  const bounds = periodBounds(month, view);
  return {
    since: new Date(bounds.start.getTime() - 21 * DAY_MS),
    until: new Date(bounds.end.getTime() + 2 * DAY_MS)
  };
}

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

function count(value, fallback = 0) {
  const number = Number(value ?? fallback);
  return Number.isFinite(number) ? Math.max(0, number) : 0;
}

export function severityActionCounts(summary = {}) {
  const total = count(summary.totalActions);
  const fresh = count(summary.newActions, summary.new);
  const crit = count(summary.criticalActions, summary.critical);
  const nuke = count(summary.nukeActions, summary.nuke);
  const warn = Math.max(0, total - fresh - crit - nuke);
  return {
    new: fresh,
    warn,
    crit,
    nuke,
    total,
    score: count(summary.neglectScore)
  };
}

function utcDateKey(value) {
  return value.toISOString().slice(0, 10);
}

function periodDays(start, end) {
  const days = [];
  for (let value = start.getTime(); value < end.getTime(); value += DAY_MS) days.push(utcDateKey(new Date(value)));
  return days;
}

function mondayForDate(dateKey) {
  const date = new Date(`${dateKey}T00:00:00Z`);
  const weekday = (date.getUTCDay() + 6) % 7;
  return utcDateKey(new Date(date.getTime() - weekday * DAY_MS));
}

function average(entries, field) {
  if (!entries.length) return 0;
  return Math.round(entries.reduce((sum, entry) => sum + Number(entry[field] || 0), 0) / entries.length);
}

function aggregateWeeks(days) {
  const buckets = new Map();
  for (const day of days) {
    const weekStart = mondayForDate(day.date);
    if (!buckets.has(weekStart)) buckets.set(weekStart, []);
    buckets.get(weekStart).push(day);
  }
  return [...buckets.entries()].map(([weekStart, entries], index) => {
    const observed = entries.filter((day) => day.observed);
    const weekEnd = entries.at(-1).date;
    if (!observed.length) return { index: index + 1, startDate: entries[0].date, endDate: weekEnd, observed: false, observedDays: 0 };
    return {
      index: index + 1,
      startDate: entries[0].date,
      endDate: weekEnd,
      observed: true,
      observedDays: observed.length,
      generatedAt: observed.reduce((latest, day) => !latest || Date.parse(day.generatedAt) > Date.parse(latest) ? day.generatedAt : latest, null),
      new: average(observed, "new"),
      warn: average(observed, "warn"),
      crit: average(observed, "crit"),
      nuke: average(observed, "nuke"),
      total: average(observed, "total"),
      score: average(observed, "score")
    };
  });
}

export function buildBacklogCalendar(observations, { month, timeZone, view = "monthly" }) {
  const request = validateCalendarRequest({ month, timeZone, view });
  const bounds = periodBounds(request.month, request.view);
  const startDate = utcDateKey(bounds.start);
  const endDate = utcDateKey(new Date(bounds.end.getTime() - DAY_MS));
  const latestByDay = new Map();

  for (const observation of observations || []) {
    const date = dateKeyInTimeZone(observation.generatedAt, timeZone);
    if (!date) continue;
    const current = latestByDay.get(date);
    if (!current || Date.parse(observation.generatedAt) > Date.parse(current.generatedAt)) {
      const summary = observation.summary?.backlog || observation.summary || {};
      latestByDay.set(date, { ...observation, date, counts: severityActionCounts(summary) });
    }
  }

  const days = periodDays(bounds.start, bounds.end).map((date) => {
    const observation = latestByDay.get(date);
    if (!observation) return { date, observed: false };
    return {
      date,
      observed: true,
      generatedAt: observation.generatedAt,
      ...observation.counts
    };
  });

  const observed = days.filter((day) => day.observed);
  const forecastDaily = [...latestByDay.values()]
    .filter((day) => day.date <= endDate)
    .sort((left, right) => left.date.localeCompare(right.date))
    .map((day) => ({ date: day.date, score: day.counts.score }));
  return {
    month: request.month,
    view: request.view,
    timeZone,
    period: { startDate, endDate },
    days,
    weeks: request.view === "quarterly" ? aggregateWeeks(days) : [],
    observedDays: observed.length,
    maxActions: observed.reduce((maximum, day) => Math.max(maximum, day.total), 0),
    latestGeneratedAt: observed.reduce((latest, day) => !latest || Date.parse(day.generatedAt) > Date.parse(latest) ? day.generatedAt : latest, null),
    forecast: forecastDailyScores(forecastDaily)
  };
}

export function buildMonthlyBacklogCalendar(observations, options) {
  return buildBacklogCalendar(observations, { ...options, view: "monthly" });
}
