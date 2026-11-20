import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadLatestCiInventory, validateCiInventory } from "../lib/ci-inventory-store.mjs";

function report(generatedAt, classification = "has-workflow") {
  const hasWorkflow = classification === "has-workflow" ? 1 : 0;
  return {
    org: "example",
    generatedAt,
    summary: { repositories: 1, hasWorkflow, noWorkflow: 1 - hasWorkflow },
    repositories: [{ repository: "example/api", classification }]
  };
}

test("CI inventory validation enforces two-way workflow presence", () => {
  assert.throws(() => validateCiInventory(report("2026-08-03T00:00:00Z", "maybe")), /Invalid CI inventory/);
});

test("latest CI inventory is selected by generated time", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ci-inventory-store-"));
  await writeFile(join(directory, "ci-inventory-example-old.json"), JSON.stringify(report("2026-08-01T00:00:00Z")));
  await writeFile(join(directory, "ci-inventory-example-new.json"), JSON.stringify(report("2026-08-03T00:00:00Z")));
  const latest = await loadLatestCiInventory({ org: "example", dataDirectory: directory });
  assert.equal(latest.generatedAt, "2026-08-03T00:00:00Z");
});
