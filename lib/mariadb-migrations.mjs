import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { mariaDbConfigured, withMariaDbConnection } from "./mariadb.mjs";

const defaultMigrationDirectory = fileURLToPath(new URL("../db/migrations", import.meta.url));

export function parseMigrationStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

function checksum(content) {
  return createHash("sha256").update(content).digest("hex");
}

export async function migrateMariaDb({ migrationDirectory = defaultMigrationDirectory } = {}) {
  if (!mariaDbConfigured()) return { configured: false, applied: [] };
  return withMariaDbConnection(async (connection) => {
    const lock = await connection.query("SELECT GET_LOCK('backlog_atlas_schema_migrations', 30) AS acquired");
    if (Number(lock[0].acquired) !== 1) throw new Error("Could not acquire the MariaDB migration lock.");
    try {
      await connection.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(255) NOT NULL PRIMARY KEY,
        checksum CHAR(64) NOT NULL,
        applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      const files = (await readdir(migrationDirectory)).filter((name) => /^\d+.*\.sql$/.test(name)).sort();
      const applied = [];
      for (const name of files) {
        const version = basename(name, ".sql");
        const content = await readFile(join(migrationDirectory, name), "utf8");
        const digest = checksum(content);
        const existing = await connection.query("SELECT checksum FROM schema_migrations WHERE version = ?", [version]);
        if (existing.length) {
          if (existing[0].checksum !== digest) throw new Error(`Migration ${version} changed after it was applied.`);
          continue;
        }
        for (const statement of parseMigrationStatements(content)) await connection.query(statement);
        await connection.query("INSERT INTO schema_migrations (version, checksum) VALUES (?, ?)", [version, digest]);
        applied.push(version);
      }
      return { configured: true, applied };
    } finally {
      await connection.query("SELECT RELEASE_LOCK('backlog_atlas_schema_migrations')");
    }
  });
}
