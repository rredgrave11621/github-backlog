import { mariaDbConfigured, withMariaDbConnection, withMariaDbTransaction } from "./mariadb.mjs";
import { decodeReportPayload, encodeReportPayload } from "./report-payload.mjs";

function asJson(value) {
  return JSON.stringify(value ?? null);
}

function fromJson(value) {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? JSON.parse(value) : value;
}

function date(value) {
  return value ? new Date(value) : null;
}

function safeCyclePart(value) {
  return String(value || "github").toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-|-$/g, "");
}

export function backlogCycleId(report) {
  const stamp = new Date(report.generatedAt).toISOString().replaceAll(":", "").replace(/\.\d{3}Z$/, "Z");
  return `backlog-${safeCyclePart(report.org)}-${stamp}`;
}

async function upsertOrganization(connection, login) {
  const result = await connection.query(
    `INSERT INTO organizations (login) VALUES (?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), enabled = TRUE, updated_at = UTC_TIMESTAMP(3)`,
    [login]
  );
  return Number(result.insertId);
}

async function upsertRepository(connection, organizationId, repository) {
  const fullName = repository.fullName || repository.repository;
  const result = await connection.query(
    `INSERT INTO repositories
      (organization_id, full_name, repository_url, default_branch, visibility, language, archived, fork, disabled, policy_json, ownership_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
      id = LAST_INSERT_ID(id), repository_url = VALUES(repository_url), default_branch = VALUES(default_branch),
      visibility = VALUES(visibility), language = VALUES(language), archived = VALUES(archived), fork = VALUES(fork),
      disabled = VALUES(disabled), policy_json = VALUES(policy_json),
      ownership_json = COALESCE(VALUES(ownership_json), ownership_json), last_seen_at = UTC_TIMESTAMP(3)`,
    [
      organizationId, fullName, repository.url || null, repository.defaultBranch || null,
      repository.visibility || null, repository.language || null, Boolean(repository.archived),
      Boolean(repository.fork), Boolean(repository.disabled), asJson(repository.policy || null),
      repository.ownership ? asJson(repository.ownership) : null
    ]
  );
  return Number(result.insertId);
}

async function upsertPerson(connection, organizationId, person) {
  const login = person.login || person.id;
  const result = await connection.query(
    `INSERT INTO people (organization_id, github_login, display_name, avatar_url)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), display_name = VALUES(display_name),
       avatar_url = VALUES(avatar_url), last_seen_at = UTC_TIMESTAMP(3)`,
    [organizationId, login, person.name || login, person.avatarUrl || null]
  );
  return Number(result.insertId);
}

function reportGeneratedAt(backlog, testHealth) {
  const values = [backlog?.generatedAt, testHealth?.generatedAt].filter(Boolean).map((value) => Date.parse(value));
  return new Date(Math.max(...values));
}

async function upsertReportPayload(connection, table, runId, report) {
  const allowed = new Set(["backlog_reports", "test_health_reports", "summary_reports"]);
  if (!allowed.has(table)) throw new Error(`Unsupported report table: ${table}`);
  const payload = encodeReportPayload(report);
  await connection.query(
    `INSERT INTO ${table} (run_id, report_json, report_gzip, report_sha256, report_bytes)
     VALUES (?, NULL, ?, ?, ?)
     ON DUPLICATE KEY UPDATE report_json = NULL, report_gzip = VALUES(report_gzip),
       report_sha256 = VALUES(report_sha256), report_bytes = VALUES(report_bytes)`,
    [runId, payload.gzip, payload.sha256, payload.bytes]
  );
}

function utcDayWindow(value) {
  const dateValue = new Date(value);
  const since = new Date(Date.UTC(dateValue.getUTCFullYear(), dateValue.getUTCMonth(), dateValue.getUTCDate()));
  return { since, until: new Date(since.getTime() + 86_400_000) };
}

