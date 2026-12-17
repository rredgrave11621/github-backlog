import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildBacklogCalendar, buildMonthlyBacklogCalendar, calendarQueryWindow } from "../lib/backlog-calendar.js";

test("monthly backlog calendar keeps the latest daily observation in the selected timezone", async () => {
  const calendar = await buildMonthlyBacklogCalendar([
    {
      generatedAt: "2026-11-03T01:00:00.000Z",
      summary: { totalActions: 10, newActions: 2, criticalActions: 3, nukeActions: 1, neglectScore: 100 }
    },
    {
      generatedAt: "2026-11-03T16:30:00.000Z",
      summary: { totalActions: 14, newActions: 4, criticalActions: 4, nukeActions: 2, neglectScore: 180 }
    },
    {
      generatedAt: "2026-11-30T18:00:00.000Z",
      summary: { totalActions: 20, newActions: 5, criticalActions: 6, nukeActions: 3, neglectScore: 260 }
    }
  ], { month: "2026-11", timeZone: "Asia/Ho_Chi_Minh" });

  assert.equal(calendar.days.length, 30);
  assert.equal(calendar.observedDays, 1);
  assert.deepEqual(calendar.days[2], {
    date: "2026-11-03",
    observed: true,
    generatedAt: "2026-11-03T16:30:00.000Z",
    new: 4,
    warn: 4,
    crit: 4,
    nuke: 2,
    total: 14,
    score: 180
  });
  assert.equal(calendar.days[29].observed, false);
});

test("organization calendar forecasts from daily score history including month lookback", async () => {
  const calendar = await buildMonthlyBacklogCalendar([
    { generatedAt: "2026-10-30T12:00:00Z", summary: { totalActions: 4, neglectScore: 100 } },
    { generatedAt: "2026-10-31T12:00:00Z", summary: { totalActions: 4, neglectScore: 110 } },
    { generatedAt: "2026-11-01T12:00:00Z", summary: { totalActions: 5, neglectScore: 120 } }
  ], { month: "2026-11", timeZone: "UTC" });

  assert.equal(calendar.observedDays, 1);
  assert.equal(calendar.forecast.available, true);
  assert.equal(calendar.forecast.slopePerDay, 10);
  assert.equal(calendar.forecast.projectedScore, 190);
  assert.equal(calendar.forecast.direction, "increase");
});

test("quarterly backlog calendar aggregates observed days into weekly daily averages", async () => {
  const calendar = await buildBacklogCalendar([
    { generatedAt: "2026-01-05T12:00:00Z", summary: { totalActions: 10, newActions: 2, criticalActions: 2, nukeActions: 2, neglectScore: 100 } },
    { generatedAt: "2026-01-06T12:00:00Z", summary: { totalActions: 20, newActions: 4, criticalActions: 4, nukeActions: 4, neglectScore: 200 } }
  ], { month: "2026-02", timeZone: "UTC", view: "quarterly" });

  assert.equal(calendar.view, "quarterly");
  assert.equal(calendar.period.startDate, "2026-01-01");
  assert.equal(calendar.period.endDate, "2026-03-31");
  assert.equal(calendar.days.length, 90);
  const week = calendar.weeks.find((entry) => entry.startDate === "2026-01-05");
  assert.equal(week.observedDays, 2);
  assert.equal(week.total, 15);
  assert.equal(week.new, 3);
  assert.equal(week.score, 150);
});

test("yearly backlog calendar exposes every day and requests the full annual query window", async () => {
  const calendar = await buildBacklogCalendar([], { month: "2026-11", timeZone: "UTC", view: "yearly" });
  const window = calendarQueryWindow("2026-11", "yearly");

  assert.equal(calendar.view, "yearly");
  assert.equal(calendar.period.startDate, "2026-01-01");
  assert.equal(calendar.period.endDate, "2026-12-31");
  assert.equal(calendar.days.length, 365);
  assert.equal(window.since.toISOString(), "2025-12-11T00:00:00.000Z");
  assert.equal(window.until.toISOString(), "2027-01-03T00:00:00.000Z");
});

test("history batches larger than a command-line argument travel over stdin", async () => {
  const row = {
    generatedAt: "2026-11-01T12:00:00Z",
    summary: { totalActions: 1, neglectScore: 8 }
  };
  const result = await buildMonthlyBacklogCalendar(Array(5_000).fill(row), {
    month: "2026-11", timeZone: "UTC"
  });
  assert.equal(result.observedDays, 1);
  assert.equal(result.days[0].score, 8);
});

test("neglect report exposes a month grid and daily severity datapoints", async () => {
  const [html, script, calendar, styles, server] = await Promise.all([
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/js/app.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/js/features/backlog/calendar.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/styles.css", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../server.js", import.meta.url)), "utf8")
  ]);

  assert.match(html, /id="calendarHeatmapDays"/);
  assert.match(html, /id="calendarPreviousMonth"/);
  assert.match(html, /id="calendarNextMonth"/);
  assert.match(html, /data-calendar-view="monthly"/);
  assert.match(html, /data-calendar-view="quarterly"/);
  assert.match(html, /data-calendar-view="yearly"/);
  assert.match(html, /id="orgScoreForecast"/);
  assert.match(html, /id="orgForecastScore"/);
  assert.match(script, /function renderBacklogCalendar\(\)/);
  assert.match(script, /function renderOrganizationForecast\(\)/);
  assert.match(calendar, /calendarSeverities = \["new", "warn", "crit", "nuke"\]/);
  assert.match(script, /data-calendar-severity/);
  assert.match(calendar, /function renderYearlyCalendar/);
  assert.match(styles, /\.calendar-matrix \{ --calendar-days: 31;/);
  assert.match(styles, /\.yearly-calendar-matrix/);
  assert.match(styles, /\.matrix-cell\.heat-6/);
  assert.match(server, /url\.pathname === "\/api\/snapshot\/calendar"/);
  assert.match(server, /buildBacklogCalendar\(observations, calendarRequest\)/);
});
