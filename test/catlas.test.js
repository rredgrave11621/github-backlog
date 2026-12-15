import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { answerCatlasQuestion, classifyCatlasQuestion } from "../lib/catlas.js";
import { normalizeOrganization } from "../lib/organization-registry.js";

const snapshot = {
  org: "example-org", generatedAt: "2026-12-15T02:00:00Z", summary: { neglectScore: 120 }, people: []
};
const timeZone = "Asia/Ho_Chi_Minh";
const ask = (intent, options = {}) => answerCatlasQuestion({ intent, snapshot, timeZone, loadObservations: async () => [], ...options });
const observation = (generatedAt, neglectScore) => ({ generatedAt, summary: { neglectScore } });

test("Catlas recognizes the three suggestions and refuses an unrelated question", async () => {
  assert.equal(classifyCatlasQuestion("What changed since yesterday?"), "yesterday");
  assert.equal(classifyCatlasQuestion("Compare with the last snapshot: what changed?"), "changes");
  assert.equal(classifyCatlasQuestion("What needs attention?"), "priority");
  assert.equal(classifyCatlasQuestion("What’s the seven-day outlook?"), "outlook");
  assert.equal((await ask(classifyCatlasQuestion("Can you send an email?"))).status, "unsupported");
  assert.equal((await ask("priority", { snapshot: null })).status, "insufficient");
});

test("Catlas ranks accountable actions by severity then points, and only links organization work", async () => {
  const item = (number, level, score, url) => ({ number, title: `Item ${number}`, level, score, age: 100, repository: "example-org/repo", url });
  const result = await ask("priority", { snapshot: { ...snapshot, people: [{ login: "person", items: [
    item(1, "crit", 500), item(2, "nuke", 30, "https://github.com/other-org/repo/issues/2"),
    item(3, "nuke", 40, "https://github.com/example-org/repo/pull/3?payload=hidden"),
    item(4, "warn", 1000)
  ] }] } });
  assert.match(result.text, /2 NUKE and 1 CRIT actions/);
  assert.deepEqual(result.items.map(({ title }) => title), ["Item 3", "Item 2", "Item 1"]);
  assert.equal(result.items[0].url, "https://github.com/example-org/repo/pull/3");
  assert.equal(result.items[1].url, null);
});

test("yesterday uses the latest observation on the preceding local date without inventing missing data", async () => {
  const loadObservations = async () => [
    observation("2026-12-14T17:20:00Z", 110), // 00:20 on the 15th; not yesterday.
    observation("2026-12-14T14:20:00Z", 140),
    observation("2026-12-14T09:54:00Z", 50)
  ];
  const result = await ask("yesterday", { loadObservations });
  assert.equal(result.comparedAt, "2026-12-14T14:20:00Z");
  assert.match(result.text, /140 to 120 \(-20 pts\)/);
  assert.equal((await ask("yesterday")).status, "insufficient");
});

test("uses the existing forecast and excludes observations later than the source snapshot", async () => {
  const result = await ask("outlook", { loadObservations: async () => [
    observation("2026-12-13T02:00:00Z", 100),
    observation("2026-12-14T02:00:00Z", 110),
    observation("2026-12-15T03:00:00Z", 900)
  ] });
  assert.match(result.text, /190 neglect points \(\+70 pts from 120\)/);
  assert.equal((await ask("outlook")).status, "insufficient");
});

test("previous snapshot comparison uses stored deltas and requires an earlier snapshot", async () => {
  assert.equal((await ask("changes")).status, "insufficient");
  const result = await ask("changes", { snapshot: { ...snapshot, trend: {
    status: "compared", previousGeneratedAt: "2026-12-15T01:00:00Z", scoreDelta: 20,
    newWorkItems: 4, resolvedWorkItems: 1, escalatedWorkItems: 2
  } } });
  assert.match(result.text, /100 to 120 \(\+20 pts\)/);
  assert.match(result.text, /4 work items entered the backlog, 1 left, and 2 moved/);
});

test("Catlas allows guests, requires an explicit organization, and stays scoped to it", async () => {
  const server = await readFile(new URL("../server.js", import.meta.url), "utf8");
  const source = server.slice(server.indexOf('  if (url.pathname === "/api/catlas")'), server.indexOf('  if (url.pathname === "/api/snapshot/latest")'));
  const calls = [];
  const json = (_, code, payload) => ({ code, payload });
  const call = runInNewContext(`let catlasBusy = false; (async (request, response) => { const url = { pathname: "/api/catlas" }; ${source} })`, {
    json, normalizeOrganization, classifyCatlasQuestion, answerCatlasQuestion, catlasQuestionLimit: 240,
    readJsonBody: async (request) => request.body,
    isOrganizationRemoved: async (org) => org === "removed",
    dataDirectory: "/unused",
    loadLatestSnapshot: async ({ org }) => { calls.push(org); return snapshot; },
    loadDeliveryScheduleFromMariaDb: async () => ({ timezone: timeZone }),
    mariaDbConfigured: () => true,
    loadBacklogSummaryHistoryFromMariaDb: async ({ org }) => { calls.push(org); return []; }
  });
  const request = { method: "POST", headers: { "content-type": "application/json" }, body: { org: "EXAMPLE-org", question: "What’s the seven-day outlook?" } };
  assert.equal((await call({ ...request, body: { question: request.body.question } }, {})).code, 400);
  assert.equal((await call({ ...request, body: { ...request.body, org: "removed" } }, {})).code, 404);
  assert.equal(calls.length, 0);
  assert.equal((await call(request, {})).code, 200);
  assert.deepEqual(calls, ["example-org", "example-org"]);
});
