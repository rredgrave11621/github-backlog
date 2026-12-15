import { Buffer } from "node:buffer";
import { ghJson, mapLimit, withGithubOrganization } from "./gh-client.js";
import { activePolicy } from "./github-backlog.js";

const CI_CONFIGS = [
  { pattern: /^\.github\/workflows\/[^/]+\.ya?ml$/i, provider: "github-actions" },
  { pattern: /^\.circleci\/config\.ya?ml$/i, provider: "circleci" },
  { pattern: /^\.gitlab-ci\.ya?ml$/i, provider: "gitlab-ci" },
  { pattern: /^Jenkinsfile$/i, provider: "jenkins" },
  { pattern: /^azure-pipelines\.ya?ml$/i, provider: "azure-pipelines" },
  { pattern: /^\.travis\.ya?ml$/i, provider: "travis-ci" },
  { pattern: /^\.buildkite\/pipeline\.ya?ml$/i, provider: "buildkite" },
  { pattern: /^\.drone\.ya?ml$/i, provider: "drone" },
  { pattern: /^\.woodpecker\.ya?ml$/i, provider: "woodpecker" },
  { pattern: /^bitbucket-pipelines\.ya?ml$/i, provider: "bitbucket-pipelines" }
];

function patterns(values) {
  return values.map((value) => new RegExp(value, "i"));
}

function encodedPath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function providerForPath(path) {
  return CI_CONFIGS.find((entry) => entry.pattern.test(path))?.provider || null;
}

export function detectTestFiles(paths, policy = activePolicy) {
  const includes = patterns(policy.testHealth.testPathPatterns);
  const excludes = patterns(policy.testHealth.excludedPathPatterns);
  return paths.filter((path) => !excludes.some((pattern) => pattern.test(path)) && includes.some((pattern) => pattern.test(path)));
}

export function classifyTestSuite(path) {
  const normalizedPath = String(path || "").toLowerCase();
  if (/(^|\/)(e2e|end[-_ ]?to[-_ ]?end|cypress|playwright)(\/|$)/.test(normalizedPath)) return "end-to-end";
  if (/(^|\/)(integration|integrations|contract|acceptance|system-tests?)(\/|$)|[._-](integration|contract|acceptance)[._-]/.test(normalizedPath)) return "integration";
  if (/(^|\/)(unit|__tests__)(\/|$)|(^|\/)(test_[^/]+|[^/]+_(test|spec))\.[^/]+$|\.(test|spec)\.[^/]+$/.test(normalizedPath)) return "unit-style";
  return "other";
}

export function summarizeTestSuites(testFiles) {
  const counts = { "unit-style": 0, integration: 0, "end-to-end": 0, other: 0 };
  for (const path of testFiles) counts[classifyTestSuite(path)] += 1;
  return counts;
}

export function detectCiConfigs(paths) {
  return paths
    .map((path) => ({ path, provider: providerForPath(path) }))
    .filter((entry) => entry.provider);
}

export function detectCiCommandEvidence(configs, policy = activePolicy) {
  const detectors = patterns(policy.testHealth.testCommandPatterns);
  const exclusions = patterns(policy.testHealth.nonTestCommandPatterns);
  const evidence = [];
  for (const config of configs) {
    const lines = config.content.split(/\r?\n/);
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      const isMetadata = trimmed.startsWith("#") || /^-?\s*name\s*:/i.test(trimmed);
      if (!isMetadata && !exclusions.some((pattern) => pattern.test(line)) && detectors.some((pattern) => pattern.test(line))) {
        evidence.push({
          path: config.path,
          provider: config.provider,
          line: index + 1,
          text: line.trim().slice(0, 220),
          stepName: config.provider === "github-actions" ? nearestStepName(lines, index) : null
        });
      }
    });
  }
  return evidence;
}

