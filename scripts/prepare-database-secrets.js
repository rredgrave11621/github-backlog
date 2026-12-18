import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { createSecureContext } from "node:tls";
import { pathToFileURL } from "node:url";

const legacyDefaults = {
  "app-password": "backlog-atlas-local",
  "root-password": "backlog-atlas-root-local"
};

async function databaseAlreadyInitialized(dataDirectory) {
  try {
    return (await stat(join(dataDirectory, "mysql"))).isDirectory();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function prepareDatabaseSecrets({
  directory = "/run/backlog-atlas-db",
  dataDirectory = "/var/lib/mysql",
  env = process.env
} = {}) {
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const initialized = await databaseAlreadyInitialized(dataDirectory);
  for (const [file, variable, mode] of [
    ["app-password", "MARIADB_PASSWORD", 0o444],
    ["root-password", "MARIADB_ROOT_PASSWORD", 0o400]
  ]) {
    const value = env[variable] || (initialized ? legacyDefaults[file] : randomBytes(32).toString("hex"));
    try {
      await writeFile(join(directory, file), value, { encoding: "utf8", mode, flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

export async function storeExternalDatabaseSecret({ directory = "/run/backlog-atlas-db", kind, input }) {
  const file = kind === "password" ? "external-app-password" : kind === "ca" ? "external-ca.pem" : null;
  if (!file) throw new Error("Choose --external-password or --external-ca.");
  const value = input.trim();
  if (!value) throw new Error("Provide the external database credential on standard input.");
  if (kind === "ca") {
    if (!value.includes("-----BEGIN CERTIFICATE-----")) throw new Error("Provide a PEM-encoded CA certificate.");
    createSecureContext({ ca: value });
  }
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const temporary = join(directory, `.${file}-${randomBytes(12).toString("hex")}`);
  await writeFile(temporary, value, { encoding: "utf8", mode: 0o444, flag: "wx" });
  try {
    await rename(temporary, join(directory, file));
  } finally {
    await rm(temporary, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const option = process.argv[2];
    if (option === "--external-password" || option === "--external-ca") {
      const kind = option === "--external-password" ? "password" : "ca";
      await storeExternalDatabaseSecret({ kind, input: await text(process.stdin) });
      console.log(kind === "password" ? "External MariaDB password is ready." : "External MariaDB CA is ready.");
    } else if (!option) {
      await prepareDatabaseSecrets();
      console.log("MariaDB credential files are ready.");
    } else {
      throw new Error("Choose --external-password or --external-ca, or omit the option for the bundled database.");
    }
  } catch (error) {
    console.error(`Could not prepare MariaDB credentials: ${error.message}`);
    process.exitCode = 1;
  }
}
