import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { excludeRemovedOrganizations, isOrganizationRemoved, mergeOrganizations, normalizeOrganization } from "./organization-registry.js";

const MINIMUM_TOKEN_LENGTH = 20;
const MAXIMUM_TOKEN_LENGTH = 512;

const defaultDirectory = () => resolve(process.env.DATA_DIR || "data");

export function githubCredentialPath(org, directory = defaultDirectory()) {
  return resolve(directory, "github-tokens", `${normalizeOrganization(org)}.token`);
}

export function normalizeGithubToken(value) {
  const token = String(value || "").trim();
  if (token.length < MINIMUM_TOKEN_LENGTH || token.length > MAXIMUM_TOKEN_LENGTH || /\s/.test(token)) {
    throw new Error("Enter a valid GitHub personal access token.");
  }
  return token;
}

async function readTokenFile(path) {
  try {
    return normalizeGithubToken(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function readStoredGithubToken(org, directory) {
  if (await isOrganizationRemoved(org, directory)) return null;
  return readTokenFile(githubCredentialPath(org, directory));
}

export async function listConfiguredGithubOrganizations(directory = defaultDirectory()) {
  try {
    const entries = await readdir(resolve(directory, "github-tokens"), { withFileTypes: true });
    return excludeRemovedOrganizations(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".token"))
      .map((entry) => entry.name.slice(0, -6)), directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function storedGithubCredentialStatus(org, directory) {
  if (await isOrganizationRemoved(org, directory)) return { configured: false, updatedAt: null };
  const path = githubCredentialPath(org, directory);
  try {
    const details = await stat(path);
    return { configured: true, updatedAt: details.mtime.toISOString() };
  } catch (error) {
    if (error.code === "ENOENT") return { configured: false, updatedAt: null };
    throw error;
  }
}

export async function saveStoredGithubToken(org, value, directory) {
  const path = githubCredentialPath(org, directory);
  const token = normalizeGithubToken(value);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${token}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(temporary, path);
  return { configured: true, updatedAt: (await stat(path)).mtime.toISOString() };
}

export async function removeStoredGithubToken(org, directory) {
  try {
    const root = directory || defaultDirectory();
    // An explicit disconnect must not be undone by a later legacy migration.
    if (await stat(resolve(root, "github-token")).catch((error) => { if (error.code !== "ENOENT") throw error; return null; })) {
      await recordLegacyMigration(root, "manual");
    }
    await unlink(githubCredentialPath(org, directory));
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function githubOrganizationForTargets(org, repositories = []) {
  const selected = normalizeOrganization(org || repositories[0]?.split("/")[0]);
  if (repositories.some((repo) => repo?.split("/")[0]?.toLowerCase() !== selected)) {
    throw new Error("All repository targets must belong to the connected organization.");
  }
  return selected;
}

async function recordLegacyMigration(directory, value) {
  try {
    await writeFile(resolve(directory, "github-token-migration"), `${value}\n`, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

// Compatibility only: a previously saved UI token is never used as a runtime fallback.
export async function migrateLegacyGithubToken({ organizations, verify, directory = defaultDirectory() }) {
  const marker = resolve(directory, "github-token-migration");
  if (await stat(marker).catch((error) => { if (error.code !== "ENOENT") throw error; return null; })) return null;
  const token = await readTokenFile(resolve(directory, "github-token"));
  if (!token) return null;
  const [org, ...others] = mergeOrganizations(organizations);
  if (!org || others.length || await isOrganizationRemoved(org, directory) || await readStoredGithubToken(org, directory)) {
    await recordLegacyMigration(directory, "manual");
    return null;
  }
  await verify(org, token);
  if (!await recordLegacyMigration(directory, org)) return null;
  await saveStoredGithubToken(org, token, directory);
  return org;
}
