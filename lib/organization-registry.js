import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export function normalizeOrganization(value) {
  const organization = String(value || "").trim().toLowerCase();
  if (!/^(?!-)[a-z0-9-]{1,39}(?<!-)$/.test(organization)) {
    throw new Error("Organization must be a valid GitHub login (letters, numbers, or single hyphens; maximum 39 characters).");
  }
  return organization;
}

export function mergeOrganizations(values = []) {
  return [...new Set(values.filter(Boolean).map(normalizeOrganization))].sort();
}

const removedDirectory = (dataDirectory = process.env.DATA_DIR || "data") => resolve(dataDirectory, "removed-organizations");
const removedPath = (org, dataDirectory) => resolve(removedDirectory(dataDirectory), normalizeOrganization(org));

export async function isOrganizationRemoved(org, dataDirectory) {
  try {
    await stat(removedPath(org, dataDirectory));
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function excludeRemovedOrganizations(organizations, dataDirectory) {
  const active = mergeOrganizations(organizations);
  try {
    const removed = new Set(await readdir(removedDirectory(dataDirectory)));
    return active.filter((org) => !removed.has(org));
  } catch (error) {
    if (error.code === "ENOENT") return active;
    throw error;
  }
}

export async function markOrganizationRemoved(org, dataDirectory) {
  const path = removedPath(org, dataDirectory);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

export async function restoreRemovedOrganization(org, dataDirectory) {
  try {
    await unlink(removedPath(org, dataDirectory));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function loadOrganizationRegistry(path, fallback = []) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return mergeOrganizations([...(parsed.organizations || []), ...fallback]);
  } catch (error) {
    if (error.code === "ENOENT") return mergeOrganizations(fallback);
    throw new Error(`Invalid organization registry: ${error.message}`);
  }
}

export async function saveOrganizationRegistry(path, organizations) {
  const normalized = mergeOrganizations(organizations);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({
    version: 1,
    organizations: normalized,
    updatedAt: new Date().toISOString()
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
  return normalized;
}

export async function registerOrganization(path, organization, fallback = []) {
  const current = await loadOrganizationRegistry(path, fallback);
  const organizations = mergeOrganizations([...current, organization]);
  await saveOrganizationRegistry(path, organizations);
  return organizations;
}
