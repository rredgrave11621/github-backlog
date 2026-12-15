import { randomUUID } from "node:crypto";
import { mariaDbConfigured, withMariaDbConnection, withMariaDbTransaction } from "./mariadb.js";
import { joinContainerInventory, mergeContainerImageResults, summarizeContainerImages } from "./container-security.js";

export const defaultContainerScanSchedule = Object.freeze({
  enabled: true,
  cooldownHours: 12,
  updatedAt: null
});

function iso(value) { return value ? new Date(value).toISOString() : null; }
function json(value) { return JSON.stringify(value ?? null); }
function parsedJson(value) {
  if (!value) return null;
  return typeof value === "string" ? JSON.parse(value) : value;
}

export function normalizeContainerPackageName(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const packageName = String(value).trim();
  if (packageName.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(packageName)) {
    throw new Error("Choose a valid GHCR package name.");
  }
  return packageName;
}

function requestFromRow(row) {
  if (!row) return null;
  const options = parsedJson(row.request_options_json) || {};
  return {
    id: row.id,
    status: row.status,
    source: row.request_source,
    requestedAt: iso(row.requested_at),
    startedAt: iso(row.started_at),
    completedAt: iso(row.completed_at),
    progress: row.progress_total === null ? null : { current: Number(row.progress_current || 0), total: Number(row.progress_total || 0) },
    error: row.error_message || null,
    packageName: options.packageName || null
  };
}

export function validateContainerScanSchedule(value) {
  if (!value || typeof value !== "object") throw new Error("Container scan schedule must be an object.");
  const cooldownHours = Number(value.cooldownHours ?? defaultContainerScanSchedule.cooldownHours);
  if (!Number.isInteger(cooldownHours) || cooldownHours < 1 || cooldownHours > 168) {
    throw new Error("Cooldown must be a whole number from 1 to 168 hours.");
  }
  return { enabled: Boolean(value.enabled), cooldownHours, updatedAt: new Date().toISOString() };
}

export function selectDueContainerImage(images, cooldownHours, attempts = new Map(), referenceTime = new Date()) {
  const hours = Number(cooldownHours);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error("Cooldown must be a whole number from 1 to 168 hours.");
  const now = new Date(referenceTime).getTime();
  const cutoff = now - (hours * 60 * 60 * 1000);
  return images
    .map((image) => {
      const attemptAt = attempts.get(String(image.packageName || "").toLowerCase());
      const lastAt = Math.max(Date.parse(image.checkedAt || image.scannedAt || "") || 0, Date.parse(attemptAt || "") || 0);
      return { image, lastAt };
    })
    .filter((entry) => entry.image?.packageName && entry.lastAt <= cutoff)
    .sort((a, b) => a.lastAt - b.lastAt || String(a.image.packageName).localeCompare(String(b.image.packageName)))
    .map((entry) => ({
      ...entry.image,
      lastAttemptAt: entry.lastAt ? new Date(entry.lastAt).toISOString() : null,
      nextScanAt: entry.lastAt ? new Date(entry.lastAt + (hours * 60 * 60 * 1000)).toISOString() : new Date(referenceTime).toISOString()
    }))[0] || null;
}

async function upsertOrganization(connection, org) {
  const result = await connection.query(
    `INSERT INTO organizations (login) VALUES (?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), enabled = TRUE, updated_at = UTC_TIMESTAMP(3)`, [org]);
  return Number(result.insertId);
}

async function loadContainerBaseline(connection, organizationId, summaryOnly = false) {
  // Keep evidence in its normalized tables until a browser actually opens it.
  const projection = summaryOnly ? "JSON_REMOVE(s.report_json, '$.images')" : "s.report_json";
  const runs = await connection.query(
    `SELECT s.id, ${projection} AS report_json FROM container_scan_runs s JOIN refresh_requests r ON r.id=s.request_id
     WHERE s.organization_id=? AND s.status IN ('completed','completed_with_errors')
       AND JSON_EXTRACT(r.request_options_json, '$.packageName') IS NULL
     ORDER BY s.completed_at DESC, s.id DESC LIMIT 1`, [organizationId]);
  return runs[0] || null;
}

