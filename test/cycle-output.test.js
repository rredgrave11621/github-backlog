import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeCycleArtifacts } from "../lib/cycle-output.js";

function fixtures() {
  const backlog = {
    org: "example",
    generatedAt: "2026-08-03T02:00:00.000Z",
    summary: { uniqueWorkItems: 1, totalActions: 1, neglectScore: 8, ghosts: 0, nuke: 0 },
    people: [{
      id: "alice", name: "Alice", neglectScore: 8,
      items: [{
        kind: "issue", repository: "example/api", number: 1, title: "Stale issue", age: 7,
        level: "warn", score: 8, ghost: false, repoPolicy: { tier: "standard" },
        interaction: { lastHuman: { login: "bob", at: "2026-07-20T00:00:00Z" } }
      }]
    }]
  };
  const testHealth = {
    org: "example",
    generatedAt: "2026-08-03T02:00:00.000Z",
    summary: { repositories: 1, runsInCi: 1, presentButNotRunning: 0, noTests: 0, withCiWorkflow: 1, withoutCiWorkflow: 0, withTests: 1, withCiTestCommand: 1, healthy: 1, ciFailing: 0 },
    repositories: [{
      repository: "example/api", state: "healthy", classification: "runs-in-CI", tests: { fileCount: 1 },
      ci: { configured: true, testCommandDetected: true, commandEvidence: [{ path: ".github/workflows/ci.yml", line: 8, text: "run: npm test" }], executionEvidence: [{ path: ".github/workflows/ci.yml", line: 8, job: "test", step: "Run npm test", stepConclusion: "success", observedAt: "2026-08-03T02:00:00Z" }], runs: [] }
    }],
    collection: { failures: [] }
  };
  const summaries = { provider: "deterministic", people: [{ id: "alice", en: "English brief" }] };
  return { backlog, testHealth, summaries };
}

test("one cycle writes separated deterministic, summary, rendered, and manifest artifacts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-cycle-test-"));
  const generatedAt = new Date("2026-08-03T02:00:00.000Z");
  const output = await writeCycleArtifacts({ org: "example", ...fixtures(), dataDirectory: directory, generatedAt });
  assert.equal(output.cycleId, "example-2026-08-03T020000Z");
  for (const file of ["backlog.json", "test-health.json", "summaries.json", "backlog.md", "test-health.md", "manifest.json"]) {
    await access(join(output.cycleDirectory, file));
  }
  const manifest = JSON.parse(await readFile(join(output.cycleDirectory, "manifest.json"), "utf8"));
  assert.equal(manifest.version, 2);
  assert.deepEqual(manifest.boundaries.deterministic, ["backlog.json", "test-health.json", "summaries.json"]);
  assert.equal("modelWritten" in manifest.boundaries, false);
  assert.equal(manifest.artifacts["backlog.json"].sha256.length, 64);
  assert.match(await readFile(join(output.cycleDirectory, "test-health.md"), "utf8"), /No LLM is used/);
});
