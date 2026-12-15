import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { collectBacklog, verifyGhAuth } from "../lib/github-backlog.js";
import { githubOrganizationForTargets } from "../lib/github-credentials.js";
import { closeMariaDbPool, mariaDbConfigured } from "../lib/mariadb.js";
import { persistBacklogSnapshot } from "../lib/mariadb-report-store.js";

function parseArgs(argv) {
  const options = {
    org: process.env.GITHUB_ORG || "",
    repositories: [],
    staleDays: Number(process.env.STALE_DAYS || 7),
    concurrency: Number(process.env.GH_CONCURRENCY || 6),
    output: "",
    stdout: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (argument === "--org") options.org = value, index += 1;
    else if (argument === "--repo") options.repositories.push(value), index += 1;
    else if (argument === "--stale-days") options.staleDays = Number(value), index += 1;
    else if (argument === "--concurrency") options.concurrency = Number(value), index += 1;
    else if (argument === "--out") options.output = value, index += 1;
    else if (argument === "--stdout") options.stdout = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

function usage() {
  return `Collect a read-only Backlog Atlas snapshot with gh api.

Usage:
  npm run collect -- --org ORG
  npm run collect -- --repo OWNER/REPO [--repo OWNER/OTHER]

Options:
  --org ORG            GitHub organization to inventory and collect
  --repo OWNER/REPO    Restrict collection; repeat for multiple repositories
  --stale-days N       Staleness threshold (default: 7)
  --concurrency N      Concurrent detail requests, 1-12 (default: 6)
  --out FILE           Snapshot path (default: data/<scope>-<timestamp>.json)
  --stdout             Print JSON instead of writing a snapshot
  -h, --help           Show this help`;
}

function safeName(value) {
  return value.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-|-$/g, "");
}

function progress(event) {
  if (!process.stderr.isTTY) return;
  const count = event.total ? ` ${event.current || 0}/${event.total}` : "";
  process.stderr.write(`\r${event.message || event.stage}${count}`.padEnd(78));
  if (event.current === event.total || !event.total) process.stderr.write("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.org && options.repositories.length === 0) {
    console.error(usage());
    throw new Error("Provide --org or at least one --repo.");
  }
  if (options.repositories.some((repository) => !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))) {
    throw new Error("Repository targets must use owner/repository format.");
  }

  await verifyGhAuth(githubOrganizationForTargets(options.org, options.repositories));
  const report = await collectBacklog({
    org: options.org,
    repositories: options.repositories,
    staleDays: options.staleDays,
    concurrency: options.concurrency,
    onProgress: progress
  });
  const json = `${JSON.stringify(report, null, 2)}\n`;

  if (options.stdout) {
    process.stdout.write(json);
    return;
  }

  const scope = options.org || options.repositories[0].replace("/", "-");
  const timestamp = new Date().toISOString().replaceAll(":", "").replace(/\.\d{3}Z$/, "Z");
  const output = resolve(options.output || `data/${safeName(scope)}-${timestamp}.json`);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, json, { encoding: "utf8", mode: 0o600 });
  if (mariaDbConfigured()) {
    await persistBacklogSnapshot(report);
    console.log("MariaDB: indexed completed backlog snapshot");
  }
  console.log(`Snapshot written: ${output}`);
  console.log(`${report.summary.totalActions} actions · ${report.summary.neglectScore} points · ${report.summary.ghosts} GHOST`);
  if (report.collection.warnings.length) {
    report.collection.warnings.forEach((warning) => console.warn(`Warning: ${warning}`));
  }
  const failureCount = report.collection.failures.interactions.length + report.collection.failures.reviewRequests.length;
  if (failureCount) console.warn(`Warning: ${failureCount} detail requests failed; inspect collection.failures in the snapshot.`);
}

main()
  .catch((error) => {
    console.error(`Collection failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(closeMariaDbPool);
