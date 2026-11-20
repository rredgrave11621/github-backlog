function clean(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function itemLine(item) {
  const flags = [item.level.toUpperCase(), item.ghost ? "GHOST" : "", item.repoPolicy?.tier === "zero" ? "ZERO" : ""]
    .filter(Boolean).join(", ");
  const human = item.interaction?.lastHuman
    ? `@${item.interaction.lastHuman.login} · ${item.interaction.lastHuman.at}`
    : "none";
  return `| ${clean(item.repository)}#${item.number} | ${clean(item.title)} | ${item.age}d | ${flags} | ${item.score} | ${clean(human)} |`;
}

export function renderBacklogMarkdown(backlog, summaries) {
  const summaryByPerson = new Map((summaries?.people || []).map((entry) => [entry.id, entry]));
  const lines = [
    `# Open Items — ${backlog.org}`,
    "",
    `Generated: ${backlog.generatedAt}`,
    "",
    `**${backlog.summary.uniqueWorkItems} work items · ${backlog.summary.totalActions} actions · ${backlog.summary.neglectScore} neglect points · ${backlog.summary.ghosts} GHOST · ${backlog.summary.nuke} NUKE**`,
    "",
    "> Counts, ages, GHOST status, ownership, and scores are deterministic. Only the English person brief may be model-written.",
    ""
  ];

  for (const person of backlog.people) {
    lines.push(`## ${person.name} — ${person.neglectScore} pts`, "");
    const personSummary = summaryByPerson.get(person.id);
    if (personSummary) {
      lines.push(`**Summary:** ${personSummary.en}`, "");
    }
    for (const [kind, label] of [["issue", "Assigned issues"], ["pull_request", "Authored PRs"], ["review", "Review requests"]]) {
      const items = person.items.filter((item) => item.kind === kind);
      if (!items.length) continue;
      lines.push(`### ${label} (${items.length})`, "", "| Item | Title | Age | Flags | Score | Last human reply |", "|---|---|---:|---|---:|---|");
      lines.push(...items.map(itemLine), "");
    }
  }
  return `${lines.join("\n").trim()}\n`;
}

function latestRun(repo) {
  return [...(repo.ci.runs || [])].sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))[0] || null;
}

export function renderTestHealthMarkdown(report) {
  const s = report.summary;
  const lines = [
    `# Repository Test Execution Audit — ${report.org}`,
    "",
    `Generated: ${report.generatedAt}`,
    "",
    `**${s.repositories} repos · ${s.runsInCi} runs-in-CI · ${s.presentButNotRunning} present-but-not-running · ${s.noTests} no-tests · ${s.withoutCiWorkflow} without a CI workflow**`,
    "",
    "> Classification is deterministic. `runs-in-CI` requires a matching non-skipped test step in an observed default-branch GitHub Actions runner execution; a workflow file alone does not count. No LLM is used.",
    ""
  ];
  for (const [classification, label] of [
    ["runs-in-CI", "Runs in CI"],
    ["present-but-not-running", "Tests present but not running"],
    ["no-tests", "No tests"]
  ]) {
    const repos = report.repositories.filter((repo) => repo.classification === classification);
    lines.push(`## ${label} (${repos.length})`, "", "| Repository | Test files | CI workflow | CI test command | Observed test execution | Evidence |", "|---|---:|---|---|---|---|");
    for (const repo of repos) {
      const run = latestRun(repo);
      const execution = repo.ci.executionEvidence?.[0];
      const runText = execution
        ? `${execution.stepConclusion || "running"} · ${execution.observedAt}`
        : run ? `workflow ${run.conclusion || run.status}, test step not observed` : "none";
      const command = repo.ci.commandEvidence?.[0];
      const evidenceText = execution
        ? `${execution.path}${execution.line ? `:${execution.line}` : ""} → ${execution.job} / ${execution.step}`
        : command ? `${command.path}:${command.line} ${command.text}` : repo.reasons?.[0] || "none";
      lines.push(`| ${clean(repo.repository)} | ${repo.tests.fileCount} | ${repo.ci.configured ? "yes" : "no"} | ${repo.ci.testCommandDetected ? "yes" : "no"} | ${clean(runText)} | ${clean(evidenceText)} |`);
    }
    lines.push("");
  }
  if (report.collection.failures.length) {
    lines.push("", "## Collection failures", "");
    for (const failure of report.collection.failures) lines.push(`- ${failure.repository}: ${failure.error}`);
  }
  return `${lines.join("\n").trim()}\n`;
}