async function shouldIndexBacklogDetail(connection, organizationId, runId, generatedAt) {
  const { since, until } = utcDayWindow(generatedAt);
  const rows = await connection.query(
    `SELECT id FROM collection_runs
     WHERE organization_id = ? AND detail_indexed = TRUE
       AND generated_at >= ? AND generated_at < ? AND id <> ?
     LIMIT 1`,
    [organizationId, since, until, runId]
  );
  return rows.length === 0;
}

function personBacklogSummary(person = {}) {
  const items = Array.isArray(person.items) ? person.items : [];
  const count = (predicate) => items.filter(predicate).length;
  return {
    score: Math.max(0, Number(person.neglectScore ?? items.reduce((sum, item) => sum + Number(item.score || 0), 0))),
    total: items.length,
    new: count((item) => item.level === "new"),
    warn: count((item) => item.level === "warn"),
    critical: count((item) => item.level === "crit"),
    nuke: count((item) => item.level === "nuke"),
    ghosts: count((item) => item.ghost),
    issues: count((item) => item.kind === "issue"),
    pullRequests: count((item) => item.kind === "pull_request"),
    reviews: count((item) => item.kind === "review")
  };
}

async function upsertPersonBacklogSummary(connection, runId, personId, generatedAt, person) {
  const summary = personBacklogSummary(person);
  await connection.query(
    `INSERT INTO person_backlog_run_summaries
      (run_id, person_id, generated_at, neglect_score, total_actions, new_actions, warn_actions,
       critical_actions, nuke_actions, ghost_actions, issue_actions, pull_request_actions, review_actions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE generated_at = VALUES(generated_at), neglect_score = VALUES(neglect_score),
       total_actions = VALUES(total_actions), new_actions = VALUES(new_actions), warn_actions = VALUES(warn_actions),
       critical_actions = VALUES(critical_actions), nuke_actions = VALUES(nuke_actions),
       ghost_actions = VALUES(ghost_actions), issue_actions = VALUES(issue_actions),
       pull_request_actions = VALUES(pull_request_actions), review_actions = VALUES(review_actions)`,
    [
      runId, personId, generatedAt, summary.score, summary.total, summary.new, summary.warn,
      summary.critical, summary.nuke, summary.ghosts, summary.issues, summary.pullRequests, summary.reviews
    ]
  );
}

