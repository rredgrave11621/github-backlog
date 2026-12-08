import { runAnalytics } from "./python-analytics.mjs";

const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;
const CALENDAR_VIEWS = new Set(["monthly", "quarterly", "yearly"]);
const DAY_MS = 86_400_000;

export function validateCalendarRequest({ month, timeZone = "UTC", view = "monthly" }) {
  const match = String(month || "").match(MONTH_PATTERN);
  if (!match) throw new Error("Month must use YYYY-MM format.");
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  if (year < 2000 || year > 2200 || monthNumber < 1 || monthNumber > 12) {
    throw new Error("Month is outside the supported range.");
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new Error("Timezone is not supported by this server.");
  }
  const normalizedView = String(view || "monthly").toLowerCase();
  if (!CALENDAR_VIEWS.has(normalizedView)) throw new Error("Calendar view must be monthly, quarterly, or yearly.");
  return { month: `${match[1]}-${match[2]}`, timeZone, view: normalizedView };
}

function periodBounds(month, view) {
  const [year, monthNumber] = month.split("-").map(Number);
  const monthIndex = monthNumber - 1;
  const startMonth = view === "yearly" ? 0 : view === "quarterly" ? Math.floor(monthIndex / 3) * 3 : monthIndex;
  const monthSpan = view === "yearly" ? 12 : view === "quarterly" ? 3 : 1;
  return {
    start: Date.UTC(year, startMonth, 1),
    end: Date.UTC(year, startMonth + monthSpan, 1)
  };
}

export function calendarQueryWindow(month, view = "monthly", lookbackDays = 21) {
  const request = validateCalendarRequest({ month, view });
  const { start, end } = periodBounds(request.month, request.view);
  return {
    since: new Date(start - lookbackDays * DAY_MS),
    until: new Date(end + 2 * DAY_MS)
  };
}

function dateKey(value) {
  return new Date(value).toISOString().slice(0, 10);
}

// Use the same date bounds for the database query window and the Python chart.
export function buildAnalyticsHistory(observations, options, kind) {
  const { month, timeZone, view } = validateCalendarRequest(options);
  const { start, end } = periodBounds(month, view);
  return runAnalytics("history", {
    observations: observations || [],
    options: {
      kind, month, view, time_zone: timeZone,
      start_date: dateKey(start), end_date: dateKey(end - DAY_MS)
    }
  });
}

export function buildBacklogCalendar(observations, options) {
  return buildAnalyticsHistory(observations, options, "organization");
}

export function buildMonthlyBacklogCalendar(observations, options) {
  return buildBacklogCalendar(observations, { ...options, view: "monthly" });
}
