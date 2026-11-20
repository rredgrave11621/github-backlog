import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyCoverage,
  classifyTestSuite,
  classifyTestHealth,
  detectCiCommandEvidence,
  detectCiConfigs,
  detectTestFiles,
  findExecutedTestSteps,
  summarizeTestSuites
} from "../lib/repo-test-health.mjs";

test("test files are detected while vendored tests are excluded", () => {
  const paths = [
    "src/index.js",
    "tests/api.test.js",
    "pkg/worker_test.go",
    ".github/workflows/build_and_test.yml",
    "docs/specs/api-design.md",
    "vendor/library/tests/vendor_test.py",
    "node_modules/pkg/index.test.js"
  ];
  assert.deepEqual(detectTestFiles(paths), ["tests/api.test.js", "pkg/worker_test.go"]);
});

test("test suite kinds are derived deterministically from repository paths", () => {
  assert.equal(classifyTestSuite("tests/unit/account.test.ts"), "unit-style");
  assert.equal(classifyTestSuite("test/api.integration.spec.ts"), "integration");
  assert.equal(classifyTestSuite("playwright/login.spec.ts"), "end-to-end");
  assert.equal(classifyTestSuite("tests/fixtures.robot"), "other");
  assert.deepEqual(summarizeTestSuites([
    "src/account.test.ts",
    "tests/integration/database_test.go",
    "e2e/login.spec.ts",
    "tests/fixtures.robot"
  ]), { "unit-style": 1, integration: 1, "end-to-end": 1, other: 1 });
});

test("recognized CI files yield deterministic test-command evidence", () => {
  const configs = detectCiConfigs([".github/workflows/ci.yml", "README.md", ".circleci/config.yml"]);
  assert.equal(configs.length, 2);
  const loaded = configs.map((config) => ({
    ...config,
    content: config.provider === "github-actions" ? "- run: npm test" : "command: echo build"
  }));
  const evidence = detectCiCommandEvidence(loaded);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].path, ".github/workflows/ci.yml");
  assert.equal(evidence[0].line, 1);
});

test("tool installation, step names, and comments are not test execution commands", () => {
  const evidence = detectCiCommandEvidence([{
    path: ".github/workflows/ci.yml",
    provider: "github-actions",
    content: [
      "- name: Install tox",
      "  run: python -m pip install tox",
      "# run tox later",
      "- name: Lint",
      "  run: tox -e lint",
      "- name: Run suite",
      "  run: tox -e py312"
    ].join("\n")
  }]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].text, "run: tox -e py312");
  assert.equal(evidence[0].stepName, "Run suite");
});

test("three-way coverage classification has exactly the requested values", () => {
  assert.equal(classifyCoverage({ testsExist: false, executedInCi: false }), "no-tests");
  assert.equal(classifyCoverage({ testsExist: true, executedInCi: false }), "present-but-not-running");
  assert.equal(classifyCoverage({ testsExist: true, executedInCi: true }), "runs-in-CI");
});

test("CI execution requires an observed non-skipped matching runner step", () => {
  const commandEvidence = detectCiCommandEvidence([{
    path: ".github/workflows/ci.yml",
    provider: "github-actions",
    content: "steps:\n  - name: Unit suite\n    run: npm test"
  }]);
  const baseRun = {
    id: 12,
    path: ".github/workflows/ci.yml",
    url: "https://example.test/run/12",
    conclusion: "success",
    createdAt: "2026-08-01T00:00:00Z"
  };
  const skipped = findExecutedTestSteps({
    commandEvidence,
    workflowRuns: [{ ...baseRun, jobs: [{ name: "build", steps: [{ name: "Unit suite", status: "completed", conclusion: "skipped" }] }] }]
  });
  assert.equal(skipped.length, 0);
  const failedButExecuted = findExecutedTestSteps({
    commandEvidence,
    workflowRuns: [{ ...baseRun, jobs: [{ name: "test", steps: [{ name: "Unit suite", status: "completed", conclusion: "failure", startedAt: "2026-08-01T00:01:00Z" }] }] }]
  });
  assert.equal(failedButExecuted.length, 1);
  assert.equal(failedButExecuted[0].stepConclusion, "failure");
});

test("observed test execution outranks missing inline command evidence", () => {
  assert.equal(classifyTestHealth({
    testsExist: true,
    ciConfigured: true,
    testCommandDetected: false,
    executedInCi: true,
    githubTestWorkflows: 1,
    runs: [{ createdAt: "2026-08-01T00:00:00Z", conclusion: "success" }]
  }), "healthy");
});

test("a successful build is not healthy when its test step was not observed", () => {
  assert.equal(classifyTestHealth({
    testsExist: true,
    ciConfigured: true,
    testCommandDetected: true,
    executedInCi: false,
    githubTestWorkflows: 1,
    runs: [{ createdAt: "2026-08-01T00:00:00Z", conclusion: "success" }]
  }), "tests_not_in_ci");
});

test("executed framework and integration runner steps count without a literal YAML command", () => {
  const executions = findExecutedTestSteps({
    commandEvidence: [],
    workflowRuns: [{
      id: 21,
      path: ".github/workflows/reusable.yml",
      url: "https://example.test/run/21",
      conclusion: "failure",
      createdAt: "2026-08-01T00:00:00Z",
      jobs: [{ name: "test", steps: [{
        name: "Run NMAA integration tests - Databases",
        status: "completed",
        conclusion: "failure",
        startedAt: "2026-08-01T00:01:00Z"
      }] }]
    }]
  });
  assert.equal(executions.length, 1);
  assert.equal(executions[0].match, "runner-step-name");
});

test("health requires an observed successful GitHub Actions run", () => {
  assert.equal(classifyTestHealth({ testsExist: true, ciConfigured: true, githubTestWorkflows: 1, runs: [] }), "ci_never_run");
  assert.equal(classifyTestHealth({
    testsExist: true,
    ciConfigured: true,
    githubTestWorkflows: 1,
    runs: [{ createdAt: "2026-08-01T00:00:00Z", conclusion: "failure" }]
  }), "ci_failing");
  assert.equal(classifyTestHealth({
    testsExist: true,
    ciConfigured: true,
    githubTestWorkflows: 1,
    runs: [{ createdAt: "2026-08-01T00:00:00Z", conclusion: "success" }]
  }), "healthy");
});

test("external CI commands remain configured but unverified", () => {
  assert.equal(classifyTestHealth({ testsExist: true, ciConfigured: true, githubTestWorkflows: 0, runs: [] }), "configured_unverified");
});

test("CI configuration and CI test-command evidence remain distinct", () => {
  assert.equal(classifyTestHealth({ testsExist: false, ciConfigured: true, testCommandDetected: false }), "ci_without_detected_tests");
  assert.equal(classifyTestHealth({ testsExist: true, ciConfigured: true, testCommandDetected: false }), "tests_not_in_ci");
});

test("unreadable workflow-run evidence is incomplete, never healthy", () => {
  assert.equal(classifyTestHealth({
    testsExist: true,
    ciConfigured: true,
    githubTestWorkflows: 1,
    runs: [],
    observationComplete: false
  }), "incomplete");
});
