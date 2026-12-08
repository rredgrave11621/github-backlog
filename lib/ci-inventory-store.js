import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const defaultDataDirectory = fileURLToPath(new URL("../data", import.meta.url));
const CLASSIFICATIONS = new Set(["has-workflow", "no-workflow"]);

export function validateCiInventory(report) {
  const errors = [];
  if (!report?.org) errors.push("org is required");
  if (!report?.generatedAt || Number.isNaN(Date.parse(report.generatedAt))) errors.push("generatedAt must be an ISO date");
  if (!Array.isArray(report?.repositories)) errors.push("repositories must be an array");
  for (const [index, repo] of (report?.repositories || []).entries()) {
    if (!CLASSIFICATIONS.has(repo.classification)) errors.push(`repositories[${index}] has an invalid classification`);
  }
  const total = Number(report?.summary?.hasWorkflow || 0) + Number(report?.summary?.noWorkflow || 0);
  if (Array.isArray(report?.repositories) && total !== report.repositories.length) errors.push("summary totals must equal repository count");
  if (errors.length) throw new Error(`Invalid CI inventory: ${errors.join("; ")}`);
  return report;
}

export async function loadLatestCiInventory({ org = "", dataDirectory = defaultDataDirectory } = {}) {
  let names;
  try { names = await readdir(dataDirectory); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  const reports = [];
  for (const name of names.filter((entry) => /^ci-inventory-.+\.json$/.test(entry))) {
    try {
      const report = validateCiInventory(JSON.parse(await readFile(join(dataDirectory, name), "utf8")));
      if (org && report.org.toLowerCase() !== org.toLowerCase()) continue;
      reports.push({ ...report, source: "snapshot", snapshot: { fileName: name, loadedAt: new Date().toISOString() } });
    } catch {}
  }
  reports.sort((a, b) => Date.parse(b.generatedAt) - Date.parse(a.generatedAt));
  return reports[0] || null;
}