function nearestStepName(lines, commandIndex) {
  const commandIndent = lines[commandIndex].match(/^\s*/)?.[0].length || 0;
  for (let index = commandIndex; index >= 0; index -= 1) {
    const match = lines[index].match(/^(\s*)-\s+(.+)$/);
    if (!match || match[1].length > commandIndent) continue;
    const name = match[2].match(/^name\s*:\s*["']?(.+?)["']?\s*$/i);
    return name?.[1] || null;
  }
  return null;
}

export function classifyCoverage({ testsExist, executedInCi }) {
  if (!testsExist) return "no-tests";
  return executedInCi ? "runs-in-CI" : "present-but-not-running";
}

export function classifyTestHealth({
  empty = false,
  complete = true,
  testsExist,
  ciConfigured,
  testCommandDetected = ciConfigured,
  executedInCi,
  githubTestWorkflows = 0,
  runs = [],
  observationComplete = true
}) {
  if (empty) return "empty";
  if (!complete && (!testsExist || !ciConfigured)) return "incomplete";
  if (!testsExist && !ciConfigured) return "no_tests";
  if (!testsExist && ciConfigured) return "ci_without_detected_tests";
  if (testsExist && executedInCi) {
    if (!observationComplete) return "incomplete";
    const latest = [...runs].sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))[0];
    if (!latest?.conclusion) return "ci_pending";
    return latest.conclusion === "success" ? "healthy" : "ci_failing";
  }
  if (testsExist && (!ciConfigured || !testCommandDetected)) return "tests_not_in_ci";
  if (githubTestWorkflows === 0) return "configured_unverified";
  if (!observationComplete) return "incomplete";
  if (!runs.length) return "ci_never_run";
  if (executedInCi === false) return "tests_not_in_ci";
  const latest = [...runs].sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))[0];
  if (!latest.conclusion) return "ci_pending";
  if (latest.conclusion === "success") return "healthy";
  return "ci_failing";
}

async function fetchRepositoryTree(repository, branch) {
  return ghJson(["api", `repos/${repository}/git/trees/${encodeURIComponent(branch)}?recursive=1`]);
}

async function fetchFile(repository, branch, path) {
  const response = await ghJson([
    "api", "-X", "GET",
    `repos/${repository}/contents/${encodedPath(path)}`,
    "-f", `ref=${branch}`
  ]);
  if (response.encoding !== "base64" || !response.content) {
    throw new Error(`GitHub did not return base64 content for ${path}.`);
  }
  return Buffer.from(response.content.replace(/\s/g, ""), "base64").toString("utf8");
}

async function fetchWorkflowMap(repository) {
  const response = await ghJson([
    "api", "-X", "GET",
    `repos/${repository}/actions/workflows`,
    "-f", "per_page=100"
  ]);
  return new Map((response.workflows || []).map((workflow) => [workflow.path, workflow]));
}

async function fetchLatestWorkflowRun(repository, workflow, branch) {
  const response = await ghJson([
    "api", "-X", "GET",
    `repos/${repository}/actions/workflows/${workflow.id}/runs`,
    "-f", `branch=${branch}`,
    "-f", "per_page=1"
  ]);
  const run = response.workflow_runs?.[0];
  if (!run) return null;
  return {
    id: run.id,
    workflowId: workflow.id,
    workflowName: workflow.name,
    path: workflow.path,
    status: run.status,
    conclusion: run.conclusion,
    event: run.event,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    url: run.html_url
  };
}

async function fetchWorkflowRunJobs(repository, run) {
  const response = await ghJson([
    "api", "-X", "GET",
    `repos/${repository}/actions/runs/${run.id}/jobs`,
    "-f", "filter=latest",
    "-f", "per_page=100"
  ]);
  return (response.jobs || []).map((job) => ({
    id: job.id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    url: job.html_url,
    steps: (job.steps || []).map((step) => ({
      name: step.name,
      status: step.status,
      conclusion: step.conclusion,
      number: step.number,
      startedAt: step.started_at,
      completedAt: step.completed_at
    }))
  }));
}

