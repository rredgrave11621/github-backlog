import { lstat, realpath, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withMariaDbTransaction } from "./mariadb.js";

export const artifactGraceMs = 24 * 60 * 60_000;

const missing = (error) => error.code === "ENOENT";
const runStamp = (date) => new Date(date).toISOString().replaceAll(":", "").replace(/\.\d{3}Z$/, "Z");
const slug = (name) => String(name).toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-|-$/g, "");

function pathInsideArtifactRoot(root, path) {
  if (!path || !isAbsolute(path) || resolve(path) !== path) return null;
  const parts = relative(root, path).split(sep);
  if (parts.length !== 3 || !/^[a-z0-9][a-z0-9_.-]*$/.test(parts[0])
      || !/^\d{4}-\d{2}-\d{2}T\d{6}Z$/.test(parts[1])
      || !/^(?:report\.json|[a-z0-9_.-]+-[a-f0-9]{16}-linux-[a-z0-9_.-]+\.trivy\.json)$/.test(parts[2])) return null;
  return path;
}

function fileForRun(root, row, name) {
  return pathInsideArtifactRoot(root, join(root, slug(row.org), runStamp(row.started_at), name));
}

async function localArtifact(path) {
  const info = await lstat(path).catch((error) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!info?.isFile()) return null;
  const canonical = await realpath(path).catch((error) => {
    if (missing(error)) return null;
    throw error;
  });
  return canonical === path ? info : null; // Never follow symlinked files or parent directories.
}

async function retentionInputs() {
  const data = await withMariaDbTransaction(async (connection) => {
    const runs = await connection.query(
      `SELECT s.id AS run_id, o.login AS org, s.started_at, s.platform,
              r.id IS NOT NULL AS request_known,
              JSON_UNQUOTE(JSON_EXTRACT(r.request_options_json, '$.packageName')) AS requested_package,
              i.package_name, i.artifact_path, i.scanned_at
       FROM container_scan_runs s JOIN organizations o ON o.id=s.organization_id
       LEFT JOIN refresh_requests r ON r.id=s.request_id
       LEFT JOIN container_image_scan_results i ON i.run_id=s.id
       WHERE s.status IN ('completed','completed_with_errors')
       ORDER BY s.completed_at DESC, s.id DESC`);
    const current = await connection.query(
      `SELECT JSON_UNQUOTE(JSON_EXTRACT(result_json, '$.artifactPath')) AS artifact_path
       FROM container_image_current WHERE JSON_TYPE(JSON_EXTRACT(result_json, '$.artifactPath'))='STRING'`);
    return { runs, currentPaths: current.map((row) => row.artifact_path) };
  });
  if (!data) throw new Error("MariaDB scan history is required to identify superseded artifacts safely.");
  return data;
}

export async function planContainerArtifactRetention(root, { runs, currentPaths }, { now = Date.now(), inspect = localArtifact } = {}) {
  const cutoff = now - artifactGraceMs;
  const protectedPaths = new Set();
  const newestRuns = new Map();
  const rawByPackage = new Map();
  const records = new Set();
  const protect = (path) => {
    if (!path) return;
    protectedPaths.add(path);
    protectedPaths.add(join(dirname(path), "report.json"));
  };

  for (const path of currentPaths) protect(pathInsideArtifactRoot(root, path));
  for (const row of runs) {
    const manifest = fileForRun(root, row, "report.json");
    const raw = pathInsideArtifactRoot(root, row.artifact_path);
    // Only trust raw paths that match their run's exact directory and expected filename suffix.
    const artifact = raw && manifest && dirname(raw) === dirname(manifest) && basename(raw).endsWith(".trivy.json") ? raw : null;
    if (!row.request_known) {
      protect(manifest);
      protect(artifact);
      continue;
    }
    const scopeKey = JSON.stringify([row.org.toLowerCase(), row.platform, row.requested_package || null]);
    if (!newestRuns.has(scopeKey)) newestRuns.set(scopeKey, row.run_id);
    const latestForScope = newestRuns.get(scopeKey) === row.run_id;
    if (manifest) records.add(manifest);
    if (latestForScope) {
      protect(manifest);
      if (!row.requested_package) protect(artifact); // Preserve the complete latest organization-wide baseline.
    }
    if (!artifact || !row.package_name) continue;
    records.add(artifact);
    const key = JSON.stringify([row.org.toLowerCase(), row.package_name.toLowerCase(), row.platform]);
    if (!rawByPackage.has(key)) rawByPackage.set(key, []);
    rawByPackage.get(key).push({ path: artifact, at: new Date(row.scanned_at).getTime() });
  }

  for (const artifacts of rawByPackage.values()) {
    artifacts.sort((left, right) => right.at - left.at);
    for (const { path } of artifacts) {
      if (await inspect(path)) {
        protect(path); // A failed scan or missing file cannot displace the last usable raw result.
        break;
      }
    }
  }

  const candidates = [];
  let bytes = 0;
  for (const path of records) {
    if (protectedPaths.has(path)) continue;
    const info = await inspect(path);
    if (info && info.mtimeMs < cutoff) {
      candidates.push({ path, bytes: info.size, dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs });
      bytes += info.size;
    }
  }
  return { candidates, bytes, protectedCount: protectedPaths.size };
}

export async function pruneContainerArtifacts({ dataDirectory, apply = false } = {}) {
  if (!dataDirectory) throw new Error("The data directory is required for artifact retention.");
  const root = join(resolve(dataDirectory), "container-security");
  const info = await lstat(root).catch((error) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!info) return { apply, candidates: 0, eligibleBytes: 0, removed: 0, removedBytes: 0 };
  if (!info.isDirectory() || await realpath(root) !== root) throw new Error("Trivy artifact root must be a regular, non-symlinked directory.");
  const plan = await planContainerArtifactRetention(root, await retentionInputs());
  let removed = 0;
  let removedBytes = 0;
  const emptiedDirs = new Set();
  if (apply) {
    for (const candidate of plan.candidates) {
      const now = await localArtifact(candidate.path);
      if (!now || now.dev !== candidate.dev || now.ino !== candidate.ino || now.mtimeMs !== candidate.mtimeMs) continue;
      const deleted = await unlink(candidate.path).then(() => true, (error) => {
        if (missing(error)) return false;
        throw error;
      });
      if (!deleted) continue;
      removed += 1;
      removedBytes += now.size;
      emptiedDirs.add(dirname(candidate.path));
    }
    for (const dir of emptiedDirs) {
      await rmdir(dir).catch((error) => { if (!missing(error) && error.code !== "ENOTEMPTY") throw error; });
    }
  }
  return { apply, candidates: plan.candidates.length, eligibleBytes: plan.bytes, protectedCount: plan.protectedCount, removed, removedBytes };
}