function compactBaselineImage(row) {
  const counts = {
    CRITICAL: Number(row.critical_count), HIGH: Number(row.high_count), MEDIUM: Number(row.medium_count),
    LOW: Number(row.low_count), UNKNOWN: Number(row.unknown_count)
  };
  const fixableCount = Number(row.fixable_count);
  return {
    packageName: row.package_name, repository: row.repository_full_name, digest: row.image_digest,
    tags: parsedJson(row.tags_json), platform: row.platform, risk: row.risk, counts, fixableCount,
    findingCount: Number(row.finding_count), unfixedPriorityCount: Math.max(0, counts.CRITICAL + counts.HIGH - fixableCount),
    error: row.error_message, scannedAt: iso(row.scanned_at)
  };
}

async function loadContainerImagesForOrganization(connection, organizationId, summaryOnly = false) {
  const run = await loadContainerBaseline(connection, organizationId, summaryOnly);
  const baseline = parsedJson(run?.report_json);
  const baselineImages = summaryOnly && run ? (await connection.query(
    `SELECT package_name, repository_full_name, image_digest, tags_json, platform, risk,
            critical_count, high_count, medium_count, low_count, unknown_count, fixable_count,
            finding_count, error_message, scanned_at FROM container_image_scan_results WHERE run_id=?`, [run.id]
  )).map(compactBaselineImage) : baseline?.images || [];
  const projection = summaryOnly ? "JSON_REMOVE(result_json, '$.findings')" : "result_json";
  const current = await connection.query(
    `SELECT ${projection} AS result_json, trivy_version, vulnerability_db_updated_at, scanned_at
     FROM container_image_current WHERE organization_id=? ORDER BY scanned_at DESC`,
    [organizationId]);
  const inventory = await connection.query(
    "SELECT packages_json, collected_at FROM container_package_inventories WHERE organization_id=?", [organizationId]);
  const packages = parsedJson(inventory[0]?.packages_json);
  const previouslyUntagged = (baseline?.packagesWithoutTaggedImage || []).map((packageName) => ({
    packageName, risk: "no_tag", checkedAt: baseline.generatedAt
  }));
  const images = mergeContainerImageResults(
    [...baselineImages, ...previouslyUntagged], current.map((row) => parsedJson(row.result_json))
  );
  return {
    baseline, current, inventoryCollectedAt: iso(inventory[0]?.collected_at),
    images: joinContainerInventory(packages, images)
  };
}

export async function listDueContainerInventories(cutoff) {
  return withMariaDbConnection(async (connection) => {
    const rows = await connection.query(
      `SELECT o.login FROM organizations o LEFT JOIN container_package_inventories i ON i.organization_id=o.id
       WHERE o.enabled=TRUE AND (i.collected_at IS NULL OR i.collected_at<?) ORDER BY o.login`, [cutoff]);
    return rows.map((row) => row.login);
  });
}

export async function saveContainerInventory(org, packages) {
  return withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, org);
    await connection.query(
      `INSERT INTO container_package_inventories (organization_id, packages_json, collected_at)
       VALUES (?, ?, UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE
       packages_json=VALUES(packages_json), collected_at=VALUES(collected_at)`, [organizationId, json(packages)]);
  });
}

async function loadContainerPackageAttempts(connection, organizationId) {
  const rows = await connection.query(
    `SELECT request_options_json, COALESCE(completed_at, started_at, requested_at) AS attempted_at
     FROM refresh_requests
     WHERE organization_id=? AND report_kind='container-security' AND request_options_json IS NOT NULL
     ORDER BY requested_at DESC LIMIT 2000`, [organizationId]);
  const attempts = new Map();
  for (const row of rows) {
    const packageName = parsedJson(row.request_options_json)?.packageName;
    if (!packageName) continue;
    const key = String(packageName).toLowerCase();
    const attemptedAt = iso(row.attempted_at);
    if (!attempts.has(key) || Date.parse(attemptedAt) > Date.parse(attempts.get(key))) attempts.set(key, attemptedAt);
  }
  return attempts;
}

