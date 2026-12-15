import { randomUUID } from "node:crypto";
import { mariaDbConfigured, withMariaDbConnection, withMariaDbTransaction } from "./mariadb.js";

export const defaultTestHealthAuditSchedule = Object.freeze({
  enabled: false,
  time: "02:00",
  timezone: "Asia/Ho_Chi_Minh",
  updatedAt: null
});

function iso(value) {
  return value ? new Date(value).toISOString() : null;
}

function requestFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    source: row.request_source,
    requestedAt: iso(row.requested_at),
    startedAt: iso(row.started_at),
    completedAt: iso(row.completed_at),
    progress: row.progress_total === null ? null : {
      current: Number(row.progress_current || 0),
      total: Number(row.progress_total || 0)
    },
    error: row.error_message || null
  };
}

export function validateTestHealthAuditSchedule(value) {
  if (!value || typeof value !== "object") throw new Error("Audit schedule must be an object.");
  const time = String(value.time || "");
  const timezone = String(value.timezone || defaultTestHealthAuditSchedule.timezone).trim();
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("Choose a valid daily audit time.");
  if (!timezone || timezone.length > 100) throw new Error("Choose a valid IANA timezone.");
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new Error("Choose a valid IANA timezone.");
  }
  return { enabled: Boolean(value.enabled), time, timezone, updatedAt: new Date().toISOString() };
}

export function dailyAuditSlot(schedule, referenceTime = new Date()) {
  const value = validateTestHealthAuditSchedule(schedule);
  if (!value.enabled) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: value.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(referenceTime).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  const localTime = `${parts.hour}:${parts.minute}`;
  if (localTime < value.time) return null;
  return { localDate, localTime, scheduledFor: `${localDate} ${value.time} ${value.timezone}` };
}

async function upsertOrganization(connection, org) {
  const result = await connection.query(
    `INSERT INTO organizations (login) VALUES (?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), enabled = TRUE, updated_at = UTC_TIMESTAMP(3)`,
    [org]
  );
  return Number(result.insertId);
}

export async function loadTestHealthAuditStatus(org) {
  if (!mariaDbConfigured()) throw new Error("MariaDB is required for test-health audit scheduling.");
  return withMariaDbConnection(async (connection) => {
    const scheduleRows = await connection.query(
      `SELECT s.enabled, TIME_FORMAT(s.audit_time, '%H:%i') AS audit_time, s.timezone, s.updated_at
       FROM test_health_audit_schedules s
       JOIN organizations o ON o.id = s.organization_id
       WHERE o.login = ?`,
      [org]
    );
    const requestRows = await connection.query(
      `SELECT r.id, r.status, r.request_source, r.requested_at, r.started_at, r.completed_at,
              r.progress_current, r.progress_total, r.error_message
       FROM refresh_requests r
       JOIN organizations o ON o.id = r.organization_id
       WHERE o.login = ? AND r.report_kind = 'test-health'
       ORDER BY r.requested_at DESC, r.id DESC
       LIMIT 1`,
      [org]
    );
    const schedule = scheduleRows.length ? {
      enabled: Boolean(scheduleRows[0].enabled),
      time: scheduleRows[0].audit_time,
      timezone: scheduleRows[0].timezone,
      updatedAt: iso(scheduleRows[0].updated_at)
    } : { ...defaultTestHealthAuditSchedule };
    return { org, schedule, request: requestFromRow(requestRows[0]) };
  });
}

export async function saveTestHealthAuditSchedule(org, input) {
  if (!mariaDbConfigured()) throw new Error("MariaDB is required for test-health audit scheduling.");
  const schedule = validateTestHealthAuditSchedule(input);
  await withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, org);
    await connection.query(
      `INSERT INTO test_health_audit_schedules (organization_id, enabled, audit_time, timezone)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), audit_time = VALUES(audit_time),
         timezone = VALUES(timezone), updated_at = UTC_TIMESTAMP(3)`,
      [organizationId, schedule.enabled, `${schedule.time}:00`, schedule.timezone]
    );
  });
  return schedule;
}

export async function queueTestHealthAudit(org, { source = "manual", scheduledLocalDate = null } = {}) {
  if (!mariaDbConfigured()) throw new Error("MariaDB is required for test-health audit requests.");
  if (!new Set(["manual", "scheduled"]).has(source)) throw new Error("Invalid audit request source.");
  return withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, org);
    const active = await connection.query(
      `SELECT id, status, request_source, requested_at, started_at, completed_at,
              progress_current, progress_total, error_message
       FROM refresh_requests
       WHERE organization_id = ? AND report_kind = 'test-health' AND status IN ('pending', 'running')
       ORDER BY requested_at ASC LIMIT 1 FOR UPDATE`,
      [organizationId]
    );
    if (active.length) return { queued: false, request: requestFromRow(active[0]) };
    const id = randomUUID();
    await connection.query(
      `INSERT INTO refresh_requests
       (id, organization_id, report_kind, request_source, scheduled_local_date, status, requested_at)
       VALUES (?, ?, 'test-health', ?, ?, 'pending', UTC_TIMESTAMP(3))`,
      [id, organizationId, source, scheduledLocalDate]
    );
    return {
      queued: true,
      request: { id, status: "pending", source, requestedAt: new Date().toISOString(), startedAt: null,
        completedAt: null, progress: null, error: null }
    };
  });
}

