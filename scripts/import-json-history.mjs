import { readdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { closeMariaDbPool } from "../lib/mariadb.mjs";
import { migrateMariaDb } from "../lib/mariadb-migrations.mjs";
import { persistReportCycle } from "../lib/mariadb-report-store.mjs";
import { backlogCycleId } from "../lib/mariadb-report-store.mjs";

async function readJson(path, required = true) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (!required && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function importJsonHistory({ dataDirectory = resolve(process.env.DATA_DIR || "data") } = {}) {
  await migrateMariaDb();
  const cyclesDirectory = join(dataDirectory, "cycles");
  let directories = [];
  try {
    directories = (await readdir(cyclesDirectory, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let imported = 0;
  let importedStandalone = 0;
  let skippedTestHealth = 0;
  const warnings = [];
  const cycleBacklogKeys = new Set();
  for (const cycleId of directories) {
    const directory = join(cyclesDirectory, cycleId);
    const [backlog, testHealth, summaries] = await Promise.all([
      readJson(join(directory, "backlog.json"), false),
      readJson(join(directory, "test-health.json"), false),
      readJson(join(directory, "summaries.json"), false)
    ]);
    if (!backlog && !testHealth) continue;
    if (backlog?.org && backlog?.generatedAt) cycleBacklogKeys.add(`${backlog.org.toLowerCase()}:${backlog.generatedAt}`);
    const validClassifications = new Set(["runs-in-CI", "present-but-not-running", "no-tests"]);
    const validTestHealth = testHealth && Array.isArray(testHealth.repositories)
      && testHealth.repositories.every((repository) => validClassifications.has(repository.classification));
    if (testHealth && !validTestHealth) {
      skippedTestHealth += 1;
      warnings.push(`${cycleId}: ignored legacy test-health data with incomplete classifications`);
    }
    if (!backlog && !validTestHealth) continue;
    try {
      await persistReportCycle({ cycleId, backlog, testHealth: validTestHealth ? testHealth : null, summaries });
      imported += 1;
    } catch (error) {
      warnings.push(`${cycleId}: ${error.message}`);
    }
  }
  let topLevelNames = [];
  try {
    topLevelNames = await readdir(dataDirectory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const name of topLevelNames.filter((entry) => entry.endsWith(".json"))) {
    if (/^(test-health-|ci-inventory-|latest-|backlog-refresh-|backlog-organizations|delivery-schedule)/.test(name)) continue;
    try {
      const backlog = await readJson(join(dataDirectory, name));
      const valid = backlog?.org && backlog?.generatedAt && Array.isArray(backlog.repositories)
        && Array.isArray(backlog.people) && backlog.summary && typeof backlog.summary === "object";
      if (!valid || cycleBacklogKeys.has(`${backlog.org.toLowerCase()}:${backlog.generatedAt}`)) continue;
      await persistReportCycle({ cycleId: backlogCycleId(backlog), backlog });
      importedStandalone += 1;
    } catch (error) {
      warnings.push(`${name}: ${error.message}`);
    }
  }
  return { imported, importedStandalone, skippedTestHealth, warnings };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const index = process.argv.indexOf("--data-dir");
    const dataDirectory = resolve(index >= 0 ? process.argv[index + 1] : process.env.DATA_DIR || "data");
    const result = await importJsonHistory({ dataDirectory });
    for (const warning of result.warnings) console.warn(`Warning: ${warning}`);
    console.log(`MariaDB history import complete: ${result.imported} cycles indexed · ${result.importedStandalone} standalone backlog snapshots indexed · ${result.skippedTestHealth} invalid legacy test-health artifacts skipped.`);
  } catch (error) {
    console.error(`MariaDB history import failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await closeMariaDbPool();
  }
}
