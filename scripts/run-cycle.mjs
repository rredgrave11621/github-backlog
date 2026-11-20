import { activePolicy, collectBacklog, verifyGhAuth } from "../lib/github-backlog.mjs";
import { collectTestHealth } from "../lib/repo-test-health.mjs";
import { summarizePeople } from "../lib/summaries.mjs";
import { writeCycleArtifacts } from "../lib/cycle-output.mjs";
import { closeMariaDbPool, mariaDbConfigured } from "../lib/mariadb.mjs";
import { persistReportCycle } from "../lib/mariadb-report-store.mjs";

function parseArgs(argv) {
  const options = {
    org: process.env.GITHUB_ORG || "",
    repositories: [],
    staleDays: Number(process.env.STALE_DAYS || activePolicy.severity.warn.minimumAgeDays),
    concurrency: Number(process.env.GH_CONCURRENCY || 4),
    dataDirectory: process.env.DATA_DIR || "data",
    summaries: true
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (argument === "--org") options.org = value, index += 1;
    else if (argument === "--repo") options.repositories.push(value), index += 1;
    else if (argument === "--stale-days") options.staleDays = Number(value), index += 1;
    else if (argument === "--concurrency") options.concurrency = Number(value), index += 1;
    else if (argument === "--data-dir") options.dataDirectory = value, index += 1;
    else if (argument === "--no-summaries") options.summaries = false;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

function usage() {
  return `Generate both Backlog Atlas reports in one deterministic cycle.

Usage:
  npm run cycle -- --org ORG

Options:
  --org ORG            GitHub organization
  --repo OWNER/REPO    Restrict both reports; repeat as needed
  --stale-days N       Backlog threshold (policy default: ${activePolicy.severity.warn.minimumAgeDays})
  --concurrency N      Concurrent GitHub detail requests (default: 4)
  --data-dir DIR       Output root (default: data)
  --no-summaries       Do not create human-facing person summaries
  -h, --help           Show this help`;
}

function progress(event) {
  if (!process.stderr.isTTY) return;
  const count = event.total ? ` ${event.current || 0}/${event.total}` : "";
  process.stderr.write(`\r${event.message || event.stage}${count}`.padEnd(88));
  if (!event.total || event.current === event.total) process.stderr.write("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return void console.log(usage());
  if (!options.org) throw new Error("Provide --org or set GITHUB_ORG.");
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 12) {
    throw new Error("Concurrency must be an integer between 1 and 12.");
  }

  await verifyGhAuth();
  const backlog = await collectBacklog({
    org: options.org,
    repositories: options.repositories,
    staleDays: options.staleDays,
    concurrency: options.concurrency,
    onProgress: progress
  });
  const testHealth = await collectTestHealth({
    org: options.org,
    repositories: backlog.repositories,
    concurrency: options.concurrency,
    onProgress: progress
  });

  let summaries = { generatedAt: new Date().toISOString(), provider: "none", people: [] };
  if (options.summaries) {
    const people = await summarizePeople(backlog.people);
    summaries = {
      generatedAt: new Date().toISOString(),
      provider: people.some((person) => person.summary.source === "openai") ? "openai-or-mixed" : "fallback",
      people: people.map((person) => ({ id: person.id, name: person.name, ...person.summary }))
    };
  }

  const output = await writeCycleArtifacts({
    org: options.org,
    backlog,
    testHealth,
    summaries,
    dataDirectory: options.dataDirectory
  });
  if (mariaDbConfigured()) {
    await persistReportCycle({ cycleId: output.cycleId, backlog, testHealth, summaries });
    console.log(`MariaDB: indexed completed cycle ${output.cycleId}`);
  }

  console.log(`Cycle complete: ${output.cycleDirectory}`);
  console.log(`Backlog: ${backlog.summary.uniqueWorkItems} items · ${backlog.summary.totalActions} actions · ${backlog.summary.ghosts} GHOST`);
  console.log(`Test execution: ${testHealth.summary.repositories} repos · ${testHealth.summary.runsInCi} runs-in-CI · ${testHealth.summary.presentButNotRunning} present-but-not-running · ${testHealth.summary.noTests} no-tests`);
}

main()
  .catch((error) => {
    console.error(`Cycle failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(closeMariaDbPool);
