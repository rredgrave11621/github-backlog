const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;

function validTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat("en", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function validateCalendarRequest({ month, timeZone }) {
  const match = String(month || "").match(MONTH_PATTERN);
  if (!match) throw new Error("Month must use YYYY-MM format.");
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  if (year < 2000 || year > 2200 || monthNumber < 1 || monthNumber > 12) {
    throw new Error("Month is outside the supported range.");
  }
  if (!validTimeZone(timeZone)) throw new Error("Timezone is not supported by this server.");
  return { month: `${match[1]}-${match[2]}`, timeZone };
}

export function calendarQueryWindow(month) {
  const match = String(month).match(MONTH_PATTERN);
  if (!match) throw new Error("Month must use YYYY-MM format.");
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  return {
    since: new Date(Date.UTC(year, monthIndex, 1) - 2 * 24 * 60 * 60 * 1000),
    until: new Date(Date.UTC(year, monthIndex + 1, 1) + 2 * 24 * 60 * 60 * 1000)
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

export function buildMonthlyBacklogCalendar(observations, { month, timeZone }) {
  validateCalendarRequest({ month, timeZone });
  const [year, monthNumber] = month.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const latestByDay = new Map();

  for (const observation of observations || []) {
    const date = dateKeyInTimeZone(observation.generatedAt, timeZone);
    if (!date?.startsWith(`${month}-`)) continue;
    const current = latestByDay.get(date);
    if (!current || Date.parse(observation.generatedAt) > Date.parse(current.generatedAt)) {
      latestByDay.set(date, observation);
    }
  }

  const days = Array.from({ length: daysInMonth }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, "0")}`;
    const observation = latestByDay.get(date);
    if (!observation) return { date, observed: false };
    const summary = observation.summary?.backlog || observation.summary || {};
    return {
      date,
      observed: true,
      generatedAt: observation.generatedAt,
      ...severityActionCounts(summary)
    };
  });

  const observed = days.filter((day) => day.observed);
  return {
    month,
    timeZone,
    days,
    observedDays: observed.length,
    maxActions: observed.reduce((maximum, day) => Math.max(maximum, day.total), 0),
    latestGeneratedAt: observed.reduce((latest, day) => !latest || Date.parse(day.generatedAt) > Date.parse(latest) ? day.generatedAt : latest, null)
  };
}
