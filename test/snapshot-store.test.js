import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadLatestSnapshot, prepareSnapshot, validateSnapshot } from "../lib/snapshot-store.js";

function fixture(overrides = {}) {
  return {
    org: "example",
    generatedAt: "2026-07-31T00:00:00.000Z",
    repositories: [],
    people: [{
      id: "person",
      login: "person",
      name: "Person",
      avatarUrl: "",
      neglectScore: 8,
      items: [{
        kind: "issue",
        repository: "example/api",
        number: 1,
        title: "Stale item",
        age: 7,
        score: 8,
        level: "warn",
        ghost: false,
        repoPolicy: { tier: "standard" }
      }]
    }],
    summary: { totalActions: 1, neglectScore: 8, ghosts: 0, nuke: 0, zeroTolerance: 0 },
    collection: { failures: { interactions: [], reviewRequests: [] }, warnings: [] },
    ...overrides
  };
}

test("snapshot validation rejects incomplete data", () => {
  assert.throws(() => validateSnapshot({ org: "example" }), /Invalid backlog snapshot/);
  assert.throws(() => validateSnapshot(fixture({ people: {} })), /people must be an array/);
  assert.throws(() => validateSnapshot(fixture({ people: [{ id: 12, items: [] }] })), /people\[0\] is invalid/);
});

test("snapshot preparation marks the source and adds grounded summaries", () => {
  const prepared = prepareSnapshot(fixture(), "example.json");
  assert.equal(prepared.source, "snapshot");
  assert.equal(prepared.snapshot.fileName, "example.json");
  assert.equal(prepared.trend.status, "baseline");
  assert.match(prepared.people[0].summary.en, /example\/api#1/);
  assert.equal("vi" in prepared.people[0].summary, false);
});

test("legacy summaries are regenerated without changing the stored snapshot", () => {
  const original = fixture();
  const legacy = { en: "A previously generated brief.", vi: "Old translation", source: "openai", model: "old-model" };
  original.people[0].summary = legacy;
  const prepared = prepareSnapshot(original, "example.json");
  assert.equal(prepared.people[0].summary.source, "deterministic");
  assert.match(prepared.people[0].summary.en, /example\/api#1/);
  assert.deepEqual(Object.keys(prepared.people[0].summary).sort(), ["en", "source"]);
  assert.equal(original.people[0].summary, legacy);
});

test("latest valid snapshot can be selected by organization", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-test-"));
  await writeFile(join(directory, "other.json"), JSON.stringify(fixture({ org: "other" })));
  await mkdir(join(directory, "example-directory.json"));
  await symlink(join(directory, "missing"), join(directory, "example-broken.json"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  await writeFile(join(directory, "example.json"), JSON.stringify(fixture()));
  const loaded = await loadLatestSnapshot({ org: "example", dataDirectory: directory });
  assert.equal(loaded.org, "example");
  assert.equal(loaded.snapshot.fileName, "example.json");
});