export async function persistReportCycle({ cycleId, backlog = null, testHealth = null, summaries = null }) {
  if (!mariaDbConfigured()) return { configured: false, stored: false };
  if (!backlog && !testHealth) throw new Error("A backlog or test-health report is required for MariaDB persistence.");
  const org = backlog?.org || testHealth?.org;
  const generatedAt = reportGeneratedAt(backlog, testHealth);
  return withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, org);
    const kind = backlog && testHealth ? "combined" : backlog ? "backlog" : "test-health";
    const runResult = await connection.query(
      `INSERT INTO collection_runs
        (organization_id, cycle_id, kind, status, generated_at, policy_version, summary_json)
       VALUES (?, ?, ?, 'running', ?, ?, ?)
       ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), organization_id = VALUES(organization_id),
         kind = VALUES(kind), status = 'running', generated_at = VALUES(generated_at),
         policy_version = VALUES(policy_version), summary_json = VALUES(summary_json),
         error_message = NULL, completed_at = NULL`,
      [
        organizationId, cycleId, kind, generatedAt,
        testHealth?.policyVersion || backlog?.policyVersion || null,
        asJson({ backlog: backlog?.summary || null, testHealth: testHealth?.summary || null })
      ]
    );
    const runId = Number(runResult.insertId);
    await connection.query("DELETE FROM repository_test_health WHERE run_id = ?", [runId]);
    await connection.query("DELETE FROM backlog_items WHERE run_id = ?", [runId]);

    const repositoryIds = new Map();
    const repositories = [...(backlog?.repositories || []), ...(testHealth?.repositories || [])];
    for (const repository of repositories) {
      const fullName = repository.fullName || repository.repository;
      if (!fullName || repositoryIds.has(fullName.toLowerCase())) continue;
      repositoryIds.set(fullName.toLowerCase(), await upsertRepository(connection, organizationId, repository));
    }

    if (backlog) {
      await upsertReportPayload(connection, "backlog_reports", runId, backlog);
      await connection.query(
        `INSERT INTO backlog_run_summaries (run_id, organization_id, generated_at, summary_json)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE organization_id = VALUES(organization_id),
           generated_at = VALUES(generated_at), summary_json = VALUES(summary_json)`,
        [runId, organizationId, date(backlog.generatedAt), asJson(backlog.summary || {})]
      );
      const indexBacklogDetail = await shouldIndexBacklogDetail(connection, organizationId, runId, backlog.generatedAt);
      const backlogItemIds = new Map();
      const summarizedLogins = new Set();
      for (const person of backlog.people || []) {
        const personLogin = person.login || person.id;
        const personId = await upsertPerson(connection, organizationId, person);
        summarizedLogins.add(String(personLogin).toLowerCase());
        if (!indexBacklogDetail) continue;
        for (const item of person.items || []) {
          const repositoryId = repositoryIds.get(String(item.repository || "").toLowerCase()) || null;
          const workType = item.kind === "review" ? "pull_request" : item.kind;
          const itemKey = `${workType}:${item.repository}#${item.number}`;
          let backlogItemId = backlogItemIds.get(itemKey);
          if (!backlogItemId) {
            const itemResult = await connection.query(
              `INSERT INTO backlog_items
                (run_id, repository_id, item_key, github_number, work_type, title, item_url,
                 github_updated_at, age_days, severity, ghost, bot_touch_count, human_reply_count,
                 bot_activity_json, evidence_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                runId, repositoryId, itemKey, item.number || null, workType, item.title || "", item.url || null,
                date(item.updatedAt), Number(item.age || 0), item.level || "warn", Boolean(item.ghost),
                Number(item.interaction?.botTouches || 0), Number(item.interaction?.humanReplies || 0),
                asJson(item.interaction?.botActivity || []), asJson({
                  interaction: item.interaction || null, repoPolicy: item.repoPolicy || null, labels: item.labels || []
                })
              ]
            );
            backlogItemId = Number(itemResult.insertId);
            backlogItemIds.set(itemKey, backlogItemId);
          }
          await connection.query(
            `INSERT INTO accountability_actions (backlog_item_id, person_id, action_kind, score, detail_json)
             VALUES (?, ?, ?, ?, ?)`,
            [backlogItemId, personId, item.kind, Number(item.score || 0), asJson({ action: item.action || null })]
          );
        }
        await upsertPersonBacklogSummary(connection, runId, personId, date(backlog.generatedAt), person);
      }
      if (!indexBacklogDetail) {
        for (const person of backlog.people || []) {
          const personId = await upsertPerson(connection, organizationId, person);
          await upsertPersonBacklogSummary(connection, runId, personId, date(backlog.generatedAt), person);
        }
      }
      for (const member of backlog.members || []) {
        const login = member.login || member.id;
        if (!login || summarizedLogins.has(String(login).toLowerCase())) continue;
        const personId = await upsertPerson(connection, organizationId, member);
        await upsertPersonBacklogSummary(connection, runId, personId, date(backlog.generatedAt), { ...member, items: [], neglectScore: 0 });
      }
      await connection.query("UPDATE collection_runs SET detail_indexed = ? WHERE id = ?", [indexBacklogDetail, runId]);
    }

    if (testHealth) {
      await upsertReportPayload(connection, "test_health_reports", runId, testHealth);
      for (const repository of testHealth.repositories || []) {
        const repositoryId = repositoryIds.get(repository.repository.toLowerCase());
        const suites = repository.tests?.suites || {};
        await connection.query(
          `INSERT INTO repository_test_health
            (run_id, repository_id, classification, health_state, test_file_count, unit_test_count,
             integration_test_count, e2e_test_count, other_test_count, ci_configured,
             test_command_detected, executed_in_ci, workflow_count, evidence_complete, evidence_json, reasons_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            runId, repositoryId, repository.classification, repository.state || null,
            Number(repository.tests?.fileCount || 0), Number(suites["unit-style"] || 0),
            Number(suites.integration || 0), Number(suites["end-to-end"] || 0), Number(suites.other || 0),
            Boolean(repository.ci?.configured), Boolean(repository.ci?.testCommandDetected),
            Boolean(repository.ci?.executedInCi), Number(repository.ci?.githubTestWorkflows?.length || 0),
            Boolean(repository.classificationEvidenceComplete),
            asJson({ tests: repository.tests || {}, ci: repository.ci || {} }), asJson(repository.reasons || [])
          ]
        );
      }
    }

    if (summaries) {
      await upsertReportPayload(connection, "summary_reports", runId, summaries);
    }
    await connection.query(
      "UPDATE collection_runs SET status = 'completed', completed_at = UTC_TIMESTAMP(3), error_message = NULL WHERE id = ?",
      [runId]
    );
    return { configured: true, stored: true, runId, cycleId };
  });
}