export async function loadContainerScanStatus(org) {
  if (!mariaDbConfigured()) throw new Error("MariaDB is required for container scanning.");
  return withMariaDbConnection(async (connection) => {
    const schedules = await connection.query(
      `SELECT s.enabled, s.cooldown_hours, s.updated_at
       FROM container_scan_schedules s JOIN organizations o ON o.id = s.organization_id WHERE o.login = ?`, [org]);
    const requests = await connection.query(
      `SELECT r.id, r.status, r.request_source, r.requested_at, r.started_at, r.completed_at,
              r.progress_current, r.progress_total, r.error_message, r.request_options_json
       FROM refresh_requests r JOIN organizations o ON o.id = r.organization_id
       WHERE o.login = ? AND r.report_kind = 'container-security'
       ORDER BY r.requested_at DESC, r.id DESC LIMIT 1`, [org]);
    const latestResults = await connection.query(
      `SELECT c.package_name, c.scanned_at
       FROM container_image_current c JOIN organizations o ON o.id = c.organization_id
       WHERE o.login = ? ORDER BY c.scanned_at DESC, c.package_name ASC LIMIT 1`, [org]);
    const inventory = await connection.query(
      `SELECT i.collected_at FROM container_package_inventories i JOIN organizations o ON o.id=i.organization_id
       WHERE o.login=?`, [org]);
    const schedule = schedules.length ? {
      enabled: Boolean(schedules[0].enabled), cooldownHours: Number(schedules[0].cooldown_hours),
      updatedAt: iso(schedules[0].updated_at)
    } : { ...defaultContainerScanSchedule };
    const latestResult = latestResults.length ? {
      packageName: latestResults[0].package_name,
      scannedAt: iso(latestResults[0].scanned_at)
    } : null;
    return { org, schedule, request: requestFromRow(requests[0]), latestResult, inventoryCollectedAt: iso(inventory[0]?.collected_at) };
  });
}

export async function saveContainerScanSchedule(org, input) {
  const schedule = validateContainerScanSchedule(input);
  await withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, org);
    await connection.query(
      `INSERT INTO container_scan_schedules (organization_id, enabled, cooldown_hours)
       VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE enabled = VALUES(enabled),
       cooldown_hours = VALUES(cooldown_hours), updated_at = UTC_TIMESTAMP(3)`,
      [organizationId, schedule.enabled, schedule.cooldownHours]);
  });
  return schedule;
}

export async function ensureContainerScanSchedule(org) {
  return withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, org);
    await connection.query(
      `INSERT IGNORE INTO container_scan_schedules (organization_id, enabled, cooldown_hours)
       VALUES (?, TRUE, ?)`,
      [organizationId, defaultContainerScanSchedule.cooldownHours]);
  });
}

export async function queueContainerScan(org, { source = "manual", scheduledLocalDate = null, packageName = null } = {}) {
  const normalizedPackageName = normalizeContainerPackageName(packageName);
  return withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, org);
    const active = await connection.query(
      `SELECT id, status, request_source, requested_at, started_at, completed_at,
              progress_current, progress_total, error_message, request_options_json
       FROM refresh_requests WHERE organization_id = ? AND report_kind = 'container-security'
       AND status IN ('pending','running') ORDER BY requested_at ASC LIMIT 1 FOR UPDATE`, [organizationId]);
    if (active.length) return { queued: false, request: requestFromRow(active[0]) };
    const id = randomUUID();
    await connection.query(
      `INSERT INTO refresh_requests
       (id, organization_id, report_kind, request_source, scheduled_local_date, request_options_json, status, requested_at)
       VALUES (?, ?, 'container-security', ?, ?, ?, 'pending', UTC_TIMESTAMP(3))`,
      [id, organizationId, source, scheduledLocalDate, normalizedPackageName ? json({ packageName: normalizedPackageName }) : null]);
    return { queued: true, request: { id, status: "pending", source, requestedAt: new Date().toISOString(), startedAt: null, completedAt: null, progress: null, error: null, packageName: normalizedPackageName } };
  });
}

export async function queueDueContainerScans(referenceTime = new Date(), connectedOrganizations = null) {
  if (!mariaDbConfigured()) return [];
  return withMariaDbTransaction(async (connection) => {
    const rows = await connection.query(
      `SELECT s.organization_id, o.login, s.cooldown_hours
       FROM container_scan_schedules s JOIN organizations o ON o.id = s.organization_id
       WHERE s.enabled = TRUE FOR UPDATE`);
    const queued = [];
    for (const row of rows) {
      if (connectedOrganizations && !connectedOrganizations.has(row.login.toLowerCase())) continue;
      const active = await connection.query(
        `SELECT id FROM refresh_requests WHERE organization_id = ? AND report_kind = 'container-security'
         AND status IN ('pending','running') LIMIT 1`, [row.organization_id]);
      if (active.length) continue;
      const { images } = await loadContainerImagesForOrganization(connection, row.organization_id, true);
      const attempts = await loadContainerPackageAttempts(connection, row.organization_id);
      const due = selectDueContainerImage(images, Number(row.cooldown_hours), attempts, referenceTime);
      if (!due) continue;
      const id = randomUUID();
      await connection.query(
        `INSERT INTO refresh_requests
         (id, organization_id, report_kind, request_source, request_options_json, status, requested_at)
         VALUES (?, ?, 'container-security', 'cooldown', ?, 'pending', UTC_TIMESTAMP(3))`,
        [id, row.organization_id, json({ packageName: due.packageName })]);
      queued.push({ id, org: row.login, packageName: due.packageName, cooldownHours: Number(row.cooldown_hours) });
    }
    return queued;
  });
}

