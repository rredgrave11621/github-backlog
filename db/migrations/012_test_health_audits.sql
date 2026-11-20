CREATE TABLE IF NOT EXISTS test_health_audit_schedules (
  organization_id BIGINT UNSIGNED NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  audit_time TIME NOT NULL DEFAULT '02:00:00',
  timezone VARCHAR(100) NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  last_scheduled_local_date DATE NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (organization_id),
  CONSTRAINT fk_test_health_audit_schedule_organization
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE refresh_requests
  ADD COLUMN request_source VARCHAR(20) NOT NULL DEFAULT 'manual' AFTER report_kind,
  ADD COLUMN scheduled_local_date DATE NULL AFTER request_source,
  ADD COLUMN progress_current INT UNSIGNED NULL AFTER worker_id,
  ADD COLUMN progress_total INT UNSIGNED NULL AFTER progress_current,
  ADD UNIQUE KEY uq_refresh_scheduled_day
    (organization_id, report_kind, request_source, scheduled_local_date);
