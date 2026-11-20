import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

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
