import { deliveryDays, validateDeliverySchedule } from "./delivery-schedule.mjs";

export const globalReminderIntervalMinutes = 60;
export const priorityIntervals = Object.freeze({ crit: 120, nuke: 60 });
export const warnDigestDayOffsets = Object.freeze([2, 5]);
export const reminderWorkWindow = Object.freeze({
  weekdays: Object.freeze(["monday", "tuesday", "wednesday", "thursday", "friday"]),
  start: "08:00",
  end: "17:30"
});

function hash32(value) {
  let hash = 0x811c9dc5;
  for (const character of String(value)) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function localDateParts(referenceTime, timezone) {
  return Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(referenceTime).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

function safeOrg(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

function minutesSince(value, referenceTime) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.max(0, (referenceTime.getTime() - parsed) / 60_000) : null;
}

export function isReminderWorkWindow(schedule, referenceTime = new Date()) {
  const value = validateDeliverySchedule(schedule);
  const parts = localDateParts(referenceTime, value.timezone);
  const weekday = String(parts.weekday || "").toLowerCase();
  const localTime = `${parts.hour}:${parts.minute}`;
  return reminderWorkWindow.weekdays.includes(weekday)
    && localTime >= reminderWorkWindow.start
    && localTime < reminderWorkWindow.end;
}

export function duePriorityReminder({ org, schedule, referenceTime = new Date() }) {
  const value = validateDeliverySchedule(schedule);
  if (!value.priorityRemindersEnabled || !isReminderWorkWindow(value, referenceTime)) return null;
  const bucketMs = globalReminderIntervalMinutes * 60_000;
  const bucket = Math.floor(referenceTime.getTime() / bucketMs);
  const bucketStart = new Date(bucket * bucketMs);
  const keyOrg = safeOrg(org);
  return {
    index: bucket,
    scheduledFor: bucketStart.toISOString(),
    deliveryKey: `priority-reminder:${keyOrg}:${bucket}`,
    threadKey: `backlog-priority-${keyOrg}-${bucket}`.slice(0, 128)
  };
}

export function dueWarnDigest({ org, schedule, referenceTime = new Date() }) {
  const value = validateDeliverySchedule(schedule);
  if (!value.priorityRemindersEnabled || !isReminderWorkWindow(value, referenceTime)) return null;
  const parts = localDateParts(referenceTime, value.timezone);
  const weekday = String(parts.weekday || "").toLowerCase();
  const baseDay = deliveryDays.indexOf(value.day);
  const currentDay = deliveryDays.indexOf(weekday);
  const offset = (currentDay - baseDay + deliveryDays.length) % deliveryDays.length;
  const digestIndex = warnDigestDayOffsets.indexOf(offset);
  const localTime = `${parts.hour}:${parts.minute}`;
  if (digestIndex < 0 || localTime < value.time) return null;
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  const keyOrg = safeOrg(org);
  return {
    index: digestIndex,
    localDate,
    scheduledFor: `${localDate} ${value.time} ${value.timezone}`,
    deliveryKey: `warn-digest:${keyOrg}:${localDate}`,
    threadKey: `backlog-warn-${keyOrg}-${localDate}`.slice(0, 128)
  };
}

function eligiblePerson(person) {
  const id = String(person?.id || "");
  const login = String(person?.login || id);
  return !["unassigned", "unknown", "unowned-pr"].includes(id)
    && !id.startsWith("team-")
    && !/coderabbit|qodo|\[bot\]/i.test(`${id} ${login}`);
}

export function priorityActionKey(candidate) {
  return [
    candidate.person.login || candidate.person.id,
    candidate.item.repository,
    candidate.item.kind,
    candidate.item.number
  ].join(":");
}

export function findPriorityAction(backlog, actionKey) {
  return candidatesFor(backlog, new Set(["crit", "nuke"]))
    .find((candidate) => priorityActionKey(candidate) === actionKey) || null;
}

function candidatesFor(backlog, levels) {
  return (backlog?.people || []).filter(eligiblePerson).flatMap((person) =>
    (person.items || []).filter((item) => levels.has(item.level)).map((item) => ({ person, item }))
  );
}

export function warnDigestItems(backlog, maximumItems = 12) {
  return candidatesFor(backlog, new Set(["warn"]))
    .sort((left, right) => Number(right.item.score || 0) - Number(left.item.score || 0)
      || Number(right.item.age || 0) - Number(left.item.age || 0)
      || priorityActionKey(left).localeCompare(priorityActionKey(right)))
    .slice(0, Math.max(1, Number(maximumItems) || 12));
}

export function selectPriorityReminder(backlog, {
  history = { actions: {}, people: {}, latestSentAt: null, snoozedActions: {} },
  referenceTime = new Date(),
  seed = "priority"
} = {}) {
  const globalElapsed = minutesSince(history.latestSentAt, referenceTime);
  if (globalElapsed !== null && globalElapsed < globalReminderIntervalMinutes) return null;

  const candidates = candidatesFor(backlog, new Set(["crit", "nuke"])).flatMap((candidate) => {
    const actionKey = priorityActionKey(candidate);
    const snoozedUntil = Date.parse(history.snoozedActions?.[actionKey]);
    if (Number.isFinite(snoozedUntil) && snoozedUntil > referenceTime.getTime()) return [];
    const targetInterval = priorityIntervals[candidate.item.level];
    const elapsed = minutesSince(history.actions?.[actionKey], referenceTime);
    if (elapsed !== null && elapsed < targetInterval) return [];
    const dueRatio = elapsed === null ? 1 : Math.max(1, elapsed / targetInterval);
    const threshold = candidate.item.level === "nuke" ? 90 : 30;
    const daysBeyondThreshold = Math.max(0, Number(candidate.item.age || 0) - threshold);
    const ageBoost = 1 + Math.min(1, daysBeyondThreshold / threshold);
    const scoreFactor = 1 + Math.max(0, Number(candidate.item.score || 0)) / 60;
    const login = String(candidate.person.login || candidate.person.id).toLowerCase();
    const recentPersonReminders = Math.max(0, Number(history.people?.[login] || 0));
    const fairness = 1 / (1 + recentPersonReminders);
    const priority = dueRatio * scoreFactor * ageBoost * fairness;
    return [{
      ...candidate,
      actionKey,
      evaluation: {
        targetInterval,
        elapsedMinutes: elapsed,
        dueRatio,
        ageBoost,
        scoreFactor,
        fairness,
        recentPersonReminders,
        priority
      },
      tieBreaker: hash32(`${seed}:${actionKey}`)
    }];
  });

  return candidates.sort((left, right) => right.evaluation.priority - left.evaluation.priority
    || left.tieBreaker - right.tieBreaker
    || left.actionKey.localeCompare(right.actionKey))[0] || null;
}
