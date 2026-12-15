import { ghJson, mapLimit, withGithubOrganization } from "./gh-client.js";

const GITHUB_WORKFLOW_PATTERN = /^\.github\/workflows\/[^/]+\.ya?ml$/i;

export function findGithubWorkflows(paths) {
  return paths.filter((path) => GITHUB_WORKFLOW_PATTERN.test(path)).sort();
}

export function classifyCiWorkflow(paths) {
  const workflows = findGithubWorkflows(paths);
  return {
    classification: workflows.length ? "has-workflow" : "no-workflow",
    hasWorkflow: workflows.length > 0,
    workflowCount: workflows.length,
    workflows
  };
}

async function inspectRepository(repository) {
  const base = {
    repository: repository.fullName,
    url: repository.url,
    visibility: repository.visibility,
    archived: repository.archived,
    disabled: repository.disabled,
    fork: repository.fork,
    defaultBranch: repository.defaultBranch
  };
  if (!repository.defaultBranch || repository.sizeKb === 0) {
    return { ...base, ...classifyCiWorkflow([]), evidenceComplete: true };
  }
  const tree = await ghJson(["api", `repos/${repository.fullName}/git/trees/${encodeURIComponent(repository.defaultBranch)}?recursive=1`]);
  if (tree.truncated) throw new Error("Git tree response was truncated.");
  const paths = (tree.tree || []).filter((entry) => entry.type === "blob").map((entry) => entry.path);
  return { ...base, ...classifyCiWorkflow(paths), evidenceComplete: true };
}

export async function collectCiInventory(options) {
  return withGithubOrganization(options.org, () => collectScopedCiInventory(options));
}

async function collectScopedCiInventory({ org, repositories, concurrency = 6, onProgress = () => {} }) {
  if (!org) throw new Error("Organization is required for the CI workflow inventory.");
  if (!Array.isArray(repositories)) throw new Error("Repository inventory is required.");
  const failures = [];
  let completed = 0;
  const results = await mapLimit(repositories, concurrency, async (repository) => {
    try {
      return await inspectRepository(repository);
    } catch (error) {
      failures.push({ repository: repository.fullName, error: error.message });
      return { repository: repository.fullName, evidenceComplete: false };
    } finally {
      completed += 1;
      onProgress({ stage: "ci-inventory", current: completed, total: repositories.length });
    }
  });
  if (failures.length) {
    const names = failures.slice(0, 8).map((failure) => failure.repository).join(", ");
    throw new Error(`CI inventory refused to guess for ${failures.length} repositories: ${names}. Retry after fixing access.`);
  }
  results.sort((a, b) => Number(b.hasWorkflow) - Number(a.hasWorkflow) || a.repository.localeCompare(b.repository));
  const hasWorkflow = results.filter((repo) => repo.hasWorkflow).length;
  const noWorkflow = results.length - hasWorkflow;
  return {
    version: 1,
    org,
    source: "live",
    generatedAt: new Date().toISOString(),
    definition: "Presence of at least one default-branch .github/workflows/*.yml or *.yaml file.",
    summary: {
      repositories: results.length,
      hasWorkflow,
      noWorkflow,
      coveragePercent: results.length ? Number(((hasWorkflow / results.length) * 100).toFixed(1)) : 0
    },
    repositories: results,
    collection: { failures }
  };
}

export function renderCiInventoryMarkdown(report) {
  const lines = [
    `# GitHub Actions Workflow Inventory — ${report.org}`,
    "",
    `Generated: ${report.generatedAt}`,
    "",
    `**${report.summary.repositories} repos · ${report.summary.hasWorkflow} have workflows · ${report.summary.noWorkflow} have no workflow · ${report.summary.coveragePercent}% coverage**`,
    "",
    "> This report checks workflow-file presence only. It does not inspect tests, commands, workflow runs, jobs, or conclusions.",
    ""
  ];
  for (const [classification, label] of [["has-workflow", "Has GitHub Actions workflow"], ["no-workflow", "No GitHub Actions workflow"]]) {
    const repos = report.repositories.filter((repo) => repo.classification === classification);
    lines.push(`## ${label} (${repos.length})`, "", "| Repository | Workflows | Files |", "|---|---:|---|");
    for (const repo of repos) lines.push(`| ${repo.repository} | ${repo.workflowCount} | ${repo.workflows.join("<br>") || "—"} |`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}
