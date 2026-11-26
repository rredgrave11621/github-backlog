import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildMonthlyPersonHistory, personHistoryQueryWindow } from "../lib/person-history.mjs";

test("personal history keeps the latest observation per local day and forecasts deterministically", () => {
  const observations = [
    { generatedAt: "2026-11-01T01:00:00Z", summary: { neglectScore: 90, totalActions: 4, warnActions: 2, criticalActions: 1, nukeActions: 1 } },
    { generatedAt: "2026-11-01T12:00:00Z", summary: { neglectScore: 100, totalActions: 5, warnActions: 2, criticalActions: 2, nukeActions: 1 } },
    { generatedAt: "2026-11-02T12:00:00Z", summary: { neglectScore: 110, totalActions: 5, warnActions: 2, criticalActions: 2, nukeActions: 1 } },
    { generatedAt: "2026-11-03T12:00:00Z", summary: { neglectScore: 120, totalActions: 6, warnActions: 3, criticalActions: 2, nukeActions: 1 } }
  ];
  const result = buildMonthlyPersonHistory(observations, { month: "2026-11", timeZone: "UTC" });
  assert.equal(result.days[0].score, 100);
  assert.equal(result.days[0].total, 5);
  assert.equal(result.observedDays, 3);
  assert.equal(result.forecast.available, true);
  assert.equal(result.forecast.direction, "increase");
  assert.equal(result.forecast.slopePerDay, 10);
  assert.equal(result.forecast.projectedScore, 190);
});

test("personal forecast waits for enough observed days", () => {
  const result = buildMonthlyPersonHistory([
    { generatedAt: "2026-11-01T01:00:00Z", summary: { neglectScore: 10 } },
    { generatedAt: "2026-11-02T01:00:00Z", summary: { neglectScore: 20 } }
  ], { month: "2026-11", timeZone: "UTC" });
  assert.deepEqual(result.forecast, {
    available: false,
    reason: "At least 3 observed days are required.",
    sampleDays: 2
  });
});

test("personal history query includes forecast lookback before the selected month", () => {
  const window = personHistoryQueryWindow("2026-11");
  assert.equal(window.since.toISOString(), "2026-10-11T00:00:00.000Z");
  assert.equal(window.until.toISOString(), "2026-12-03T00:00:00.000Z");
});

test("server exposes deterministic person history without an LLM", async () => {
  const server = await readFile(fileURLToPath(new URL("../server.mjs", import.meta.url)), "utf8");
  assert.match(server, /url\.pathname === "\/api\/snapshot\/person-history"/);
  assert.match(server, /loadPersonBacklogHistoryFromMariaDb/);
  assert.match(server, /buildMonthlyPersonHistory/);
  assert.doesNotMatch(server, /person-history[\s\S]{0,800}summarizePeople/);
});
