import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureAdminSetupKey, readAdminSetupKey } from "../lib/admin-setup-key.js";
import { prepareDatabaseSecrets } from "../scripts/prepare-database-secrets.js";

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "backlog-first-run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("fresh database credentials are random and kept when Compose is run again", async (t) => {
  const temporary = await temporaryDirectory(t);
  const directory = join(temporary, "secrets");
  const dataDirectory = join(temporary, "database");
  await prepareDatabaseSecrets({ directory, dataDirectory, env: {} });
  const appPath = join(directory, "app-password");
  const rootPath = join(directory, "root-password");
  const app = await readFile(appPath, "utf8");
  const root = await readFile(rootPath, "utf8");
  assert.match(app, /^[a-f0-9]{64}$/);
  assert.match(root, /^[a-f0-9]{64}$/);
  assert.notEqual(app, root);
  assert.equal((await stat(rootPath)).mode & 0o777, 0o400);
  await mkdir(join(dataDirectory, "mysql"), { recursive: true });
  await prepareDatabaseSecrets({ directory, dataDirectory, env: {} });
  assert.equal(await readFile(appPath, "utf8"), app);
  assert.equal(await readFile(rootPath, "utf8"), root);
});

test("initializing secret files for a legacy volume preserves its credentials", async (t) => {
  const temporary = await temporaryDirectory(t);
  const dataDirectory = join(temporary, "database");
  await mkdir(join(dataDirectory, "mysql"), { recursive: true });
  const defaults = join(temporary, "legacy-defaults");
  await prepareDatabaseSecrets({ directory: defaults, dataDirectory, env: {} });
  assert.equal(await readFile(join(defaults, "app-password"), "utf8"), "backlog-atlas-local");
  const custom = join(temporary, "legacy-custom");
  await prepareDatabaseSecrets({
    directory: custom,
    dataDirectory,
    env: { MARIADB_PASSWORD: "custom-app-test", MARIADB_ROOT_PASSWORD: "custom-root-test" }
  });
  assert.equal(await readFile(join(custom, "app-password"), "utf8"), "custom-app-test");
  assert.equal(await readFile(join(custom, "root-password"), "utf8"), "custom-root-test");
});

test("the administrator setup key is persisted privately across restarts", async (t) => {
  const directory = await temporaryDirectory(t);
  assert.equal(await readAdminSetupKey(directory), null);
  const key = await ensureAdminSetupKey(directory);
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await readAdminSetupKey(directory), key);
  assert.equal(await ensureAdminSetupKey(directory), key);
  assert.equal((await stat(join(directory, "admin-setup-key"))).mode & 0o777, 0o600);
});
