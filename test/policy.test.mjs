import test from "node:test";
import assert from "node:assert/strict";
import { writeFile, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { classifyRepository, loadPolicy, publicPolicy, validatePolicy } from "../lib/policy.mjs";

const valid = {
  version: 1,
  severity: {
    warn: { minimumAgeDays: 7, points: 8 },
    crit: { minimumAgeDays: 30, points: 25 },
    nuke: { minimumAgeDays: 90, points: 60 }
  },
  ghost: { multiplier: 1.75, bots: ["coderabbitai"] },
  repositories: {
    zeroTolerance: { exactNames: ["itim"], label: "ZERO", multiplier: 2, minimumSeverity: "crit" },
    lenient: { nameTokens: ["lab"], label: "Lenient", multiplier: 0.5 }
  },
  testHealth: {
    testPathPatterns: ["(^|/)tests?(/|$)"],
    excludedPathPatterns: ["(^|/)vendor(/|$)"],
    testCommandPatterns: ["\\bpytest\\b"],
    nonTestCommandPatterns: ["\\bruff\\b"],
    runnerStepPatterns: ["^tests$"]
  }
};

test("policy validation rejects overlapping age bands", () => {
  const invalid = structuredClone(valid);
  invalid.severity.warn.minimumAgeDays = 30;
  assert.throws(() => validatePolicy(invalid), /WARN age must be below CRIT age/);
});

test("explicit repository policies classify exact and token names", () => {
  assert.equal(classifyRepository("org/itim", valid).tier, "zero");
  assert.equal(classifyRepository("org/network-lab", valid).tier, "lenient");
  assert.equal(classifyRepository("org/collaboratory", valid).tier, "standard");
});

test("policy loads from a custom file and public output hides its path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-policy-test-"));
  const path = join(directory, "policy.json");
  await writeFile(path, JSON.stringify(valid));
  const loaded = loadPolicy(path);
  assert.equal(loaded.path, path);
  assert.equal("path" in publicPolicy(loaded), false);
});
