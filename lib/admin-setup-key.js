import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

function setupKeyPath(dataDirectory) {
  return join(dataDirectory, "admin-setup-key");
}

export async function readAdminSetupKey(dataDirectory) {
  try {
    const key = (await readFile(setupKeyPath(dataDirectory), "utf8")).trim();
    return /^[A-Za-z0-9_-]{43}$/.test(key) ? key : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function ensureAdminSetupKey(dataDirectory) {
  await mkdir(dataDirectory, { recursive: true });
  const key = randomBytes(32).toString("base64url");
  try {
    await writeFile(setupKeyPath(dataDirectory), `${key}\n`, { flag: "wx", mode: 0o600 });
    return key;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const existing = await readAdminSetupKey(dataDirectory);
    if (!existing) throw new Error("The administrator setup key file is invalid.");
    return existing;
  }
}