function normalized(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function commandLabel(evidence) {
  return normalized(evidence.text.replace(/^[-\s]*(run|command|script)\s*:\s*[|>-]?\s*/i, ""));
}

function stepExecuted(step) {
  return step.status === "in_progress" || (step.status === "completed" && !["skipped", "cancelled", "action_required", "stale"].includes(step.conclusion));
}

export function findExecutedTestSteps({ commandEvidence, workflowRuns, policy = activePolicy }) {
  const executions = [];
  const runnerStepPatterns = patterns(policy.testHealth.runnerStepPatterns);
  for (const run of workflowRuns) {
    const workflowEvidence = commandEvidence.filter((entry) => entry.provider === "github-actions" && entry.path === run.path);
    for (const job of run.jobs || []) {
      for (const step of job.steps || []) {
        const actual = normalized(step.name);
        const evidence = workflowEvidence.find((entry) => {
          const expectedStep = normalized(entry.stepName);
          const expectedCommand = commandLabel(entry);
          return expectedStep
            ? actual === expectedStep || actual.includes(expectedStep)
            : expectedCommand.length >= 4 && actual.includes(expectedCommand);
        });
        const namedAsTestExecution = runnerStepPatterns.some((pattern) => pattern.test(step.name || ""));
        if ((!evidence && !namedAsTestExecution) || !stepExecuted(step)) continue;
        executions.push({
          path: run.path,
          line: evidence?.line || null,
          match: evidence ? "workflow-command" : "runner-step-name",
          runId: run.id,
          runUrl: run.url,
          runConclusion: run.conclusion,
          job: job.name,
          jobUrl: job.url,
          step: step.name,
          stepConclusion: step.conclusion,
          observedAt: step.startedAt || run.createdAt
        });
      }
    }
  }
  return executions;
}

export async function inspectRepositoryTestHealth(repository, { concurrency = 4 } = {}) {
  const base = {
    repository: repository.fullName,
    url: repository.url,
    visibility: repository.visibility,
    archived: repository.archived,
    disabled: repository.disabled,
    fork: repository.fork,
    defaultBranch: repository.defaultBranch,
    language: repository.language,
    policy: repository.policy
  };
  if (!repository.defaultBranch || repository.sizeKb === 0) {
    return {
      ...base,
      state: "empty",
      classification: "no-tests",
      classificationEvidenceComplete: true,
      complete: true,
      tests: { exists: false, fileCount: 0, suites: { "unit-style": 0, integration: 0, "end-to-end": 0, other: 0 }, files: [] },
      ci: { configured: false, testCommandDetected: false, executedInCi: false, configs: [], commandEvidence: [], executionEvidence: [], runs: [] },
      reasons: ["Repository is empty or has no default branch."]
    };
  }

  const tree = await fetchRepositoryTree(repository.fullName, repository.defaultBranch);
  const blobPaths = (tree.tree || []).filter((entry) => entry.type === "blob").map((entry) => entry.path);
  const testFiles = detectTestFiles(blobPaths);
  const ciConfigs = detectCiConfigs(blobPaths);
  const configResults = await mapLimit(ciConfigs, Math.min(concurrency, 4), async (config) => {
    try {
      return { value: { ...config, content: await fetchFile(repository.fullName, repository.defaultBranch, config.path) } };
    } catch (error) {
      return { error: { path: config.path, message: error.message } };
    }
  });
  const loadedConfigs = configResults.map((entry) => entry.value).filter(Boolean);
  const configFailures = configResults.map((entry) => entry.error).filter(Boolean);
  const commandEvidence = detectCiCommandEvidence(loadedConfigs);
  const githubPaths = new Set(ciConfigs.filter((entry) => entry.provider === "github-actions").map((entry) => entry.path));
  let workflowMap = new Map();
  let workflowMetadataFailure = null;
  if (testFiles.length && githubPaths.size) {
    try {
      workflowMap = await fetchWorkflowMap(repository.fullName);
    } catch (error) {
      workflowMetadataFailure = error.message;
    }
  }
  const testWorkflows = testFiles.length ? [...githubPaths].map((path) => workflowMap.get(path)).filter(Boolean) : [];
  const runResults = await mapLimit(testWorkflows, Math.min(concurrency, 4), async (workflow) => {
    try {
      const run = await fetchLatestWorkflowRun(repository.fullName, workflow, repository.defaultBranch);
      if (!run) return { value: null };
      return { value: { ...run, jobs: await fetchWorkflowRunJobs(repository.fullName, run) } };
    } catch (error) {
      return { error: { path: workflow.path, message: error.message } };
    }
  });
  const runs = runResults.map((entry) => entry.value).filter(Boolean);
  const runFailures = runResults.map((entry) => entry.error).filter(Boolean);
  const testsExist = testFiles.length > 0;
  const suites = summarizeTestSuites(testFiles);
  const ciConfigured = ciConfigs.length > 0;
  const testCommandDetected = commandEvidence.length > 0;
  const executionEvidence = findExecutedTestSteps({ commandEvidence, workflowRuns: runs });
  const executedInCi = executionEvidence.length > 0;
  const complete = !tree.truncated && configFailures.length === 0;
  const observationComplete = !workflowMetadataFailure && runFailures.length === 0;
  const state = classifyTestHealth({
    complete,
    testsExist,
    ciConfigured,
    testCommandDetected,
    executedInCi,
    githubTestWorkflows: testWorkflows.length,
    runs,
    observationComplete
  });
  const reasons = [];
  if (tree.truncated) reasons.push("Git tree response was truncated; absence checks are incomplete.");
  if (configFailures.length) reasons.push(`${configFailures.length} CI configuration files could not be read.`);
  if (workflowMetadataFailure) reasons.push(`GitHub Actions metadata could not be read: ${workflowMetadataFailure}`);
  if (runFailures.length) reasons.push(`${runFailures.length} workflow run queries failed.`);
  if (!testsExist) reasons.push("No test files matched the configured deterministic path rules.");
  if (!ciConfigured) reasons.push("No recognized CI configuration was found.");
  else if (!testCommandDetected && !executedInCi) reasons.push("CI is configured, but no test command matched the deterministic command rules.");
  else if (!testCommandDetected && executedInCi) reasons.push("Test execution was observed by a non-skipped runner step name; no inline test command matched the static rules.");
  if (ciConfigured && testWorkflows.length && !runs.length) reasons.push("A GitHub Actions test workflow exists but has no observed run on the default branch.");
  if (state === "configured_unverified") reasons.push("Test commands were found in external CI, whose executions are not observable through the GitHub Actions API.");
  if (testsExist && testCommandDetected && !executedInCi && observationComplete) {
    reasons.push("No matching non-skipped test step was observed in the latest default-branch GitHub Actions run.");
  }

  const classification = classifyCoverage({ testsExist, executedInCi });
  const classificationEvidenceComplete = complete && (!testsExist || !githubPaths.size || observationComplete);

  return {
    ...base,
    state,
    classification,
    classificationEvidenceComplete,
    complete,
    tests: {
      exists: testsExist,
      fileCount: testFiles.length,
      suites,
      files: testFiles.slice(0, 50)
    },
    ci: {
      configured: ciConfigured,
      testCommandDetected,
      executedInCi,
      configs: ciConfigs,
      commandEvidence,
      executionEvidence,
      githubTestWorkflows: testWorkflows.map((workflow) => ({ id: workflow.id, name: workflow.name, path: workflow.path, state: workflow.state })),
      runs,
      incompleteEvidence: { configFailures, workflowMetadataFailure, runFailures }
    },
    reasons
  };
}

function summarizeRepositories(repositories) {
  const count = (state) => repositories.filter((repo) => repo.state === state).length;
  const classified = (classification) => repositories.filter((repo) => repo.classification === classification).length;
  return {
    repositories: repositories.length,
    runsInCi: classified("runs-in-CI"),
    presentButNotRunning: classified("present-but-not-running"),
    noTests: classified("no-tests"),
    withCiWorkflow: repositories.filter((repo) => repo.ci.configured).length,
    withoutCiWorkflow: repositories.filter((repo) => !repo.ci.configured).length,
    withTests: repositories.filter((repo) => repo.tests.exists).length,
    withCiTestCommand: repositories.filter((repo) => repo.ci.testCommandDetected).length,
    healthy: count("healthy"),
    ciFailing: count("ci_failing"),
    ciPending: count("ci_pending"),
    ciNeverRun: count("ci_never_run"),
    testsNotInCi: count("tests_not_in_ci"),
    legacyNoTestsState: count("no_tests"),
    configuredUnverified: count("configured_unverified"),
    ciWithoutDetectedTests: count("ci_without_detected_tests"),
    incomplete: count("incomplete"),
    empty: count("empty"),
    errors: count("error")
  };
}

const STATE_RANK = {
  error: 0,
  ci_failing: 1,
  tests_not_in_ci: 2,
  ci_never_run: 3,
  no_tests: 4,
  ci_without_detected_tests: 5,
  incomplete: 6,
  configured_unverified: 7,
  ci_pending: 8,
  healthy: 9,
  empty: 10
};

export async function collectTestHealth(options) {
  return withGithubOrganization(options.org, () => collectScopedTestHealth(options));
}

async function collectScopedTestHealth({ org, repositories, concurrency = 4, strict = true, onProgress = () => {} }) {
  if (!org) throw new Error("Organization is required for the test-health audit.");
  if (!Array.isArray(repositories)) throw new Error("Repository inventory is required for the test-health audit.");
  let completed = 0;
  onProgress({ stage: "test-health", current: 0, total: repositories.length, message: "Inspecting repository tests and CI…" });
  const failures = [];
  const results = await mapLimit(repositories, concurrency, async (repository) => {
    try {
      return await inspectRepositoryTestHealth(repository, { concurrency });
    } catch (error) {
      failures.push({ repository: repository.fullName, error: error.message });
      return {
        repository: repository.fullName,
        url: repository.url,
        visibility: repository.visibility,
        defaultBranch: repository.defaultBranch,
        language: repository.language,
        policy: repository.policy,
        state: "error",
        classification: null,
        classificationEvidenceComplete: false,
        complete: false,
        tests: { exists: false, fileCount: 0, suites: { "unit-style": 0, integration: 0, "end-to-end": 0, other: 0 }, files: [] },
        ci: { configured: false, testCommandDetected: false, executedInCi: false, configs: [], commandEvidence: [], executionEvidence: [], runs: [] },
        reasons: [error.message]
      };
    } finally {
      completed += 1;
      onProgress({ stage: "test-health", current: completed, total: repositories.length });
    }
  });
  const incomplete = results.filter((repo) => !repo.classification || !repo.classificationEvidenceComplete);
  if (strict && incomplete.length) {
    const names = incomplete.slice(0, 8).map((repo) => repo.repository).join(", ");
    const suffix = incomplete.length > 8 ? `, and ${incomplete.length - 8} more` : "";
    throw new Error(`Test-health audit refused to classify incomplete evidence for ${incomplete.length} repositories: ${names}${suffix}. Fix token permissions or retry; no guessed three-way report was written.`);
  }
  results.sort((a, b) => (STATE_RANK[a.state] ?? 99) - (STATE_RANK[b.state] ?? 99) || a.repository.localeCompare(b.repository));
  return {
    org,
    source: "live",
    generatedAt: new Date().toISOString(),
    policyVersion: activePolicy.version,
    summary: summarizeRepositories(results),
    repositories: results,
    collection: { failures }
  };
}
