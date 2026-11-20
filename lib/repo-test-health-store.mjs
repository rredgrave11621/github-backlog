import { readdir, readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { loadTestHealthHistoryFromMariaDb } from "./mariadb-report-store.mjs";

const defaultDataDirectory = fileURLToPath(new URL("../data", import.meta.url));

export function validateTestHealthReport(report) {
  const errors = [];
  const classifications = new Set(["runs-in-CI", "present-but-not-running", "no-tests"]);
  if (!report?.org) errors.push("org is required");
  if (!report?.generatedAt || Number.isNaN(Date.parse(report.generatedAt))) errors.push("generatedAt must be an ISO date");
  if (!report?.summary || typeof report.summary !== "object") errors.push("summary is required");
  if (!Array.isArray(report?.repositories)) errors.push("repositories must be an array");
  for (const [index, repository] of (report?.repositories || []).entries()) {
    if (!classifications.has(repository?.classification)) errors.push(`repositories[${index}] must have exactly one valid classification`);
  }
  if (report?.summary && Array.isArray(report?.repositories)) {
    const classifiedTotal = Number(report.summary.runsInCi || 0) + Number(report.summary.presentButNotRunning || 0) + Number(report.summary.noTests || 0);
    if (classifiedTotal !== report.repositories.length) errors.push("three-way classification totals must equal repository count");
  }
  if (errors.length) throw new Error(`Invalid test-health report: ${errors.join("; ")}`);
  return report;
}

export async function loadLatestTestHealth({ org = "", dataDirectory = defaultDataDirectory } = {}) {
  try {
    const database = await loadTestHealthHistoryFromMariaDb({ org, limit: 1 });
    if (database.length) return {
      ...database[0],
      source: "database",
      snapshot: { fileName: `mariadb:${database[0].database.cycleId}`, loadedAt: new Date().toISOString() }
    };
  } catch (error) {
    console.warn(`[storage] MariaDB test-health read failed; using bounded immutable-file fallback: ${error.message}`);
  }

  let names;
  try {
    names = (await readdir(dataDirectory)).filter((entry) => entry.startsWith("test-health-") && entry.endsWith(".json"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const candidates = await Promise.all(names.map(async (name) => {
    try {
      return { name, modifiedAt: (await stat(join(dataDirectory, name))).mtimeMs };
    } catch {
      return { name, modifiedAt: 0 };
    }
  }));
  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt || b.name.localeCompare(a.name));
  const reports = [];
  for (const { name } of candidates.slice(0, 40)) {
    try {
      const parsed = JSON.parse(await readFile(join(dataDirectory, name), "utf8"));
      validateTestHealthReport(parsed);
      if (org && parsed.org.toLowerCase() !== org.toLowerCase()) continue;
      reports.push({ ...parsed, source: "snapshot", snapshot: { fileName: name, loadedAt: new Date().toISOString() } });
    } catch {}
  }
  reports.sort((a, b) => Date.parse(b.generatedAt) - Date.parse(a.generatedAt));
  return reports[0] || null;
}
