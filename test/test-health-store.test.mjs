import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadLatestTestHealth, validateTestHealthReport } from "../lib/repo-test-health-store.mjs";

function report(generatedAt) {
  return { org: "example", generatedAt, summary: { repositories: 0 }, repositories: [] };
}

test("test-health validation rejects incomplete reports", () => {
  assert.throws(() => validateTestHealthReport({ org: "example" }), /Invalid test-health report/);
});

test("latest test-health report is selected by generated time", async () => {
  const directory = await mkdtemp(join(tmpdir(), "test-health-store-"));
  await writeFile(join(directory, "test-health-example-old.json"), JSON.stringify(report("2026-08-01T00:00:00Z")));
  await writeFile(join(directory, "test-health-example-new.json"), JSON.stringify(report("2026-08-03T00:00:00Z")));
  const latest = await loadLatestTestHealth({ org: "example", dataDirectory: directory });
  assert.equal(latest.generatedAt, "2026-08-03T00:00:00Z");
});
