import test from "node:test";
import assert from "node:assert/strict";
import { evaluateBacklogBudget, parseBoundedInteger } from "../lib/backlog-refresh-control.mjs";

const now = Date.parse("2026-08-10T10:00:00.000Z");

function limits(coreRemaining = 5000, searchRemaining = 30) {
  return {
    resources: {
      core: { remaining: coreRemaining, limit: 5000, reset: Math.floor(now / 1000) + 3600 },
      search: { remaining: searchRemaining, limit: 30, reset: Math.floor(now / 1000) + 60 }
    }
  };
}

test("allows a collection while preserving configured reserves", () => {
  const result = evaluateBacklogBudget(limits(), { now });
  assert.equal(result.allowed, true);
  assert.equal(result.budget.core.required, 1150);
  assert.equal(result.budget.search.required, 6);
});

test("defers until the latest exhausted resource reset plus grace", () => {
  const result = evaluateBacklogBudget(limits(1000, 4), { now });
  assert.equal(result.allowed, false);
  assert.equal(result.deferUntil, now + 3_630_000);
  assert.match(result.reason, /core 1000\/1150 required/);
  assert.match(result.reason, /search 4\/6 required/);
});

test("validates bounded scheduler settings", () => {
  assert.equal(parseBoundedInteger("900", 300, { name: "INTERVAL", minimum: 300, maximum: 1000 }), 900);
  assert.throws(() => parseBoundedInteger("60", 300, { name: "INTERVAL", minimum: 300, maximum: 1000 }), /between 300 and 1000/);
});
