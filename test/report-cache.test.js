import test from "node:test";
import assert from "node:assert/strict";
import {
  readReportCache,
  REPORT_CACHE_KEY,
  sameReport,
  writeReportCache
} from "../public/js/core/report-cache.js";

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key)
  };
}

const snapshot = {
  org: "example", generatedAt: "2026-10-08T02:00:00.000Z",
  people: [], repositories: [], summary: { totalActions: 0 }
};
const testHealth = {
  org: "example", generatedAt: "2026-10-08T02:05:00.000Z",
  repositories: [], summary: { repositories: 0 }
};

test("stores and restores one versioned report bundle with validators", () => {
  const storage = memoryStorage();
  assert.equal(writeReportCache(storage, {
    snapshot, testHealth, etags: { snapshot: '"snapshot-1"', testHealth: '"tests-1"' }, now: 1_000
  }), true);
  const cached = readReportCache(storage, { org: "example", now: 2_000, maximumAgeMs: 10_000 });
  assert.equal(cached.snapshot.generatedAt, snapshot.generatedAt);
  assert.equal(cached.testHealth.generatedAt, testHealth.generatedAt);
  assert.deepEqual(cached.etags, { snapshot: '"snapshot-1"', testHealth: '"tests-1"' });
});

test("rejects expired, cross-organization, malformed, and future cache entries", () => {
  const storage = memoryStorage();
  writeReportCache(storage, { snapshot, testHealth, now: 1_000 });
  assert.equal(readReportCache(storage, { org: "other", now: 2_000 }), null);
  assert.equal(readReportCache(storage, { org: "example", now: 20_000, maximumAgeMs: 5_000 }), null);
  assert.equal(readReportCache(storage, { org: "example", now: -100_000 }), null);
  storage.setItem(REPORT_CACHE_KEY, "not-json");
  assert.equal(readReportCache(storage), null);
});

test("compares report identity without reacting to loader metadata", () => {
  assert.equal(sameReport(snapshot, { ...snapshot, snapshot: { loadedAt: "later" } }), true);
  assert.equal(sameReport(snapshot, { ...snapshot, generatedAt: "2026-10-08T03:00:00.000Z" }), false);
  assert.equal(sameReport(snapshot, { ...snapshot, org: "other" }), false);
  assert.equal(sameReport(snapshot, { ...snapshot, teamPreferencesUpdatedAt: "2026-10-08T03:00:00.000Z" }), false);
});

test("rejects v1 bundles that can contain old generated briefs and validators", () => {
  const storage = memoryStorage();
  storage.setItem(REPORT_CACHE_KEY, JSON.stringify({ version: 1, savedAt: 1_000, snapshot }));
  assert.equal(readReportCache(storage, { now: 2_000 }), null);
});

test("fails closed when browser storage rejects a quota write", () => {
  const storage = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
  assert.equal(writeReportCache(storage, { snapshot }), false);
});
