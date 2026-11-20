CREATE TABLE IF NOT EXISTS container_scan_schedules (
  organization_id BIGINT UNSIGNED NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  scan_time TIME NOT NULL DEFAULT '03:30:00',
  timezone VARCHAR(100) NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  last_scheduled_local_date DATE NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (organization_id),
  CONSTRAINT fk_container_scan_schedule_organization
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS container_scan_runs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id BIGINT UNSIGNED NOT NULL,
  request_id CHAR(36) NOT NULL,
  status VARCHAR(32) NOT NULL,
  platform VARCHAR(64) NOT NULL,
  trivy_version VARCHAR(64) NULL,
  vulnerability_db_updated_at DATETIME(3) NULL,
  started_at DATETIME(3) NOT NULL,
  completed_at DATETIME(3) NOT NULL,
  summary_json JSON NOT NULL,
  report_json JSON NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_container_scan_request (request_id),
  KEY ix_container_scan_latest (organization_id, completed_at),
  CONSTRAINT fk_container_scan_run_organization
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS container_image_scan_results (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  run_id BIGINT UNSIGNED NOT NULL,
  package_name VARCHAR(255) NOT NULL,
  repository_full_name VARCHAR(255) NULL,
  image_digest VARCHAR(128) NOT NULL,
  tags_json JSON NOT NULL,
  platform VARCHAR(64) NOT NULL,
  risk VARCHAR(24) NOT NULL,
  critical_count INT UNSIGNED NOT NULL DEFAULT 0,
  high_count INT UNSIGNED NOT NULL DEFAULT 0,
  medium_count INT UNSIGNED NOT NULL DEFAULT 0,
  low_count INT UNSIGNED NOT NULL DEFAULT 0,
  unknown_count INT UNSIGNED NOT NULL DEFAULT 0,
  fixable_count INT UNSIGNED NOT NULL DEFAULT 0,
  finding_count INT UNSIGNED NOT NULL DEFAULT 0,
  artifact_path VARCHAR(1024) NULL,
  error_message TEXT NULL,
  scanned_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_container_result_target (run_id, package_name, image_digest, platform),
  KEY ix_container_result_risk (run_id, risk),
  CONSTRAINT fk_container_result_run
    FOREIGN KEY (run_id) REFERENCES container_scan_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS container_vulnerability_findings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  result_id BIGINT UNSIGNED NOT NULL,
  vulnerability_id VARCHAR(128) NOT NULL,
  target_name VARCHAR(512) NOT NULL,
  package_name VARCHAR(255) NOT NULL,
  installed_version VARCHAR(255) NULL,
  fixed_version VARCHAR(255) NULL,
  severity VARCHAR(16) NOT NULL,
  vulnerability_status VARCHAR(64) NULL,
  title TEXT NULL,
  primary_url VARCHAR(1024) NULL,
  PRIMARY KEY (id),
  KEY ix_container_finding_severity (result_id, severity),
  CONSTRAINT fk_container_finding_result
    FOREIGN KEY (result_id) REFERENCES container_image_scan_results(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