export async function claimNextContainerScan(workerId) {
  return withMariaDbTransaction(async (connection) => {
    const rows = await connection.query(
      `SELECT r.id, o.login AS org, r.request_source, r.request_options_json FROM refresh_requests r
       JOIN organizations o ON o.id = r.organization_id
       WHERE r.report_kind = 'container-security' AND r.status = 'pending'
       ORDER BY r.requested_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!rows.length) return null;
    await connection.query(
      `UPDATE refresh_requests SET status='running', started_at=UTC_TIMESTAMP(3), worker_id=?,
       error_message=NULL, progress_current=0, progress_total=NULL WHERE id=?`, [workerId, rows[0].id]);
    const options = parsedJson(rows[0].request_options_json) || {};
    return { id: rows[0].id, org: rows[0].org, source: rows[0].request_source, packageName: options.packageName || null };
  });
}

export function recoverInterruptedContainerScans(workerId) {
  return withMariaDbConnection((connection) => connection.query(
    `UPDATE refresh_requests SET status='pending', started_at=NULL, worker_id=NULL,
     progress_current=NULL, progress_total=NULL, error_message='Recovered after scanner restart.'
     WHERE report_kind='container-security' AND status='running' AND (worker_id IS NULL OR worker_id <> ?)`,
    [workerId]));
}

export function updateContainerScanProgress(id, current, total) {
  return withMariaDbConnection((connection) => connection.query(
    "UPDATE refresh_requests SET progress_current=?, progress_total=? WHERE id=? AND status='running'",
    [Number(current), Number(total), id]));
}

export function completeContainerScanRequest(id) {
  return withMariaDbConnection((connection) => connection.query(
    `UPDATE refresh_requests SET status='completed', completed_at=UTC_TIMESTAMP(3),
     progress_current=progress_total, error_message=NULL WHERE id=?`, [id]));
}

export function failContainerScanRequest(id, error) {
  return withMariaDbConnection((connection) => connection.query(
    `UPDATE refresh_requests SET status='failed', completed_at=UTC_TIMESTAMP(3), error_message=? WHERE id=?`,
    [String(error?.message || error || "Container scan failed").slice(0, 8000), id]));
}

export async function persistContainerSecurityReport(requestId, report) {
  return withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, report.org);
    const runResult = await connection.query(
      `INSERT INTO container_scan_runs
       (organization_id, request_id, status, platform, trivy_version, vulnerability_db_updated_at,
        started_at, completed_at, summary_json, report_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [organizationId, requestId, report.summary.failed ? "completed_with_errors" : "completed", report.platform,
        report.trivyVersion || null, report.vulnerabilityDbUpdatedAt ? new Date(report.vulnerabilityDbUpdatedAt) : null,
        new Date(report.startedAt), new Date(report.generatedAt), json(report.summary), json(report)]);
    const runId = Number(runResult.insertId);
    for (const image of report.images) {
      const result = await connection.query(
        `INSERT INTO container_image_scan_results
         (run_id, package_name, repository_full_name, image_digest, tags_json, platform, risk,
          critical_count, high_count, medium_count, low_count, unknown_count, fixable_count,
          finding_count, artifact_path, error_message, scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [runId, image.packageName, image.repository || null, image.digest, json(image.tags), image.platform, image.risk,
          Number(image.counts?.CRITICAL || 0), Number(image.counts?.HIGH || 0), Number(image.counts?.MEDIUM || 0),
          Number(image.counts?.LOW || 0), Number(image.counts?.UNKNOWN || 0), Number(image.fixableCount || 0),
          Number(image.findingCount || 0), image.artifactPath || null, image.error || null, new Date(image.scannedAt)]);
      for (const finding of (image.findings || []).slice(0, 100)) {
        await connection.query(
          `INSERT INTO container_vulnerability_findings
           (result_id, vulnerability_id, target_name, package_name, installed_version, fixed_version,
            severity, vulnerability_status, title, primary_url)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [Number(result.insertId), finding.vulnerabilityId, finding.target, finding.packageName,
            finding.installedVersion, finding.fixedVersion, finding.severity, finding.status,
            finding.title, finding.primaryUrl]);
      }
    }
    return { runId };
  });
}

