import { mkdir, rename, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { collectCiInventory, renderCiInventoryMarkdown } from "../lib/ci-inventory.js";
import { listRepositories, verifyGhAuth } from "../lib/github-backlog.js";

function timestamp() { return new Date().toISOString().replaceAll(":", "").replace(/\.\d{3}Z$/, "Z"); }
async function atomicWrite(path, content) {
  const temporary = `${path}.partial-${process.pid}`;
  await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

async function main() {
  const argv = process.argv.slice(2);
  const value = (name) => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : ""; };
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: npm run ci-inventory -- --org ORG [--data-dir DIR] [--concurrency N]");
    return;
  }
  const org = value("--org") || process.env.GITHUB_ORG || "";
  const dataDirectory = resolve(value("--data-dir") || process.env.DATA_DIR || "data");
  const concurrency = Number(value("--concurrency") || process.env.GH_CONCURRENCY || 6);
  if (!org) throw new Error("Provide --org or set GITHUB_ORG.");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) throw new Error("Concurrency must be between 1 and 12.");
  await verifyGhAuth(org);
  const repositories = await listRepositories(org);
  const report = await collectCiInventory({ org, repositories, concurrency });
  await mkdir(dataDirectory, { recursive: true });
  const base = `ci-inventory-${org.toLowerCase()}-${timestamp()}`;
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const markdown = renderCiInventoryMarkdown(report);
  await atomicWrite(join(dataDirectory, `${base}.json`), json);
  await atomicWrite(join(dataDirectory, `${base}.md`), markdown);
  await atomicWrite(join(dataDirectory, "latest-ci-inventory.json"), `${JSON.stringify({ file: `${base}.json`, generatedAt: report.generatedAt }, null, 2)}\n`);
  console.log(`CI inventory complete: ${report.summary.repositories} repos · ${report.summary.hasWorkflow} have workflows · ${report.summary.noWorkflow} have no workflow`);
  console.log(join(dataDirectory, `${base}.md`));
}

main().catch((error) => { console.error(`CI inventory failed: ${error.message}`); process.exitCode = 1; });
