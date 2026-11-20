export const DEFAULT_BACKLOG_REFRESH_SECONDS = 15 * 60;
export const DEFAULT_CORE_RESERVE = 750;
export const DEFAULT_SEARCH_RESERVE = 5;
export const DEFAULT_ESTIMATED_CORE_COST = 400;
export const DEFAULT_ESTIMATED_SEARCH_COST = 1;

function resource(rateLimit, name) {
  const value = rateLimit?.resources?.[name];
  if (!value || !Number.isFinite(value.remaining) || !Number.isFinite(value.reset)) {
    throw new Error(`GitHub rate-limit response is missing the ${name} resource.`);
  }
  return value;
}

export function evaluateBacklogBudget(rateLimit, {
  now = Date.now(),
  coreReserve = DEFAULT_CORE_RESERVE,
  searchReserve = DEFAULT_SEARCH_RESERVE,
  estimatedCoreCost = DEFAULT_ESTIMATED_CORE_COST,
  estimatedSearchCost = DEFAULT_ESTIMATED_SEARCH_COST,
  resetGraceMilliseconds = 30_000
} = {}) {
  const core = resource(rateLimit, "core");
  const search = resource(rateLimit, "search");
  const coreRequired = coreReserve + estimatedCoreCost;
  const searchRequired = searchReserve + estimatedSearchCost;
  const blocked = [];

  if (core.remaining < coreRequired) blocked.push({ name: "core", ...core, required: coreRequired });
  if (search.remaining < searchRequired) blocked.push({ name: "search", ...search, required: searchRequired });

  const deferUntil = blocked.length
    ? Math.max(now + resetGraceMilliseconds, ...blocked.map((entry) => entry.reset * 1000 + resetGraceMilliseconds))
    : null;

  return {
    allowed: blocked.length === 0,
    deferUntil,
    reason: blocked.length
      ? `GitHub API reserve protected: ${blocked.map((entry) => `${entry.name} ${entry.remaining}/${entry.required} required`).join(", ")}.`
      : "GitHub API budget is sufficient.",
    budget: {
      checkedAt: new Date(now).toISOString(),
      core: { remaining: core.remaining, limit: core.limit, reset: core.reset, required: coreRequired },
      search: { remaining: search.remaining, limit: search.limit, reset: search.reset, required: searchRequired }
    }
  };
}

export function parseBoundedInteger(value, fallback, { name, minimum, maximum }) {
  const parsed = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}