export async function upsertCurrentContainerImage({ org, requestId, image, trivyVersion, vulnerabilityDbUpdatedAt }) {
  return withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, org);
    await connection.query(
      `INSERT INTO container_image_current
       (organization_id, package_name, result_json, platform, trivy_version,
        vulnerability_db_updated_at, source_request_id, scanned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE result_json=VALUES(result_json), platform=VALUES(platform),
       trivy_version=VALUES(trivy_version), vulnerability_db_updated_at=VALUES(vulnerability_db_updated_at),
       source_request_id=VALUES(source_request_id), scanned_at=VALUES(scanned_at), updated_at=UTC_TIMESTAMP(3)`,
      [organizationId, image.packageName, json(image), image.platform, trivyVersion || null,
        vulnerabilityDbUpdatedAt ? new Date(vulnerabilityDbUpdatedAt) : null, requestId, new Date(image.checkedAt || image.scannedAt)]);
  });
}

export async function loadLatestContainerSecurityReport(org, { summaryOnly = false } = {}) {
  if (!mariaDbConfigured()) return null;
  return withMariaDbConnection(async (connection) => {
    const organizations = await connection.query("SELECT id FROM organizations WHERE login=? LIMIT 1", [org]);
    if (!organizations.length) return null;
    const { baseline, current, inventoryCollectedAt, images } = await loadContainerImagesForOrganization(connection, Number(organizations[0].id), summaryOnly);
    if (!baseline && !current.length && !inventoryCollectedAt) return null;
    const newest = current[0] || null;
    const generatedAt = [baseline?.generatedAt, newest?.scanned_at && iso(newest.scanned_at)]
      .filter(Boolean).sort().at(-1) || inventoryCollectedAt;
    const packageCount = inventoryCollectedAt ? images.length : Math.max(Number(baseline?.summary?.packages || 0), images.length);
    return {
      ...(baseline || {}),
      org,
      source: "trivy",
      generatedAt,
      inventoryCollectedAt,
      platform: newest?.result_json ? (parsedJson(newest.result_json).platform || baseline?.platform) : baseline?.platform,
      trivyVersion: current.find((row) => row.trivy_version)?.trivy_version || baseline?.trivyVersion || null,
      vulnerabilityDbUpdatedAt: iso(current.find((row) => row.vulnerability_db_updated_at)?.vulnerability_db_updated_at) || baseline?.vulnerabilityDbUpdatedAt || null,
      selectionPolicy: baseline?.selectionPolicy || "newest-tagged-digest-from-github-version-order",
      summary: summarizeContainerImages(images, packageCount),
      packagesWithoutTaggedImage: images.filter((image) => image.risk === "no_tag").map((image) => image.packageName),
      images
    };
  });
}

export async function loadContainerPackageFindings(org, packageName, scannedAt) {
  if (!mariaDbConfigured()) return null;
  return withMariaDbConnection(async (connection) => {
    const [organization] = await connection.query("SELECT id FROM organizations WHERE login=? LIMIT 1", [org]);
    if (!organization) return null;
    const [current] = await connection.query(
      `SELECT JSON_EXTRACT(result_json, '$.findings') AS findings FROM container_image_current
       WHERE organization_id=? AND package_name=? AND scanned_at=?`, [organization.id, packageName, scannedAt]);
    if (current) return parsedJson(current.findings) || [];

    const [result] = await connection.query(
      `SELECT i.id FROM container_image_scan_results i JOIN container_scan_runs s ON s.id=i.run_id
       WHERE s.organization_id=? AND i.package_name=? AND i.scanned_at=? ORDER BY i.run_id DESC LIMIT 1`,
      [organization.id, packageName, scannedAt]);
    if (!result) return null;
    const findings = await connection.query(
      `SELECT vulnerability_id AS vulnerabilityId, target_name AS target, package_name AS packageName,
       installed_version AS installedVersion, fixed_version AS fixedVersion, severity, vulnerability_status AS status,
       title, primary_url AS primaryUrl FROM container_vulnerability_findings WHERE result_id=? ORDER BY id`, [result.id]);
    return findings;
  });
}
