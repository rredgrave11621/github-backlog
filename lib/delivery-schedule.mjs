export const deliveryDays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
export const defaultDeliveryTimezone = "Asia/Ho_Chi_Minh";

export const defaultDeliverySchedule = Object.freeze({
  version: 1,
  day: "monday",
  time: "09:00",
  timezone: defaultDeliveryTimezone,
  deliveryArmed: false,
  priorityRemindersEnabled: false,
  updatedAt: null
});

export function validateDeliverySchedule(value) {
  if (!value || typeof value !== "object") throw new Error("Schedule must be an object.");
  const day = String(value.day || "").toLowerCase();
  const time = String(value.time || "");
  const requestedTimezone = String(value.timezone || defaultDeliveryTimezone).trim();
  if (!deliveryDays.includes(day)) throw new Error("Choose a valid delivery day.");
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("Choose a valid delivery time.");
  if (!requestedTimezone || requestedTimezone.length > 100) throw new Error("Choose a valid IANA timezone.");

  try {
    new Intl.DateTimeFormat("en", { timeZone: requestedTimezone });
  } catch {
    throw new Error("Choose a valid IANA timezone.");
  }

  return {
    version: 1,
    day,
    time,
    timezone: requestedTimezone,
    deliveryArmed: Boolean(value.deliveryArmed),
    priorityRemindersEnabled: Boolean(value.priorityRemindersEnabled),
    updatedAt: new Date().toISOString()
  };
}

export function scheduleSlot(schedule, referenceTime = new Date()) {
  const value = validateDeliverySchedule(schedule);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: value.timezone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(referenceTime).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const localDay = String(parts.weekday || "").toLowerCase();
  const localTime = `${parts.hour}:${parts.minute}`;
  if (!value.deliveryArmed || localDay !== value.day || localTime < value.time) return null;
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    localDate,
    localTime,
    scheduledFor: `${localDate} ${value.time} ${value.timezone}`
  };
}
