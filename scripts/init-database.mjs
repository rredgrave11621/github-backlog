import { closeMariaDbPool } from "../lib/mariadb.mjs";
import { migrateMariaDb } from "../lib/mariadb-migrations.mjs";
import { importJsonHistory } from "./import-json-history.mjs";

try {
  const migration = await migrateMariaDb();
  const history = await importJsonHistory();
  for (const warning of history.warnings) console.warn(`Warning: ${warning}`);
  console.log(`MariaDB initialized: ${migration.applied.length} migrations applied · ${history.imported} report cycles indexed · ${history.importedStandalone} standalone backlog snapshots indexed · ${history.skippedTestHealth} invalid legacy test-health artifacts skipped.`);
} catch (error) {
  console.error(`MariaDB initialization failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await closeMariaDbPool();
}
