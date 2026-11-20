import { withMariaDbConnection, withMariaDbTransaction } from "./mariadb.mjs";

async function organizationId(connection, org) {
  const result = await connection.query(
    `INSERT INTO organizations (login) VALUES (?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), enabled = TRUE, updated_at = UTC_TIMESTAMP(3)`,
    [org]
  );
  return Number(result.insertId);
}

export async function loadPriorityReminderHistory(org, referenceTime = new Date()) {
  return withMariaDbConnection(async (connection) => {
    const sixHoursAgo = new Date(referenceTime.getTime() - 6 * 60 * 60 * 1000);
    const actions = await connection.query(
        `SELECT e.action_key, MAX(e.sent_at) AS last_sent_at
         FROM priority_reminder_events e JOIN organizations o ON o.id = e.organization_id
         WHERE o.login = ? GROUP BY e.action_key`,
        [org]
      );
    const people = await connection.query(
        `SELECT e.github_login, COUNT(*) AS recent_count
         FROM priority_reminder_events e JOIN organizations o ON o.id = e.organization_id
         WHERE o.login = ? AND e.sent_at >= ? GROUP BY e.github_login`,
        [org, sixHoursAgo]
      );
    const latest = await connection.query(
        `SELECT MAX(e.sent_at) AS latest_sent_at
         FROM priority_reminder_events e JOIN organizations o ON o.id = e.organization_id
         WHERE o.login = ?`,
        [org]
      );
    const snoozes = await connection.query(
      `SELECT a.action_key, a.snoozed_until
       FROM reminder_acknowledgements a JOIN organizations o ON o.id = a.organization_id
       WHERE o.login = ? AND a.snoozed_until > ?`,
      [org, referenceTime]
    );
    return {
      actions: Object.fromEntries(actions.map((row) => [row.action_key, new Date(row.last_sent_at).toISOString()])),
      people: Object.fromEntries(people.map((row) => [String(row.github_login).toLowerCase(), Number(row.recent_count)])),
      latestSentAt: latest[0]?.latest_sent_at ? new Date(latest[0].latest_sent_at).toISOString() : null,
      snoozedActions: Object.fromEntries(snoozes.map((row) => [row.action_key, new Date(row.snoozed_until).toISOString()]))
    };
  });
}

export async function loadPriorityReminderAcknowledgement(org, actionKey) {
  return withMariaDbConnection(async (connection) => {
    const rows = await connection.query(
      `SELECT a.acknowledged_at, a.snoozed_until
       FROM reminder_acknowledgements a JOIN organizations o ON o.id = a.organization_id
       WHERE o.login = ? AND a.action_key = ?`,
      [org, actionKey]
    );
    return rows[0] ? {
      acknowledgedAt: new Date(rows[0].acknowledged_at).toISOString(),
      snoozedUntil: new Date(rows[0].snoozed_until).toISOString()
    } : null;
  });
}

export async function acknowledgePriorityReminder(value, {
  referenceTime = new Date(), hours = 24
} = {}) {
  const snoozedUntil = new Date(referenceTime.getTime() + Math.max(1, Number(hours) || 24) * 60 * 60 * 1000);
  return withMariaDbTransaction(async (connection) => {
    const orgId = await organizationId(connection, value.org);
    const existing = await connection.query(
      `SELECT acknowledged_at, snoozed_until FROM reminder_acknowledgements
       WHERE organization_id = ? AND action_key = ? FOR UPDATE`,
      [orgId, value.actionKey]
    );
    if (existing[0] && new Date(existing[0].snoozed_until).getTime() > referenceTime.getTime()) {
      return {
        acknowledgedAt: new Date(existing[0].acknowledged_at).toISOString(),
        snoozedUntil: new Date(existing[0].snoozed_until).toISOString(),
        newlyAcknowledged: false
      };
    }
    await connection.query(
      `INSERT INTO reminder_acknowledgements
       (organization_id, action_key, github_login, repository_name, item_kind, item_number, acknowledged_at, snoozed_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE github_login = VALUES(github_login), repository_name = VALUES(repository_name),
       item_kind = VALUES(item_kind), item_number = VALUES(item_number), acknowledged_at = VALUES(acknowledged_at),
       snoozed_until = VALUES(snoozed_until), resume_notification_claimed_at = NULL,
       resume_notified_at = NULL, resume_notification_outcome = NULL`,
      [orgId, value.actionKey, value.githubLogin, value.repository, value.kind, value.number, referenceTime, snoozedUntil]
    );
    return {
      acknowledgedAt: referenceTime.toISOString(),
      snoozedUntil: snoozedUntil.toISOString(),
      newlyAcknowledged: true
    };
  });
}

export async function claimExpiredReminderAcknowledgement(org, {
  referenceTime = new Date(), staleClaimMinutes = 15
} = {}) {
  return withMariaDbTransaction(async (connection) => {
    const rows = await connection.query(
      `SELECT a.id, a.action_key, a.github_login, a.repository_name, a.item_kind,
              a.item_number, a.acknowledged_at, a.snoozed_until
       FROM reminder_acknowledgements a JOIN organizations o ON o.id = a.organization_id
       WHERE o.login = ? AND a.snoozed_until <= ? AND a.resume_notified_at IS NULL
         AND (a.resume_notification_claimed_at IS NULL
              OR a.resume_notification_claimed_at <= DATE_SUB(?, INTERVAL ? MINUTE))
       ORDER BY a.snoozed_until, a.id
       LIMIT 1 FOR UPDATE`,
      [org, referenceTime, referenceTime, Math.max(1, Number(staleClaimMinutes) || 15)]
    );
    if (!rows.length) return null;
    await connection.query(
      "UPDATE reminder_acknowledgements SET resume_notification_claimed_at = ? WHERE id = ?",
      [referenceTime, rows[0].id]
    );
    return {
      id: Number(rows[0].id),
      actionKey: rows[0].action_key,
      githubLogin: rows[0].github_login,
      repository: rows[0].repository_name,
      kind: rows[0].item_kind,
      number: Number(rows[0].item_number),
      acknowledgedAt: new Date(rows[0].acknowledged_at).toISOString(),
      snoozedUntil: new Date(rows[0].snoozed_until).toISOString()
    };
  });
}

export async function completeExpiredReminderAcknowledgement(id, {
  outcome, referenceTime = new Date(), retry = false
}) {
  return withMariaDbConnection((connection) => connection.query(
    retry
      ? `UPDATE reminder_acknowledgements
         SET resume_notification_outcome = ?
         WHERE id = ? AND resume_notified_at IS NULL`
      : `UPDATE reminder_acknowledgements
         SET resume_notification_claimed_at = NULL, resume_notified_at = ?, resume_notification_outcome = ?
         WHERE id = ? AND resume_notified_at IS NULL`,
    retry ? [String(outcome || "failed").slice(0, 24), id] : [referenceTime, String(outcome || "delivered").slice(0, 24), id]
  ));
}

export async function recordPriorityReminderEvent({
  org, deliveryKey, actionKey, githubLogin, severity, itemScore, sentAt = new Date()
}) {
  return withMariaDbTransaction(async (connection) => {
    const orgId = await organizationId(connection, org);
    await connection.query(
      `INSERT INTO priority_reminder_events
       (organization_id, delivery_key, action_key, github_login, severity, item_score, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE delivery_key = VALUES(delivery_key)`,
      [orgId, deliveryKey, actionKey, githubLogin, severity, Number(itemScore || 0), sentAt]
    );
  });
}
