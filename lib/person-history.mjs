const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;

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

function regressionForecast(daily, horizonDays = 7) {
  const sample = daily.slice(-14);
  if (sample.length < 3) {
    return { available: false, reason: "At least 3 observed days are required.", sampleDays: sample.length };
  }
  const firstDay = Date.parse(`${sample[0].date}T00:00:00.000Z`) / 86_400_000;
  const points = sample.map((day) => ({
    x: Date.parse(`${day.date}T00:00:00.000Z`) / 86_400_000 - firstDay,
    y: day.score
  }));
  const xMean = points.reduce((sum, point) => sum + point.x, 0) / points.length;
  const yMean = points.reduce((sum, point) => sum + point.y, 0) / points.length;
  const xVariance = points.reduce((sum, point) => sum + ((point.x - xMean) ** 2), 0);
  const slope = xVariance
    ? points.reduce((sum, point) => sum + ((point.x - xMean) * (point.y - yMean)), 0) / xVariance
    : 0;
  const intercept = yMean - slope * xMean;
  const residual = points.reduce((sum, point) => sum + ((point.y - (intercept + slope * point.x)) ** 2), 0);
  const total = points.reduce((sum, point) => sum + ((point.y - yMean) ** 2), 0);
  const rSquared = total === 0 ? 1 : Math.max(0, Math.min(1, 1 - residual / total));
  const currentScore = sample.at(-1).score;
  const projectedScore = Math.max(0, Math.round(currentScore + slope * horizonDays));
  const change = projectedScore - currentScore;
  const stableThreshold = Math.max(3, Math.round(currentScore * 0.03));
  const direction = change > stableThreshold ? "increase" : change < -stableThreshold ? "decrease" : "stable";
  const confidence = sample.length < 5 || rSquared < 0.25 ? "low" : rSquared < 0.65 ? "medium" : "high";
  return {
    available: true,
    method: "14-day ordinary least squares",
    horizonDays,
    sampleDays: sample.length,
    currentScore,
    slopePerDay: Number(slope.toFixed(2)),
    projectedScore,
    change,
    direction,
    confidence,
    rSquared: Number(rSquared.toFixed(3)),
    basedThrough: sample.at(-1).date
  };
}

export function personHistoryQueryWindow(month, lookbackDays = 21) {
  const match = String(month || "").match(MONTH_PATTERN);
  if (!match) throw new Error("Month must use YYYY-MM format.");
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  return {
    since: new Date(Date.UTC(year, monthIndex, 1) - lookbackDays * 86_400_000),
    until: new Date(Date.UTC(year, monthIndex + 1, 1) + 2 * 86_400_000)
  };
}

export function buildMonthlyPersonHistory(observations, { month, timeZone }) {
  const match = String(month || "").match(MONTH_PATTERN);
  if (!match) throw new Error("Month must use YYYY-MM format.");
  try {
    new Intl.DateTimeFormat("en", { timeZone }).format(new Date());
  } catch {
    throw new Error("Timezone is not supported by this server.");
  }
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  if (year < 2000 || year > 2200 || monthNumber < 1 || monthNumber > 12) throw new Error("Month is outside the supported range.");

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
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const monthEnd = `${month}-${String(daysInMonth).padStart(2, "0")}`;
  const days = Array.from({ length: daysInMonth }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, "0")}`;
    const observation = latestByDay.get(date);
    if (!observation) return { date, observed: false };
    return {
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
    };
  });
  const observed = days.filter((day) => day.observed);
  return {
    month,
    timeZone,
    days,
    observedDays: observed.length,
    latestGeneratedAt: observed.at(-1)?.generatedAt || null,
    forecast: regressionForecast(daily.filter((day) => day.date <= monthEnd))
  };
}
