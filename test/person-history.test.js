import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildMonthlyPersonHistory, buildPersonHistory, personHistoryQueryWindow } from "../lib/person-history.js";

test("personal history keeps the latest observation per local day and forecasts deterministically", async () => {
  const observations = [
    { generatedAt: "2026-11-01T01:00:00Z", summary: { neglectScore: 90, totalActions: 4, warnActions: 2, criticalActions: 1, nukeActions: 1 } },
    { generatedAt: "2026-11-01T12:00:00Z", summary: { neglectScore: 100, totalActions: 5, warnActions: 2, criticalActions: 2, nukeActions: 1 } },
    { generatedAt: "2026-11-02T12:00:00Z", summary: { neglectScore: 110, totalActions: 5, warnActions: 2, criticalActions: 2, nukeActions: 1 } },
    { generatedAt: "2026-11-03T12:00:00Z", summary: { neglectScore: 120, totalActions: 6, warnActions: 3, criticalActions: 2, nukeActions: 1 } }
  ];
  const result = await buildMonthlyPersonHistory(observations, { month: "2026-11", timeZone: "UTC" });
  assert.equal(result.days[0].score, 100);
  assert.equal(result.days[0].total, 5);
  assert.equal(result.observedDays, 3);
  assert.equal(result.forecast.available, true);
  assert.equal(result.forecast.direction, "increase");
  assert.equal(result.forecast.slopePerDay, 10);
  assert.equal(result.forecast.projectedScore, 190);
});

test("personal forecast waits for enough observed days", async () => {
  const result = await buildMonthlyPersonHistory([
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

test("personal quarterly history aggregates saved daily values into weekly averages", async () => {
  const result = await buildPersonHistory([
    { generatedAt: "2026-01-05T12:00:00Z", summary: { neglectScore: 100, totalActions: 10, warnActions: 4, nukeActions: 2 } },
    { generatedAt: "2026-01-06T12:00:00Z", summary: { neglectScore: 200, totalActions: 20, warnActions: 8, nukeActions: 4 } }
  ], { month: "2026-02", timeZone: "UTC", view: "quarterly" });

  assert.equal(result.view, "quarterly");
  assert.equal(result.days.length, 90);
  assert.deepEqual(result.period, { startDate: "2026-01-01", endDate: "2026-03-31" });
  const week = result.weeks.find((entry) => entry.startDate === "2026-01-05");
  assert.equal(week.observedDays, 2);
  assert.equal(week.score, 150);
  assert.equal(week.total, 15);
  assert.equal(week.warn, 6);
});

test("personal yearly history returns a daily grid for the selected year", async () => {
  const result = await buildPersonHistory([], { month: "2026-11", timeZone: "UTC", view: "yearly" });
  const window = personHistoryQueryWindow("2026-11", "yearly");

  assert.equal(result.view, "yearly");
  assert.equal(result.days.length, 365);
  assert.deepEqual(result.period, { startDate: "2026-01-01", endDate: "2026-12-31" });
  assert.equal(window.since.toISOString(), "2025-12-11T00:00:00.000Z");
  assert.equal(window.until.toISOString(), "2027-01-03T00:00:00.000Z");
});

test("server exposes deterministic person history without an LLM", async () => {
  const [server, html, script] = await Promise.all([
    readFile(fileURLToPath(new URL("../server.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/js/app.js", import.meta.url)), "utf8")
  ]);
  assert.match(server, /url\.pathname === "\/api\/snapshot\/person-history"/);
  assert.match(server, /loadPersonBacklogHistoryFromMariaDb/);
  assert.match(server, /buildPersonHistory/);
  assert.doesNotMatch(server, /person-history[\s\S]{0,800}summarizePeople/);
  assert.match(html, /data-person-history-view="monthly"/);
  assert.match(html, /data-person-history-view="quarterly"/);
  assert.match(html, /data-person-history-view="yearly"/);
  assert.match(script, /function changePersonHistoryPeriod/);
});
