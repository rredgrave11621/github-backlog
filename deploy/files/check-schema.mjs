import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { closeMariaDbPool, withMariaDbConnection } from "./lib/mariadb.js";

try {
  const directory = new URL("./db/migrations/", import.meta.url);
  const migrations = (await readdir(directory)).filter((name) => /^\d+.*\.sql$/.test(name)).sort();
  if (migrations.length === 0) throw new Error("No database migrations were found in the dashboard image.");

  const expected = new Map(await Promise.all(migrations.map(async (file) => [
    file.slice(0, -4), createHash("sha256").update(await readFile(new URL(file, directory))).digest("hex")
  ])));
  const applied = await withMariaDbConnection((connection) => connection.query("SELECT version, checksum FROM schema_migrations"));
  if (!applied) throw new Error("MariaDB is not configured.");
  const checksums = new Map(applied.map(({ version, checksum }) => [version, checksum]));
  for (const [version, checksum] of expected) {
    if (checksums.get(version) !== checksum) {
      throw new Error(`Missing or mismatched schema update: ${version}. Enable schemaSetup.enabled or apply the release's migrations separately.`);
    }
  }
  console.log(`Database schema is current (${expected.size} migrations verified).`);
} catch (error) {
  const message = error.code === "ER_NO_SUCH_TABLE"
    ? "Database schema is not initialized. Enable schemaSetup.enabled or apply the schema updates separately."
    : error.message;
  console.error(message);
  process.exitCode = 1;
} finally {
  await closeMariaDbPool().catch(() => {});
}
