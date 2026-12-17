// Browser storage for the latest dashboard reports and their ETags.
export const REPORT_CACHE_KEY = "backlog-atlas-report-cache-v1";
export const REPORT_CACHE_VERSION = 2;
export const REPORT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function validReport(report, org = "") {
  if (!report || typeof report !== "object" || !report.org || Number.isNaN(Date.parse(report.generatedAt))) return false;
  return !org || String(report.org).toLowerCase() === String(org).toLowerCase();
}

export function sameReport(left, right) {
  return Boolean(left && right
    && String(left.org || "").toLowerCase() === String(right.org || "").toLowerCase()
    && left.generatedAt === right.generatedAt
    && (left.teamPreferencesUpdatedAt || null) === (right.teamPreferencesUpdatedAt || null));
}

export function readReportCache(storage, {
  org = "", now = Date.now(), maximumAgeMs = REPORT_CACHE_MAX_AGE_MS
} = {}) {
  if (!storage) return null;
  try {
    const value = JSON.parse(storage.getItem(REPORT_CACHE_KEY) || "null");
    if (value?.version !== REPORT_CACHE_VERSION || !Number.isFinite(value.savedAt)) return null;
    if (now - value.savedAt > maximumAgeMs || now < value.savedAt - 60_000) return null;
    if (!validReport(value.snapshot, org)) return null;
    const testHealth = validReport(value.testHealth, value.snapshot.org) ? value.testHealth : null;
    return {
      org: value.snapshot.org,
      savedAt: value.savedAt,
      snapshot: value.snapshot,
      testHealth,
      etags: {
        snapshot: typeof value.etags?.snapshot === "string" ? value.etags.snapshot : null,
        testHealth: typeof value.etags?.testHealth === "string" ? value.etags.testHealth : null
      }
    };
  } catch {
    return null;
  }
}

export function writeReportCache(storage, {
  snapshot, testHealth = null, etags = {}, now = Date.now()
}) {
  if (!storage || !validReport(snapshot)) return false;
  try {
    storage.setItem(REPORT_CACHE_KEY, JSON.stringify({
      version: REPORT_CACHE_VERSION,
      savedAt: now,
      snapshot,
      testHealth: validReport(testHealth, snapshot.org) ? testHealth : null,
      etags: {
        snapshot: typeof etags.snapshot === "string" ? etags.snapshot : null,
        testHealth: typeof etags.testHealth === "string" ? etags.testHealth : null
      }
    }));
    return true;
  } catch {
    return false;
  }
}
