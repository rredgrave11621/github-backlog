import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseMigrationStatements } from "../lib/mariadb-migrations.mjs";

test("initial MariaDB schema contains the report, evidence, schedule, and queue tables", async () => {
  const path = fileURLToPath(new URL("../db/migrations/001_initial.sql", import.meta.url));
  const statements = parseMigrationStatements(await readFile(path, "utf8"));
  const schema = statements.join("\n");
  for (const table of [
    "organizations", "repositories", "collection_runs", "backlog_reports", "test_health_reports",
    "repository_test_health", "people", "backlog_items", "accountability_actions",
    "delivery_schedules", "refresh_requests"
  ]) {
    assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
  }
  assert.match(schema, /ENGINE=InnoDB/g);
  assert.doesNotMatch(schema, /DEFAULT UTC_TIMESTAMP/);
});

test("the follow-up migration normalizes work items separately from accountability actions", async () => {
  const path = fileURLToPath(new URL("../db/migrations/002_unique_backlog_items.sql", import.meta.url));
  const schema = (await readFile(path, "utf8"));
  assert.match(schema, /work_type = 'review'/);
  assert.match(schema, /SET a\.backlog_item_id = duplicates\.keep_id/);
  assert.match(schema, /UNIQUE KEY uq_backlog_items_run_item/);
});

