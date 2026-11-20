CREATE TABLE IF NOT EXISTS organizations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  login VARCHAR(100) NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_organizations_login (login)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS repositories (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id BIGINT UNSIGNED NOT NULL,
  full_name VARCHAR(255) NOT NULL,
  repository_url VARCHAR(1024) NULL,
  default_branch VARCHAR(255) NULL,
  visibility VARCHAR(32) NULL,
  language VARCHAR(100) NULL,
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  fork BOOLEAN NOT NULL DEFAULT FALSE,
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  policy_json JSON NULL,
  first_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_repositories_org_name (organization_id, full_name),
  KEY ix_repositories_org_flags (organization_id, archived, disabled),
  CONSTRAINT fk_repositories_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS collection_runs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id BIGINT UNSIGNED NOT NULL,
  cycle_id VARCHAR(180) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  status VARCHAR(24) NOT NULL,
  generated_at DATETIME(3) NOT NULL,
  policy_version INT NULL,
  summary_json JSON NULL,
  error_message TEXT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  completed_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_collection_runs_cycle (cycle_id),
  KEY ix_collection_runs_latest (organization_id, status, generated_at),
  CONSTRAINT fk_collection_runs_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS backlog_reports (
  run_id BIGINT UNSIGNED NOT NULL,
  report_json JSON NOT NULL,
  PRIMARY KEY (run_id),
  CONSTRAINT fk_backlog_reports_run FOREIGN KEY (run_id) REFERENCES collection_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS test_health_reports (
  run_id BIGINT UNSIGNED NOT NULL,
  report_json JSON NOT NULL,
  PRIMARY KEY (run_id),
  CONSTRAINT fk_test_health_reports_run FOREIGN KEY (run_id) REFERENCES collection_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS summary_reports (
  run_id BIGINT UNSIGNED NOT NULL,
  report_json JSON NOT NULL,
  PRIMARY KEY (run_id),
  CONSTRAINT fk_summary_reports_run FOREIGN KEY (run_id) REFERENCES collection_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS repository_test_health (
  run_id BIGINT UNSIGNED NOT NULL,
  repository_id BIGINT UNSIGNED NOT NULL,
  classification VARCHAR(40) NOT NULL,
  health_state VARCHAR(40) NULL,
  test_file_count INT UNSIGNED NOT NULL DEFAULT 0,
  unit_test_count INT UNSIGNED NOT NULL DEFAULT 0,
  integration_test_count INT UNSIGNED NOT NULL DEFAULT 0,
  e2e_test_count INT UNSIGNED NOT NULL DEFAULT 0,
  other_test_count INT UNSIGNED NOT NULL DEFAULT 0,
  ci_configured BOOLEAN NOT NULL DEFAULT FALSE,
  test_command_detected BOOLEAN NOT NULL DEFAULT FALSE,
  executed_in_ci BOOLEAN NOT NULL DEFAULT FALSE,
  workflow_count INT UNSIGNED NOT NULL DEFAULT 0,
  evidence_complete BOOLEAN NOT NULL DEFAULT FALSE,
  evidence_json JSON NOT NULL,
  reasons_json JSON NOT NULL,
  PRIMARY KEY (run_id, repository_id),
  KEY ix_test_health_classification (classification, run_id),
  KEY ix_test_health_execution (executed_in_ci, ci_configured, run_id),
  CONSTRAINT fk_test_health_run FOREIGN KEY (run_id) REFERENCES collection_runs(id) ON DELETE CASCADE,
  CONSTRAINT fk_test_health_repository FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS people (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id BIGINT UNSIGNED NOT NULL,
  github_login VARCHAR(100) NOT NULL,
  display_name VARCHAR(255) NULL,
  avatar_url VARCHAR(1024) NULL,
  first_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_people_org_login (organization_id, github_login),
  CONSTRAINT fk_people_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS backlog_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  run_id BIGINT UNSIGNED NOT NULL,
  repository_id BIGINT UNSIGNED NULL,
  item_key VARCHAR(512) NOT NULL,
  github_number INT UNSIGNED NULL,
  work_type VARCHAR(32) NOT NULL,
  title TEXT NOT NULL,
  item_url VARCHAR(1024) NULL,
  github_updated_at DATETIME(3) NULL,
  age_days INT UNSIGNED NOT NULL,
  severity VARCHAR(16) NOT NULL,
  ghost BOOLEAN NOT NULL DEFAULT FALSE,
  evidence_json JSON NOT NULL,
  PRIMARY KEY (id),
  KEY ix_backlog_items_run (run_id),
  KEY ix_backlog_items_repository (repository_id, severity),
  CONSTRAINT fk_backlog_items_run FOREIGN KEY (run_id) REFERENCES collection_runs(id) ON DELETE CASCADE,
  CONSTRAINT fk_backlog_items_repository FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS accountability_actions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  backlog_item_id BIGINT UNSIGNED NOT NULL,
  person_id BIGINT UNSIGNED NOT NULL,
  action_kind VARCHAR(32) NOT NULL,
  score INT NOT NULL,
  detail_json JSON NULL,
  PRIMARY KEY (id),
  KEY ix_accountability_person (person_id, action_kind),
  CONSTRAINT fk_accountability_item FOREIGN KEY (backlog_item_id) REFERENCES backlog_items(id) ON DELETE CASCADE,
  CONSTRAINT fk_accountability_person FOREIGN KEY (person_id) REFERENCES people(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS delivery_schedules (
  organization_id BIGINT UNSIGNED NOT NULL,
  weekday VARCHAR(12) NOT NULL,
  delivery_time TIME NOT NULL,
  timezone VARCHAR(100) NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (organization_id),
  CONSTRAINT fk_delivery_schedule_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS refresh_requests (
  id CHAR(36) NOT NULL,
  organization_id BIGINT UNSIGNED NOT NULL,
  report_kind VARCHAR(32) NOT NULL,
  status VARCHAR(24) NOT NULL,
  requested_at DATETIME(3) NOT NULL,
  started_at DATETIME(3) NULL,
  completed_at DATETIME(3) NULL,
  worker_id VARCHAR(255) NULL,
  error_message TEXT NULL,
  PRIMARY KEY (id),
  KEY ix_refresh_claim (status, requested_at),
  KEY ix_refresh_organization (organization_id, report_kind, status),
  CONSTRAINT fk_refresh_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