export async function queueDueTestHealthAudits(referenceTime = new Date(), connectedOrganizations = null) {
  if (!mariaDbConfigured()) return [];
  return withMariaDbTransaction(async (connection) => {
    const rows = await connection.query(
      `SELECT s.organization_id, o.login, TIME_FORMAT(s.audit_time, '%H:%i') AS audit_time,
              s.timezone, s.last_scheduled_local_date
       FROM test_health_audit_schedules s
       JOIN organizations o ON o.id = s.organization_id
       WHERE s.enabled = TRUE
       FOR UPDATE`
    );
    const queued = [];
    for (const row of rows) {
      if (connectedOrganizations && !connectedOrganizations.has(row.login.toLowerCase())) continue;
      const slot = dailyAuditSlot({ enabled: true, time: row.audit_time, timezone: row.timezone }, referenceTime);
      const previousDate = row.last_scheduled_local_date
        ? new Date(row.last_scheduled_local_date).toISOString().slice(0, 10)
        : null;
      if (!slot || slot.localDate === previousDate) continue;
      const active = await connection.query(
        `SELECT id FROM refresh_requests
         WHERE organization_id = ? AND report_kind = 'test-health' AND status IN ('pending', 'running')
         LIMIT 1`,
        [row.organization_id]
      );
      if (!active.length) {
        const id = randomUUID();
        await connection.query(
          `INSERT INTO refresh_requests
           (id, organization_id, report_kind, request_source, scheduled_local_date, status, requested_at)
           VALUES (?, ?, 'test-health', 'scheduled', ?, 'pending', UTC_TIMESTAMP(3))`,
          [id, row.organization_id, slot.localDate]
        );
        queued.push({ id, org: row.login, scheduledFor: slot.scheduledFor });
      }
      await connection.query(
        "UPDATE test_health_audit_schedules SET last_scheduled_local_date = ? WHERE organization_id = ?",
        [slot.localDate, row.organization_id]
      );
    }
    return queued;
  });
}

export async function claimNextTestHealthAudit(workerId) {
  if (!mariaDbConfigured()) return null;
  return withMariaDbTransaction(async (connection) => {
    const rows = await connection.query(
      `SELECT r.id, o.login AS org, r.request_source
       FROM refresh_requests r
       JOIN organizations o ON o.id = r.organization_id
       WHERE r.report_kind = 'test-health' AND r.status = 'pending'
       ORDER BY r.requested_at ASC
       LIMIT 1 FOR UPDATE SKIP LOCKED`
    );
    if (!rows.length) return null;
    await connection.query(
      `UPDATE refresh_requests SET status = 'running', started_at = UTC_TIMESTAMP(3), worker_id = ?,
         error_message = NULL, progress_current = 0, progress_total = NULL
       WHERE id = ?`,
      [workerId, rows[0].id]
    );
    return { id: rows[0].id, org: rows[0].org, source: rows[0].request_source };
  });
}

export function updateTestHealthAuditProgress(id, current, total) {
  if (!mariaDbConfigured()) return Promise.resolve();
  return withMariaDbConnection((connection) => connection.query(
    "UPDATE refresh_requests SET progress_current = ?, progress_total = ? WHERE id = ? AND status = 'running'",
    [Number(current), Number(total), id]
  ));
}

export function completeTestHealthAudit(id) {
  return withMariaDbConnection((connection) => connection.query(
    `UPDATE refresh_requests SET status = 'completed', completed_at = UTC_TIMESTAMP(3),
       progress_current = progress_total, error_message = NULL WHERE id = ?`,
    [id]
  ));
}

export function failTestHealthAudit(id, error) {
  return withMariaDbConnection((connection) => connection.query(
    `UPDATE refresh_requests SET status = 'failed', completed_at = UTC_TIMESTAMP(3), error_message = ? WHERE id = ?`,
    [String(error?.message || error || "Audit failed").slice(0, 8000), id]
  ));
}

export function recoverStaleTestHealthAudits(maximumHours = 4) {
  if (!mariaDbConfigured()) return Promise.resolve();
  return withMariaDbConnection((connection) => connection.query(
    `UPDATE refresh_requests SET status = 'pending', started_at = NULL, worker_id = NULL,
       progress_current = NULL, progress_total = NULL, error_message = 'Recovered after an interrupted audit worker.'
     WHERE report_kind = 'test-health' AND status = 'running'
       AND started_at < UTC_TIMESTAMP(3) - INTERVAL ? HOUR`,
    [Number(maximumHours)]
  ));
}
