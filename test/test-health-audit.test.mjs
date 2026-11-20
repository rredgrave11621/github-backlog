import test from "node:test";
import assert from "node:assert/strict";
import {
  dailyAuditSlot,
  defaultTestHealthAuditSchedule,
  validateTestHealthAuditSchedule
} from "../lib/repository-audit-schedule.mjs";

test("test-health audit schedule validates time and IANA timezone", () => {
  const schedule = validateTestHealthAuditSchedule({ enabled: true, time: "03:15", timezone: "Asia/Ho_Chi_Minh" });
  assert.equal(schedule.enabled, true);
  assert.equal(schedule.time, "03:15");
  assert.throws(() => validateTestHealthAuditSchedule({ time: "25:00", timezone: "UTC" }), /valid daily audit time/);
  assert.throws(() => validateTestHealthAuditSchedule({ time: "03:15", timezone: "Moon/Base" }), /valid IANA timezone/);
  assert.equal(defaultTestHealthAuditSchedule.enabled, false);
});

test("daily audit becomes due once local time reaches its configured slot", () => {
  const schedule = { enabled: true, time: "09:30", timezone: "Asia/Ho_Chi_Minh" };
  assert.equal(dailyAuditSlot(schedule, new Date("2026-11-12T02:29:00Z")), null);
  assert.deepEqual(dailyAuditSlot(schedule, new Date("2026-11-12T02:30:00Z")), {
    localDate: "2026-11-12",
    localTime: "09:30",
    scheduledFor: "2026-11-12 09:30 Asia/Ho_Chi_Minh"
  });
  assert.equal(dailyAuditSlot({ ...schedule, enabled: false }, new Date("2026-11-12T03:00:00Z")), null);
});
