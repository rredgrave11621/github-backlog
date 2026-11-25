import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildMonthlyBacklogCalendar, severityActionCounts } from "../lib/backlog-calendar.mjs";

test("monthly backlog calendar keeps the latest daily observation in the selected timezone", () => {
  const calendar = buildMonthlyBacklogCalendar([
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

test("severity counts derive WARN deterministically from all accountability actions", () => {
  assert.deepEqual(severityActionCounts({
    totalActions: 23,
    newActions: 5,
    criticalActions: 7,
    nukeActions: 3,
    neglectScore: 440
  }), { new: 5, warn: 8, crit: 7, nuke: 3, total: 23, score: 440 });
});

test("neglect report exposes a month grid and daily severity datapoints", async () => {
  const [html, script, styles, server] = await Promise.all([
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/app.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/styles.css", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../server.mjs", import.meta.url)), "utf8")
  ]);

  assert.match(html, /id="calendarHeatmapDays"/);
  assert.match(html, /id="calendarPreviousMonth"/);
  assert.match(html, /id="calendarNextMonth"/);
  assert.match(script, /function renderBacklogCalendar\(\)/);
  assert.match(script, /calendarSeverities = \["new", "warn", "crit", "nuke"\]/);
  assert.match(script, /data-calendar-severity/);
  assert.match(styles, /\.calendar-matrix \{ --calendar-days: 31;/);
  assert.match(styles, /\.matrix-cell\.heat-6/);
  assert.match(server, /url\.pathname === "\/api\/snapshot\/calendar"/);
});
