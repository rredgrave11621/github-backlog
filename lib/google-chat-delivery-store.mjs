import { withMariaDbConnection, withMariaDbTransaction } from "./mariadb.mjs";
import { normalizeChatUserId } from "./google-chat-webhook.mjs";
import { normalizeTeamSlug } from "./member-teams.mjs";

export function normalizeWorkEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  if (!email) return null;
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Enter a valid work email address (for example, name@company.com).");
  }
  return email;
}

export function normalizeMemberRole(value) {
  const role = String(value || "developer").trim().toLowerCase();
  if (!["developer", "manager"].includes(role)) {
    throw new Error("Member role must be Developer or Manager.");
  }
  return role;
}

async function organizationId(connection, org) {
  const result = await connection.query(
    `INSERT INTO organizations (login) VALUES (?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), enabled = TRUE, updated_at = UTC_TIMESTAMP(3)`,
    [org]
  );
  return Number(result.insertId);
}

export async function listGoogleChatRecipients(org) {
  return withMariaDbConnection(async (connection) => {
    const rows = await connection.query(
      `SELECT r.github_login, r.chat_user_id, r.work_email, r.member_role, r.primary_team_slug, r.enabled, r.updated_at
       FROM google_chat_recipients r
       JOIN organizations o ON o.id = r.organization_id
       WHERE o.login = ? ORDER BY r.github_login`,
      [org]
    );
    return rows.map((row) => ({
      githubLogin: row.github_login,
      chatUserId: row.chat_user_id,
      workEmail: row.work_email,
      memberRole: normalizeMemberRole(row.member_role),
      primaryTeamSlug: normalizeTeamSlug(row.primary_team_slug),
      enabled: Boolean(row.enabled),
      updatedAt: new Date(row.updated_at).toISOString()
    }));
  });
}

export async function saveGoogleChatRecipients(org, recipients) {
  if (!Array.isArray(recipients) || recipients.length > 500) throw new Error("Recipients must be an array of at most 500 people.");
  const normalized = recipients.map((recipient) => {
    const githubLogin = String(recipient.githubLogin || "").trim();
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(githubLogin)) throw new Error(`Invalid GitHub login: ${githubLogin || "empty"}.`);
    const chatUserId = String(recipient.chatUserId || "").trim() ? normalizeChatUserId(recipient.chatUserId) : null;
    const workEmail = normalizeWorkEmail(recipient.workEmail);
    const memberRole = normalizeMemberRole(recipient.memberRole);
    const primaryTeamSlug = normalizeTeamSlug(recipient.primaryTeamSlug);
    return { githubLogin, chatUserId, workEmail, memberRole, primaryTeamSlug, enabled: recipient.enabled !== false };
  });
  return withMariaDbTransaction(async (connection) => {
    const orgId = await organizationId(connection, org);
    for (const recipient of normalized) {
      await connection.query(
        `INSERT INTO google_chat_recipients (organization_id, github_login, chat_user_id, work_email, member_role, primary_team_slug, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE chat_user_id = VALUES(chat_user_id), work_email = VALUES(work_email),
           member_role = VALUES(member_role), primary_team_slug = VALUES(primary_team_slug),
           enabled = VALUES(enabled), updated_at = UTC_TIMESTAMP(3)`,
        [orgId, recipient.githubLogin, recipient.chatUserId, recipient.workEmail, recipient.memberRole, recipient.primaryTeamSlug, recipient.enabled]
      );
    }
    const keep = new Set(normalized.map((recipient) => recipient.githubLogin.toLowerCase()));
    const existing = await connection.query("SELECT github_login FROM google_chat_recipients WHERE organization_id = ?", [orgId]);
    for (const row of existing) {
      if (!keep.has(row.github_login.toLowerCase())) {
        await connection.query("DELETE FROM google_chat_recipients WHERE organization_id = ? AND github_login = ?", [orgId, row.github_login]);
      }
    }
    return normalized;
  });
}