test("person history migration stores compact per-refresh score and severity summaries", async () => {
  const path = fileURLToPath(new URL("../db/migrations/019_person_backlog_history.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS person_backlog_run_summaries/);
  assert.match(schema, /ix_person_backlog_history \(person_id, generated_at, run_id\)/);
  assert.match(schema, /neglect_score INT UNSIGNED/);
  assert.match(schema, /INSERT IGNORE INTO person_backlog_run_summaries/);
});

test("member primary-team migration stores only an optional deterministic grouping override", async () => {
  const path = fileURLToPath(new URL("../db/migrations/020_member_primary_teams.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /ADD COLUMN primary_team_slug VARCHAR\(100\) NULL/);
  assert.match(schema, /ix_google_chat_recipients_primary_team/);
  assert.doesNotMatch(schema, /token|password|secret/i);
});

test("CI team alias migration moves saved primary overrides to SRE", async () => {
  const path = fileURLToPath(new URL("../db/migrations/021_merge_ci_team_into_sre.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /SET primary_team_slug = 'sre'/);
  assert.match(schema, /WHERE primary_team_slug = 'ci'/);
  assert.doesNotMatch(schema, /DELETE|DROP|token|password|secret/i);
});

test("bot activity migration adds sortable normalized counters without storing comment bodies", async () => {
  const path = fileURLToPath(new URL("../db/migrations/003_bot_activity.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /bot_touch_count/);
  assert.match(schema, /human_reply_count/);
  assert.match(schema, /bot_activity_json/);
  assert.doesNotMatch(schema, /comment_body/);
});

test("admin authentication migration stores password hashes and expiring server sessions", async () => {
  const path = fileURLToPath(new URL("../db/migrations/004_admin_auth.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS admin_users/);
  assert.match(schema, /password_hash/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS admin_sessions/);
  assert.match(schema, /expires_at/);
  assert.doesNotMatch(schema, /password\s+VARCHAR/i);
});

test("repository ownership migration preserves deterministic GitHub API evidence", async () => {
  const path = fileURLToPath(new URL("../db/migrations/005_repository_ownership.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /ALTER TABLE repositories/);
  assert.match(schema, /ownership_json JSON/);
});

test("Google Chat migration stores mappings and idempotent delivery history without the webhook secret", async () => {
  const path = fileURLToPath(new URL("../db/migrations/006_google_chat_delivery.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS google_chat_recipients/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS google_chat_delivery_runs/);
  assert.match(schema, /UNIQUE KEY uq_google_chat_delivery_key/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS google_chat_delivery_messages/);
  assert.doesNotMatch(schema, /webhook_url|webhook_token|chat\.googleapis\.com/i);
});

test("legacy priority reminder migration contains the fields removed by the continuous scheduler migration", async () => {
  const path = fileURLToPath(new URL("../db/migrations/007_priority_reminders.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /priority_reminders_enabled/);
  assert.match(schema, /reminder_window_start/);
  assert.match(schema, /reminder_window_end/);
  assert.match(schema, /reminder_min_minutes/);
  assert.match(schema, /reminder_max_minutes/);
  assert.doesNotMatch(schema, /webhook|token|secret/i);
});

test("Telegram mention migration adds an optional username beside an optional Chat ID", async () => {
  const path = fileURLToPath(new URL("../db/migrations/008_telegram_mentions.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /MODIFY COLUMN chat_user_id VARCHAR\(128\) NULL/);
  assert.match(schema, /telegram_username VARCHAR\(32\) NULL/);
  assert.doesNotMatch(schema, /token|password|secret/i);
});

test("continuous reminder migration adds deterministic event history and removes work-hour fields", async () => {
  const path = fileURLToPath(new URL("../db/migrations/009_continuous_priority_reminders.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS priority_reminder_events/);
  assert.match(schema, /UNIQUE KEY uq_priority_reminder_delivery/);
  assert.match(schema, /DROP COLUMN reminder_window_start/);
  assert.match(schema, /DROP COLUMN reminder_window_end/);
  assert.match(schema, /DROP COLUMN reminder_min_minutes/);
  assert.match(schema, /DROP COLUMN reminder_max_minutes/);
});

test("acknowledgement migration stores one active snooze per exact action", async () => {
  const path = fileURLToPath(new URL("../db/migrations/010_reminder_acknowledgements.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS reminder_acknowledgements/);
  assert.match(schema, /UNIQUE KEY uq_reminder_acknowledgement_action \(organization_id, action_key\)/);
  assert.match(schema, /snoozed_until DATETIME\(3\) NOT NULL/);
  assert.doesNotMatch(schema, /token|secret/i);
});

test("acknowledgement expiry migration adds a restart-safe notification claim", async () => {
  const path = fileURLToPath(new URL("../db/migrations/011_acknowledgement_expiry_notifications.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /resume_notification_claimed_at DATETIME\(3\) NULL/);
  assert.match(schema, /resume_notified_at DATETIME\(3\) NULL/);
  assert.match(schema, /resume_notification_outcome VARCHAR\(24\) NULL/);
  assert.match(schema, /ix_reminder_acknowledgement_resume/);
});

test("test-health audit migration adds daily schedules and durable request progress", async () => {
  const path = fileURLToPath(new URL("../db/migrations/012_test_health_audits.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS test_health_audit_schedules/);
  assert.match(schema, /last_scheduled_local_date DATE NULL/);
  assert.match(schema, /ADD COLUMN request_source VARCHAR\(20\)/);
  assert.match(schema, /ADD COLUMN progress_current INT UNSIGNED NULL/);
  assert.match(schema, /UNIQUE KEY uq_refresh_scheduled_day/);
});

test("container security migration stores digest-pinned Trivy runs and normalized findings", async () => {
  const path = fileURLToPath(new URL("../db/migrations/013_container_security.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS container_scan_schedules/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS container_scan_runs/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS container_image_scan_results/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS container_vulnerability_findings/);
  assert.match(schema, /image_digest VARCHAR\(128\) NOT NULL/);
  assert.match(schema, /UNIQUE KEY uq_container_result_target/);
  assert.doesNotMatch(schema, /registry_password|github_token|access_token/i);
});

test("incremental container scan migration stores one current result per package and targeted request options", async () => {
  const path = fileURLToPath(new URL("../db/migrations/014_incremental_container_scans.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /ADD COLUMN request_options_json JSON NULL/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS container_image_current/);
  assert.match(schema, /PRIMARY KEY \(organization_id, package_name\)/);
  assert.match(schema, /source_request_id CHAR\(36\) NOT NULL/);
  assert.doesNotMatch(schema, /token|password|secret/i);
});

test("container cooldown migration enables a configurable twelve-hour per-package policy", async () => {
  const path = fileURLToPath(new URL("../db/migrations/015_container_scan_cooldown.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /ADD COLUMN cooldown_hours SMALLINT UNSIGNED NOT NULL DEFAULT 12/);
  assert.match(schema, /SET enabled = TRUE, cooldown_hours = 12/);
  assert.doesNotMatch(schema, /token|password|secret/i);
});

test("work email mapping migration adds an optional address without storing Gmail credentials", async () => {
  const path = fileURLToPath(new URL("../db/migrations/016_work_email_mappings.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /ADD COLUMN work_email VARCHAR\(320\) NULL/);
  assert.doesNotMatch(schema, /password|token|secret/i);
});

test("member role migration adds an explicit developer or manager classification", async () => {
  const path = fileURLToPath(new URL("../db/migrations/017_member_delivery_roles.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /ADD COLUMN member_role ENUM\('developer', 'manager'\) NOT NULL DEFAULT 'developer'/);
  assert.doesNotMatch(schema, /password|token|secret/i);
});

test("history compaction migration keeps exact payloads and adds an indexed summary timeline", async () => {
  const path = fileURLToPath(new URL("../db/migrations/018_lossless_history_compaction.sql", import.meta.url));
  const schema = await readFile(path, "utf8");
  assert.match(schema, /report_gzip LONGBLOB/);
  assert.match(schema, /report_sha256 BINARY\(32\)/);
  assert.match(schema, /detail_indexed BOOLEAN/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS backlog_run_summaries/);
  assert.match(schema, /ix_backlog_summary_history \(organization_id, generated_at, run_id\)/);
  assert.match(schema, /INSERT IGNORE INTO backlog_run_summaries/);
  assert.doesNotMatch(schema, /DROP TABLE|TRUNCATE/i);
});
