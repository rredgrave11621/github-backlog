ALTER TABLE refresh_requests
  ADD COLUMN request_options_json JSON NULL AFTER scheduled_local_date;

CREATE TABLE IF NOT EXISTS container_image_current (
  organization_id BIGINT UNSIGNED NOT NULL,
  package_name VARCHAR(255) NOT NULL,
  result_json JSON NOT NULL,
  platform VARCHAR(64) NOT NULL,
  trivy_version VARCHAR(64) NULL,
  vulnerability_db_updated_at DATETIME(3) NULL,
  source_request_id CHAR(36) NOT NULL,
  scanned_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (organization_id, package_name),
  KEY ix_container_current_request (source_request_id),
  KEY ix_container_current_scanned (organization_id, scanned_at),
  CONSTRAINT fk_container_current_organization
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