export async function listMemberTeamPreferences(org) {
  return (await withMariaDbConnection(async (connection) => {
    const rows = await connection.query(
      `SELECT r.github_login, r.primary_team_slug, r.updated_at
       FROM google_chat_recipients r
       JOIN organizations o ON o.id = r.organization_id
       WHERE o.login = ?
       ORDER BY r.github_login`,
      [org]
    );
    return rows.map((row) => ({
      githubLogin: row.github_login,
      primaryTeamSlug: normalizeTeamSlug(row.primary_team_slug),
      updatedAt: new Date(row.updated_at).toISOString()
    }));
  })) ?? [];
}

export async function claimGoogleChatDelivery({ org, deliveryKey, snapshotGeneratedAt, scheduledFor, threadKey }) {
  return withMariaDbTransaction(async (connection) => {
    const orgId = await organizationId(connection, org);
    const existing = await connection.query("SELECT id, status FROM google_chat_delivery_runs WHERE delivery_key = ? FOR UPDATE", [deliveryKey]);
    if (existing.length) return { claimed: false, id: Number(existing[0].id), status: existing[0].status };
    const result = await connection.query(
      `INSERT INTO google_chat_delivery_runs
       (organization_id, delivery_key, snapshot_generated_at, scheduled_for, thread_key, status)
       VALUES (?, ?, ?, ?, ?, 'sending')`,
      [orgId, deliveryKey, new Date(snapshotGeneratedAt), scheduledFor, threadKey]
    );
    return { claimed: true, id: Number(result.insertId), status: "sending" };
  });
}

export async function recordGoogleChatMessage(runId, { githubLogin = null, chatUserId = null, kind, status, messageName = null, error = null }) {
  return withMariaDbConnection((connection) => connection.query(
    `INSERT INTO google_chat_delivery_messages
     (delivery_run_id, github_login, chat_user_id, message_kind, status, attempt_count, message_name, error_message, delivered_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, IF(? = 'delivered', UTC_TIMESTAMP(3), NULL))
     ON DUPLICATE KEY UPDATE status = VALUES(status), attempt_count = attempt_count + 1,
       message_name = VALUES(message_name), error_message = VALUES(error_message),
       delivered_at = IF(VALUES(status) = 'delivered', UTC_TIMESTAMP(3), delivered_at)`,
    [runId, githubLogin, chatUserId, kind, status, messageName, error, status]
  ));
}

export async function completeGoogleChatDelivery(runId, { status, attempted, delivered, failed, rootMessageName = null, error = null }) {
  return withMariaDbConnection((connection) => connection.query(
    `UPDATE google_chat_delivery_runs SET status = ?, attempted_count = ?, delivered_count = ?, failed_count = ?,
       root_message_name = ?, error_message = ?, completed_at = UTC_TIMESTAMP(3) WHERE id = ?`,
    [status, attempted, delivered, failed, rootMessageName, error, runId]
  ));
}

export async function listGoogleChatDeliveries(org, limit = 20) {
  return withMariaDbConnection(async (connection) => {
    const rows = await connection.query(
      `SELECT d.id, d.delivery_key, d.snapshot_generated_at, d.scheduled_for, d.status,
              d.attempted_count, d.delivered_count, d.failed_count, d.error_message,
              d.started_at, d.completed_at
       FROM google_chat_delivery_runs d JOIN organizations o ON o.id = d.organization_id
       WHERE o.login = ? ORDER BY d.started_at DESC LIMIT ?`,
      [org, Number(limit)]
    );
    return rows.map((row) => ({
      id: Number(row.id), deliveryKey: row.delivery_key, snapshotGeneratedAt: new Date(row.snapshot_generated_at).toISOString(),
      scheduledFor: row.scheduled_for, status: row.status, attempted: Number(row.attempted_count),
      delivered: Number(row.delivered_count), failed: Number(row.failed_count), error: row.error_message,
      startedAt: new Date(row.started_at).toISOString(), completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null
    }));
  });
}
