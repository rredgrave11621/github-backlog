import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { rootCertificates } from "node:tls";
import { ensureAdminSetupKey, readAdminSetupKey } from "../lib/admin-setup-key.js";
import { mariaDbConfig } from "../lib/mariadb.js";
import { prepareDatabaseSecrets, storeExternalDatabaseSecret } from "../scripts/prepare-database-secrets.js";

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

test("external credentials stay separate from the bundled password and support verified TLS", async (t) => {
  const directory = await temporaryDirectory(t);
  const bundledPasswordFile = join(directory, "app-password");
  const externalPasswordFile = join(directory, "external-app-password");
  const caFile = join(directory, "external-ca.pem");
  await prepareDatabaseSecrets({ directory, dataDirectory: join(directory, "database"), env: { MARIADB_PASSWORD: "bundled-test" } });
  await storeExternalDatabaseSecret({ directory, kind: "password", input: "old-external-test\n" });
  await storeExternalDatabaseSecret({ directory, kind: "password", input: "external-test\n" });
  await storeExternalDatabaseSecret({ directory, kind: "ca", input: rootCertificates[0] });
  const shared = {
    STORAGE_DRIVER: "mariadb",
    MARIADB_HOST: "mariadb",
    MARIADB_PORT: "3306",
    MARIADB_DATABASE: "local_atlas",
    MARIADB_PASSWORD_FILE: bundledPasswordFile,
    MARIADB_EXTERNAL_HOST: "db.example",
    MARIADB_EXTERNAL_PORT: "3307",
    MARIADB_EXTERNAL_DATABASE: "remote_atlas",
    MARIADB_EXTERNAL_PASSWORD_FILE: externalPasswordFile,
    MARIADB_EXTERNAL_CA_FILE: caFile
  };
  const local = await mariaDbConfig({ ...shared, MARIADB_BUNDLED_ENABLED: "1" });
  assert.equal(local.host, "mariadb");
  assert.equal(local.database, "local_atlas");
  assert.equal(local.password, "bundled-test");
  assert.equal(local.ssl, undefined);
  const external = await mariaDbConfig({ ...shared, MARIADB_BUNDLED_ENABLED: "0" });
  assert.equal(external.host, "db.example");
  assert.equal(external.port, 3307);
  assert.equal(external.database, "remote_atlas");
  assert.equal(external.password, "external-test");
  assert.deepEqual(external.ssl, { rejectUnauthorized: true, ca: rootCertificates[0].trim() });
  assert.equal(await readFile(bundledPasswordFile, "utf8"), "bundled-test");
});

test("external mode fails closed if the endpoint or credential is missing", async (t) => {
  const directory = await temporaryDirectory(t);
  const env = {
    STORAGE_DRIVER: "mariadb",
    MARIADB_BUNDLED_ENABLED: "0",
    MARIADB_EXTERNAL_HOST: "db.example",
    MARIADB_EXTERNAL_DATABASE: "remote_atlas",
    MARIADB_EXTERNAL_PASSWORD_FILE: join(directory, "missing")
  };
  await assert.rejects(mariaDbConfig({ ...env, MARIADB_EXTERNAL_HOST: "" }), /MARIADB_EXTERNAL_HOST/);
  await assert.rejects(mariaDbConfig({ ...env, MARIADB_EXTERNAL_PORT: "66000" }), /MARIADB_EXTERNAL_PORT/);
  await assert.rejects(mariaDbConfig(env), /External MariaDB password is missing/);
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
