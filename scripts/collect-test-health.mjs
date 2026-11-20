import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { listRepositories, verifyGhAuth } from "../lib/github-backlog.mjs";
import { persistReportCycle } from "../lib/mariadb-report-store.mjs";
import { collectTestHealth } from "../lib/repo-test-health.mjs";
import { renderTestHealthMarkdown } from "../lib/report-renderers.mjs";

function stamp(value = new Date()) {
  return value.toISOString().replaceAll(":", "").replace(/\.\d{3}Z$/, "Z");
}

async function atomicWrite(path, content) {
  const temporary = `${path}.partial-${process.pid}`;
  await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

export async function runTestHealthAudit({ org, dataDirectory = "data", concurrency = 4, onProgress = () => {} }) {
  const outputDirectory = resolve(dataDirectory);
  await verifyGhAuth();
  onProgress({ stage: "repositories", current: 0, total: 0 });
  const repositories = await listRepositories(org);
  onProgress({ stage: "test-health", current: 0, total: repositories.length });
  const report = await collectTestHealth({ org, repositories, concurrency, strict: true, onProgress });
  await mkdir(outputDirectory, { recursive: true });
  const suffix = stamp(new Date(report.generatedAt));
  const base = `test-health-${org.toLowerCase()}-${suffix}`;
  await atomicWrite(join(outputDirectory, `${base}.json`), `${JSON.stringify(report, null, 2)}\n`);
  await atomicWrite(join(outputDirectory, `${base}.md`), renderTestHealthMarkdown(report));
  await persistReportCycle({ cycleId: `test-health-${org.toLowerCase()}-${suffix}`, testHealth: report });
  return report;
}

async function main() {
  const argv = process.argv.slice(2);
  const value = (name) => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : ""; };
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: npm run test-health -- --org ORG [--data-dir DIR] [--concurrency N]");
    return;
  }
  const org = value("--org") || process.env.GITHUB_ORG || "";
  const dataDirectory = value("--data-dir") || process.env.DATA_DIR || "data";
  const concurrency = Number(value("--concurrency") || process.env.GH_CONCURRENCY || 4);
  if (!org) throw new Error("Provide --org or set GITHUB_ORG.");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) throw new Error("Concurrency must be between 1 and 12.");
  const report = await runTestHealthAudit({ org, dataDirectory, concurrency,
    onProgress: ({ current, total }) => total && console.log(`[test-health] ${current}/${total} repositories`) });
  console.log(`Test-health audit complete: ${report.summary.repositories} repos · ${report.summary.runsInCi} run in CI · ${report.summary.presentButNotRunning} tests not running · ${report.summary.noTests} no tests`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => { console.error(`Test-health audit failed: ${error.message}`); process.exitCode = 1; });
}
