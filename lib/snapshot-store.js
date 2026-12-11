import { readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { summarizePeople } from "./summaries.js";
import { auditReport, compareSnapshots, computeSummary } from "./report-core.js";
import { loadBacklogHistoryFromMariaDb } from "./mariadb-report-store.js";

const defaultDataDirectory = fileURLToPath(new URL("../data", import.meta.url));

export function validateSnapshot(snapshot) {
  const errors = [];
  if (!snapshot || typeof snapshot !== "object") errors.push("snapshot must be an object");
  if (!snapshot?.org || typeof snapshot.org !== "string") errors.push("org is required");
  if (!snapshot?.generatedAt || Number.isNaN(Date.parse(snapshot.generatedAt))) errors.push("generatedAt must be an ISO date");
  if (!Array.isArray(snapshot?.repositories)) errors.push("repositories must be an array");
  if (!snapshot?.summary || typeof snapshot.summary !== "object") errors.push("summary is required");

  if (!Array.isArray(snapshot?.people)) {
    errors.push("people must be an array");
  } else {
    for (const [index, person] of snapshot.people.entries()) {
      if (typeof person?.id !== "string" || !person.id || !Array.isArray(person.items)) {
        errors.push(`people[${index}] is invalid`);
      }
    }
  }

  if (errors.length) {
    throw new Error(`Invalid backlog snapshot: ${errors.join("; ")}`);
  }
  return snapshot;
}

export function prepareSnapshot(snapshot, fileName = "", previous = null) {
  validateSnapshot(snapshot);
  const normalizedPeople = summarizePeople(snapshot.people.map((person) => ({
    ...person,
    id: person.id === "unknown" ? "unowned-pr" : person.id,
    login: person.id === "unknown" ? "unowned-pr" : person.login,
    name: person.id === "unknown" ? "Unowned PRs" : person.name,
    avatarUrl: person.id === "unassigned" || person.id === "unknown" || person.id === "unowned-pr" || person.id.startsWith("team-")
      ? ""
      : person.avatarUrl
  })));
  const prepared = {
    ...snapshot,
    source: "snapshot",
    summary: computeSummary(normalizedPeople),
    snapshot: {
      fileName,
      loadedAt: new Date().toISOString()
    },
    people: normalizedPeople
  };
  prepared.audit = auditReport(prepared);
  prepared.trend = compareSnapshots(prepared, previous);
  return prepared;
}

function snapshotNameTime(name) {
  const match = name.match(/-(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})(?:-(\d{3}))?Z\.json$/i);
  if (!match) return 0;
  return Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5] || "000"}Z`) || 0;
}

async function readSnapshotCandidates(dataDirectory, { org = "", limit = 20 } = {}) {
  let names;
  try {
    names = await readdir(dataDirectory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  const normalizedOrg = org.toLowerCase();
  const isScopedName = (name) => !normalizedOrg
    || name.toLowerCase() === `${normalizedOrg}.json`
    || name.toLowerCase().startsWith(`${normalizedOrg}-`);
  const candidates = await Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .map(async (name) => {
        const path = resolve(dataDirectory, name);
        const metadata = await stat(path).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!metadata?.isFile()) return null;
        return {
          name,
          path,
          modifiedAt: metadata.mtimeMs,
          namedAt: snapshotNameTime(name),
          scoped: isScopedName(name)
        };
      })
  );
  const files = candidates.filter(Boolean).sort((left, right) => {
    if (left.scoped !== right.scoped) return left.scoped ? -1 : 1;
    return (right.namedAt || right.modifiedAt) - (left.namedAt || left.modifiedAt);
  });

  const snapshots = [];
  for (const candidate of files) {
    try {
      const parsed = JSON.parse(await readFile(candidate.path, "utf8"));
      validateSnapshot(parsed);
      if (normalizedOrg && parsed.org.toLowerCase() !== normalizedOrg) continue;
      snapshots.push({ parsed, fileName: candidate.name });
      if (snapshots.length >= limit) break;
    } catch {}
  }
  return snapshots.sort((a, b) => Date.parse(b.parsed.generatedAt) - Date.parse(a.parsed.generatedAt));
}

export async function loadSnapshotHistory({ org = "", limit = 20, dataDirectory = defaultDataDirectory } = {}) {
  let databaseSnapshots = [];
  try {
    databaseSnapshots = (await loadBacklogHistoryFromMariaDb({ org, limit })).map((entry) => ({
      ...entry,
      snapshot: { fileName: `mariadb:${entry.database.cycleId}` }
    }));
  } catch (error) {
    console.warn(`[storage] MariaDB backlog read failed; using immutable files: ${error.message}`);
  }
  if (databaseSnapshots.length >= limit) return databaseSnapshots;

  const snapshots = await readSnapshotCandidates(dataDirectory, {
    org,
    limit: Math.max(0, limit - databaseSnapshots.length)
  });
  const fileSnapshots = snapshots
    .map((entry) => ({ ...entry.parsed, snapshot: { fileName: entry.fileName } }));
  const unique = new Map();
  for (const entry of [...databaseSnapshots, ...fileSnapshots]) {
    const key = `${entry.org.toLowerCase()}:${entry.generatedAt}`;
    if (!unique.has(key)) unique.set(key, entry);
  }
  return [...unique.values()]
    .sort((a, b) => Date.parse(b.generatedAt) - Date.parse(a.generatedAt))
    .slice(0, limit);
}

export async function loadLatestSnapshot({ org = "", dataDirectory = defaultDataDirectory } = {}) {
  const history = await loadSnapshotHistory({ org, limit: 2, dataDirectory });
  if (!history.length) return null;
  return prepareSnapshot(history[0], history[0].snapshot.fileName, history[1] || null);
}
