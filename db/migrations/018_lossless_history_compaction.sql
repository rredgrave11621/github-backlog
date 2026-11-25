ALTER TABLE backlog_reports
  MODIFY COLUMN report_json JSON NULL,
  ADD COLUMN report_gzip LONGBLOB NULL AFTER report_json,
  ADD COLUMN report_sha256 BINARY(32) NULL AFTER report_gzip,
  ADD COLUMN report_bytes INT UNSIGNED NULL AFTER report_sha256;

ALTER TABLE test_health_reports
  MODIFY COLUMN report_json JSON NULL,
  ADD COLUMN report_gzip LONGBLOB NULL AFTER report_json,
  ADD COLUMN report_sha256 BINARY(32) NULL AFTER report_gzip,
  ADD COLUMN report_bytes INT UNSIGNED NULL AFTER report_sha256;

ALTER TABLE summary_reports
  MODIFY COLUMN report_json JSON NULL,
  ADD COLUMN report_gzip LONGBLOB NULL AFTER report_json,
  ADD COLUMN report_sha256 BINARY(32) NULL AFTER report_gzip,
  ADD COLUMN report_bytes INT UNSIGNED NULL AFTER report_sha256;

ALTER TABLE collection_runs
  ADD COLUMN detail_indexed BOOLEAN NOT NULL DEFAULT FALSE AFTER summary_json,
  ADD KEY ix_collection_runs_history (organization_id, generated_at, id);

UPDATE collection_runs c
JOIN (SELECT DISTINCT run_id FROM backlog_items) indexed ON indexed.run_id = c.id
SET c.detail_indexed = TRUE;

CREATE TABLE IF NOT EXISTS backlog_run_summaries (
  run_id BIGINT UNSIGNED NOT NULL,
  organization_id BIGINT UNSIGNED NOT NULL,
  generated_at DATETIME(3) NOT NULL,
  summary_json JSON NOT NULL,
  PRIMARY KEY (run_id),
  KEY ix_backlog_summary_history (organization_id, generated_at, run_id),
  CONSTRAINT fk_backlog_summary_run FOREIGN KEY (run_id) REFERENCES collection_runs(id) ON DELETE CASCADE,
  CONSTRAINT fk_backlog_summary_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO backlog_run_summaries (run_id, organization_id, generated_at, summary_json)
SELECT id, organization_id, generated_at, JSON_EXTRACT(summary_json, '$.backlog')
FROM collection_runs
WHERE status = 'completed'
  AND JSON_EXTRACT(summary_json, '$.backlog') IS NOT NULL;
