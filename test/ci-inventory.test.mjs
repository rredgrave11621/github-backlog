import test from "node:test";
import assert from "node:assert/strict";
import { classifyCiWorkflow, findGithubWorkflows, renderCiInventoryMarkdown } from "../lib/ci-inventory.mjs";

test("only default GitHub Actions workflow paths count", () => {
  const paths = [
    ".github/workflows/ci.yml",
    ".github/workflows/release.yaml",
    ".github/workflows/nested/ignored.yml",
    ".github/actions/setup/action.yml",
    "Jenkinsfile",
    "tests/test_api.py"
  ];
  assert.deepEqual(findGithubWorkflows(paths), [".github/workflows/ci.yml", ".github/workflows/release.yaml"]);
  assert.deepEqual(classifyCiWorkflow(paths), {
    classification: "has-workflow",
    hasWorkflow: true,
    workflowCount: 2,
    workflows: [".github/workflows/ci.yml", ".github/workflows/release.yaml"]
  });
  assert.equal(classifyCiWorkflow(["Jenkinsfile"]).classification, "no-workflow");
});

test("CI inventory Markdown explicitly excludes test analysis", () => {
  const markdown = renderCiInventoryMarkdown({
    org: "example",
    generatedAt: "2026-08-03T00:00:00Z",
    summary: { repositories: 1, hasWorkflow: 1, noWorkflow: 0, coveragePercent: 100 },
    repositories: [{ repository: "example/api", classification: "has-workflow", workflowCount: 1, workflows: [".github/workflows/ci.yml"] }]
  });
  assert.match(markdown, /does not inspect tests/);
  assert.match(markdown, /example\/api/);
});
