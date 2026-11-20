import { closeMariaDbPool } from "../lib/mariadb.mjs";
import { migrateMariaDb } from "../lib/mariadb-migrations.mjs";

try {
  const result = await migrateMariaDb();
  if (!result.configured) throw new Error("MariaDB is not configured. Set STORAGE_DRIVER=mariadb and the MARIADB_* variables.");
  console.log(result.applied.length ? `Applied MariaDB migrations: ${result.applied.join(", ")}` : "MariaDB schema is current.");
} catch (error) {
  console.error(`MariaDB migration failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await closeMariaDbPool();
}