export async function persistBacklogSnapshot(report, { cycleId = backlogCycleId(report) } = {}) {
  return persistReportCycle({ cycleId, backlog: report });
}

async function loadReports(table, column, { org = "", limit = 20 } = {}) {
  if (!mariaDbConfigured()) return [];
  return withMariaDbConnection(async (connection) => {
    const parameters = [];
    const organizationFilter = org ? "AND o.login = ?" : "";
    if (org) parameters.push(org);
    parameters.push(Number(limit));
    const rows = await connection.query(
      `SELECT r.${column} AS report_json, r.report_gzip, r.report_sha256, c.cycle_id
       FROM ${table} r
       JOIN collection_runs c ON c.id = r.run_id
       JOIN organizations o ON o.id = c.organization_id
       WHERE c.status = 'completed' ${organizationFilter}
       ORDER BY c.generated_at DESC, c.id DESC
       LIMIT ?`,
      parameters
    );
    return rows.map((row) => ({ ...decodeReportPayload(row), database: { cycleId: row.cycle_id } }));
  });
}

export function loadBacklogHistoryFromMariaDb(options) {
  return loadReports("backlog_reports", "report_json", options);
}

export async function loadBacklogSummaryHistoryFromMariaDb({ org = "", since, until, limit = 10_000 } = {}) {
  if (!mariaDbConfigured()) return [];
  return withMariaDbConnection(async (connection) => {
    const parameters = [];
    const organizationFilter = org ? "AND o.login = ?" : "";
    if (org) parameters.push(org);
    parameters.push(since, until, Math.max(1, Math.min(100_000, Number(limit) || 10_000)));
    const rows = await connection.query(
      `SELECT s.generated_at, s.summary_json AS backlog_summary
       FROM backlog_run_summaries s
       JOIN organizations o ON o.id = s.organization_id
       WHERE 1 = 1 ${organizationFilter}
         AND s.generated_at >= ? AND s.generated_at < ?
       ORDER BY s.generated_at DESC, s.run_id DESC
       LIMIT ?`,
      parameters
    );
    return rows.map((row) => ({
      generatedAt: new Date(row.generated_at).toISOString(),
      summary: fromJson(row.backlog_summary) || {}
    }));
  });
}

export async function loadPersonBacklogHistoryFromMariaDb({ org, login, since, until, limit = 10_000 } = {}) {
  if (!mariaDbConfigured()) return [];
  return withMariaDbConnection(async (connection) => {
    const rows = await connection.query(
      `SELECT s.generated_at, s.neglect_score, s.total_actions, s.new_actions, s.warn_actions,
         s.critical_actions, s.nuke_actions, s.ghost_actions, s.issue_actions,
         s.pull_request_actions, s.review_actions
       FROM person_backlog_run_summaries s
       JOIN people p ON p.id = s.person_id
       JOIN organizations o ON o.id = p.organization_id
       WHERE o.login = ? AND LOWER(p.github_login) = LOWER(?)
         AND s.generated_at >= ? AND s.generated_at < ?
       ORDER BY s.generated_at DESC, s.run_id DESC
       LIMIT ?`,
      [org, login, since, until, Math.max(1, Math.min(100_000, Number(limit) || 10_000))]
    );
    return rows.map((row) => ({
      generatedAt: new Date(row.generated_at).toISOString(),
      summary: {
        neglectScore: Number(row.neglect_score),
        totalActions: Number(row.total_actions),
        newActions: Number(row.new_actions),
        warnActions: Number(row.warn_actions),
        criticalActions: Number(row.critical_actions),
        nukeActions: Number(row.nuke_actions),
        ghostActions: Number(row.ghost_actions),
        issueActions: Number(row.issue_actions),
        pullRequestActions: Number(row.pull_request_actions),
        reviewActions: Number(row.review_actions)
      }
    }));
  });
}

