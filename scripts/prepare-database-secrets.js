import { randomBytes } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await prepareDatabaseSecrets();
    console.log("MariaDB credential files are ready.");
  } catch (error) {
    console.error(`Could not prepare MariaDB credentials: ${error.message}`);
    process.exitCode = 1;
  }
}
