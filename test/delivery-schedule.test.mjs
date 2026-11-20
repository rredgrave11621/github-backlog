import test from "node:test";
import assert from "node:assert/strict";
import { defaultDeliverySchedule, scheduleSlot, validateDeliverySchedule } from "../lib/delivery-schedule.mjs";

test("accepts a weekly day and 24-hour clock value", () => {
  const schedule = validateDeliverySchedule({ day: "Friday", time: "17:45", timezone: "America/New_York" });
  assert.equal(schedule.day, "friday");
  assert.equal(schedule.time, "17:45");
  assert.equal(schedule.timezone, "America/New_York");
  assert.equal(schedule.deliveryArmed, false);
  assert.equal(schedule.priorityRemindersEnabled, false);
  assert.equal("reminderWindowStart" in schedule, false);
  assert.equal("reminderMinMinutes" in schedule, false);
});

test("keeps the existing Ho Chi Minh timezone when an older schedule has none", () => {
  assert.equal(validateDeliverySchedule({ day: "monday", time: "09:00" }).timezone, "Asia/Ho_Chi_Minh");
});

test("ships with the current Monday morning default", () => {
  assert.equal(defaultDeliverySchedule.day, "monday");
  assert.equal(defaultDeliverySchedule.time, "09:00");
});

test("rejects invalid days and clock values", () => {
  assert.throws(() => validateDeliverySchedule({ day: "someday", time: "09:00" }), /valid delivery day/);
  assert.throws(() => validateDeliverySchedule({ day: "monday", time: "25:99" }), /valid delivery time/);
  assert.throws(() => validateDeliverySchedule({ day: "monday", time: "09:00", timezone: "Mars/Olympus" }), /valid IANA timezone/);
});

test("returns one local weekly slot only after an armed schedule becomes due", () => {
  const schedule = { day: "monday", time: "09:00", deliveryArmed: true };
  assert.deepEqual(scheduleSlot(schedule, new Date("2026-08-24T02:05:00Z")), {
    localDate: "2026-08-24",
    localTime: "09:05",
    scheduledFor: "2026-08-24 09:00 Asia/Ho_Chi_Minh"
  });
  assert.equal(scheduleSlot(schedule, new Date("2026-08-24T01:59:00Z")), null);
  assert.equal(scheduleSlot({ ...schedule, deliveryArmed: false }, new Date("2026-08-24T02:05:00Z")), null);
});

test("evaluates the selected timezone instead of the server timezone", () => {
  const schedule = { day: "monday", time: "09:00", timezone: "America/New_York", deliveryArmed: true };
  assert.equal(scheduleSlot(schedule, new Date("2026-08-24T12:59:00Z")), null);
  assert.deepEqual(scheduleSlot(schedule, new Date("2026-08-24T13:05:00Z")), {
    localDate: "2026-08-24",
    localTime: "09:05",
    scheduledFor: "2026-08-24 09:00 America/New_York"
  });
});
