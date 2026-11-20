import test from "node:test";
import assert from "node:assert/strict";
import {
  duePriorityReminder,
  dueWarnDigest,
  findPriorityAction,
  isReminderWorkWindow,
  priorityActionKey,
  priorityIntervals,
  selectPriorityReminder,
  warnDigestItems
} from "../lib/priority-reminders.mjs";

const schedule = {
  day: "monday",
  time: "09:00",
  timezone: "UTC",
  deliveryArmed: false,
  priorityRemindersEnabled: true
};

const item = (level, number, overrides = {}) => ({
  level,
  number,
  repository: "example/api",
  kind: "pull_request",
  age: level === "nuke" ? 120 : level === "crit" ? 40 : 10,
  score: level === "nuke" ? 60 : level === "crit" ? 25 : 8,
  ...overrides
});

test("creates one deterministic global slot per hour only inside the work window", () => {
  const first = duePriorityReminder({ org: "example", schedule, referenceTime: new Date("2026-08-24T08:04:00Z") });
  const sameBucket = duePriorityReminder({ org: "example", schedule, referenceTime: new Date("2026-08-24T08:59:59Z") });
  const nextBucket = duePriorityReminder({ org: "example", schedule, referenceTime: new Date("2026-08-24T09:00:00Z") });
  assert.ok(first);
  assert.equal(first.deliveryKey, sameBucket.deliveryKey);
  assert.notEqual(first.deliveryKey, nextBucket.deliveryKey);
  assert.equal(duePriorityReminder({ org: "example", schedule, referenceTime: new Date("2026-08-23T10:00:00Z") }), null);
  assert.equal(duePriorityReminder({ org: "example", schedule: { ...schedule, priorityRemindersEnabled: false } }), null);
});

test("uses Monday-Friday 08:00-17:30 in the configured timezone", () => {
  const hcm = { ...schedule, timezone: "Asia/Ho_Chi_Minh" };
  assert.equal(isReminderWorkWindow(hcm, new Date("2026-08-24T00:59:59Z")), false);
  assert.equal(isReminderWorkWindow(hcm, new Date("2026-08-24T01:00:00Z")), true);
  assert.equal(isReminderWorkWindow(hcm, new Date("2026-08-24T10:29:59Z")), true);
  assert.equal(isReminderWorkWindow(hcm, new Date("2026-08-24T10:30:00Z")), false);
  assert.equal(isReminderWorkWindow(hcm, new Date("2026-08-23T03:00:00Z")), false);
});

test("schedules WARN digests only when their configured day falls inside the work window", () => {
  assert.ok(dueWarnDigest({ org: "example", schedule, referenceTime: new Date("2026-08-26T09:05:00Z") }));
  assert.equal(dueWarnDigest({ org: "example", schedule, referenceTime: new Date("2026-08-29T09:05:00Z") }), null);
  assert.equal(dueWarnDigest({ org: "example", schedule, referenceTime: new Date("2026-08-26T08:59:00Z") }), null);
  assert.equal(dueWarnDigest({ org: "example", schedule, referenceTime: new Date("2026-08-27T09:05:00Z") }), null);
});

test("uses 120-minute CRIT and 60-minute NUKE same-item eligibility", () => {
  const backlog = { people: [{ id: "alice", login: "alice", items: [item("crit", 2), item("nuke", 3)] }] };
  const nukeCandidate = { person: backlog.people[0], item: backlog.people[0].items[1] };
  const now = new Date("2026-09-04T10:00:00Z");
  const selected = selectPriorityReminder(backlog, {
    referenceTime: now,
    history: {
      latestSentAt: "2026-09-04T09:00:00Z",
      actions: {
        [priorityActionKey(nukeCandidate)]: "2026-09-04T09:30:00Z"
      },
      people: {}
    }
  });
  assert.equal(selected.item.level, "crit");
  assert.equal(selected.evaluation.targetInterval, priorityIntervals.crit);
  assert.deepEqual(priorityIntervals, { crit: 120, nuke: 60 });
});

test("blocks the whole queue until the global sixty-minute interval has elapsed", () => {
  const backlog = { people: [{ id: "alice", login: "alice", items: [item("nuke", 3)] }] };
  const selected = selectPriorityReminder(backlog, {
    referenceTime: new Date("2026-09-04T10:00:00Z"),
    history: { latestSentAt: "2026-09-04T09:01:00Z", actions: {}, people: {} }
  });
  assert.equal(selected, null);
});

test("skips an acknowledged action until its 24-hour snooze expires", () => {
  const backlog = { people: [{ id: "alice", login: "alice", items: [item("nuke", 3)] }] };
  const candidate = { person: backlog.people[0], item: backlog.people[0].items[0] };
  const actionKey = priorityActionKey(candidate);
  assert.equal(selectPriorityReminder(backlog, {
    referenceTime: new Date("2026-09-04T12:00:00Z"),
    history: { latestSentAt: null, actions: {}, people: {}, snoozedActions: { [actionKey]: "2026-09-05T11:59:59Z" } }
  }), null);
  assert.equal(selectPriorityReminder(backlog, {
    referenceTime: new Date("2026-09-05T12:00:00Z"),
    history: { latestSentAt: null, actions: {}, people: {}, snoozedActions: { [actionKey]: "2026-09-05T11:59:59Z" } }
  }).actionKey, actionKey);
});

test("finds an expired acknowledgement only while its exact action remains priority", () => {
  const backlog = { people: [{ id: "alice", login: "alice", items: [item("nuke", 3), item("warn", 4)] }] };
  const nuke = { person: backlog.people[0], item: backlog.people[0].items[0] };
  const warn = { person: backlog.people[0], item: backlog.people[0].items[1] };
  assert.equal(findPriorityAction(backlog, priorityActionKey(nuke))?.item.number, 3);
  assert.equal(findPriorityAction(backlog, priorityActionKey(warn)), null);
  assert.equal(findPriorityAction(backlog, "alice:example/api:issue:999"), null);
});

test("priority combines due ratio, item score, age pressure, and recent-person fairness", () => {
  const backlog = { people: [
    { id: "alice", login: "alice", items: [item("nuke", 1)] },
    { id: "bob", login: "bob", items: [item("nuke", 2)] }
  ] };
  const selected = selectPriorityReminder(backlog, {
    seed: "stable-slot",
    referenceTime: new Date("2026-09-04T01:00:00Z"),
    history: { latestSentAt: null, actions: {}, people: { alice: 4, bob: 0 } }
  });
  assert.equal(selected.person.login, "bob");
  assert.equal(selected.evaluation.fairness, 1);
  assert.equal(selectPriorityReminder(backlog, {
    seed: "stable-slot",
    referenceTime: new Date("2026-09-04T01:00:00Z"),
    history: { latestSentAt: null, actions: {}, people: { alice: 4, bob: 0 } }
  }).actionKey, selected.actionKey);
});

test("WARN digest contains only human WARN actions in deterministic priority order", () => {
  const backlog = { people: [
    { id: "alice", login: "alice", items: [item("new", 1), item("warn", 2, { score: 8 }), item("crit", 3)] },
    { id: "bob", login: "bob", items: [item("warn", 4, { score: 14, age: 20 })] },
    { id: "unassigned", login: "unassigned", items: [item("warn", 5, { score: 99 })] }
  ] };
  const selected = warnDigestItems(backlog);
  assert.deepEqual(selected.map((candidate) => candidate.item.number), [4, 2]);
});
