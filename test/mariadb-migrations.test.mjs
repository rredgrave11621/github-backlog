import test from "node:test";
import assert from "node:assert/strict";
import { parseMigrationStatements } from "../lib/mariadb-migrations.mjs";
import { backlogCycleId } from "../lib/mariadb-report-store.mjs";
import { mariaDbConfigured } from "../lib/mariadb.mjs";

test("MariaDB storage is opt-in and file mode always disables it", () => {
  assert.equal(mariaDbConfigured({}), false);
  assert.equal(mariaDbConfigured({ MARIADB_HOST: "db" }), true);
  assert.equal(mariaDbConfigured({ STORAGE_DRIVER: "mariadb" }), true);
  assert.equal(mariaDbConfigured({ STORAGE_DRIVER: "file", MARIADB_HOST: "db" }), false);
});

test("migration SQL is separated into deterministic statements", () => {
  assert.deepEqual(parseMigrationStatements("CREATE TABLE one (id INT);\nCREATE TABLE two (id INT);\n"), [
    "CREATE TABLE one (id INT)",
    "CREATE TABLE two (id INT)"
  ]);
});

test("standalone backlog cycle IDs are stable", () => {
  assert.equal(backlogCycleId({ org: "Example Org", generatedAt: "2026-08-10T07:05:12.565Z" }), "backlog-example-org-2026-08-10T070512Z");
});