export async function loadOrganizationPersonBacklogHistoryFromMariaDb({ org, since, until, limit = 100_000 } = {}) {
  if (!mariaDbConfigured()) return [];
  return withMariaDbConnection(async (connection) => {
    const rows = await connection.query(
      `SELECT p.github_login, s.generated_at, s.neglect_score, s.total_actions
       FROM person_backlog_run_summaries s
       JOIN people p ON p.id = s.person_id
       JOIN organizations o ON o.id = p.organization_id
       WHERE o.login = ? AND s.generated_at >= ? AND s.generated_at < ?
       ORDER BY s.generated_at DESC, s.run_id DESC, p.github_login
       LIMIT ?`,
      [org, since, until, Math.max(1, Math.min(100_000, Number(limit) || 100_000))]
    );
    return rows.map((row) => ({
      login: row.github_login,
      generatedAt: new Date(row.generated_at).toISOString(),
      score: Number(row.neglect_score),
      totalActions: Number(row.total_actions)
    }));
  });
}

export function loadTestHealthHistoryFromMariaDb(options) {
  return loadReports("test_health_reports", "report_json", options);
}

export async function listOrganizationsFromMariaDb() {
  if (!mariaDbConfigured()) return [];
  return withMariaDbConnection(async (connection) => {
    const rows = await connection.query("SELECT login FROM organizations WHERE enabled = TRUE ORDER BY login");
    return rows.map((row) => row.login);
  });
}

export async function loadDeliveryScheduleFromMariaDb(org) {
  if (!mariaDbConfigured() || !org) return null;
  return withMariaDbConnection(async (connection) => {
    const rows = await connection.query(
      `SELECT d.weekday, TIME_FORMAT(d.delivery_time, '%H:%i') AS delivery_time,
              d.timezone, d.enabled, d.priority_reminders_enabled, d.updated_at
       FROM delivery_schedules d
       JOIN organizations o ON o.id = d.organization_id
       WHERE o.login = ?`,
      [org]
    );
    if (!rows.length) return null;
    return {
      day: rows[0].weekday,
      time: rows[0].delivery_time,
      timezone: rows[0].timezone,
      deliveryArmed: Boolean(rows[0].enabled),
      priorityRemindersEnabled: Boolean(rows[0].priority_reminders_enabled),
      updatedAt: new Date(rows[0].updated_at).toISOString()
    };
  });
}

export async function saveDeliveryScheduleToMariaDb(org, schedule) {
  if (!mariaDbConfigured()) return { configured: false, stored: false };
  if (!org) throw new Error("An organization is required to save a MariaDB delivery schedule.");
  return withMariaDbTransaction(async (connection) => {
    const organizationId = await upsertOrganization(connection, org);
    await connection.query(
      `INSERT INTO delivery_schedules
       (organization_id, weekday, delivery_time, timezone, enabled, priority_reminders_enabled)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE weekday = VALUES(weekday), delivery_time = VALUES(delivery_time),
         timezone = VALUES(timezone), enabled = VALUES(enabled),
         priority_reminders_enabled = VALUES(priority_reminders_enabled),
         updated_at = UTC_TIMESTAMP(3)`,
      [organizationId, schedule.day, `${schedule.time}:00`, schedule.timezone, Boolean(schedule.deliveryArmed),
        Boolean(schedule.priorityRemindersEnabled)]
    );
    return { configured: true, stored: true };
  });
}
