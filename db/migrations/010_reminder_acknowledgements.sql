CREATE TABLE IF NOT EXISTS reminder_acknowledgements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id BIGINT UNSIGNED NOT NULL,
  action_key VARCHAR(255) NOT NULL,
  github_login VARCHAR(100) NOT NULL,
  repository_name VARCHAR(255) NOT NULL,
  item_kind VARCHAR(32) NOT NULL,
  item_number BIGINT UNSIGNED NOT NULL,
  acknowledged_at DATETIME(3) NOT NULL,
  snoozed_until DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_reminder_acknowledgement_action (organization_id, action_key),
  KEY ix_reminder_acknowledgement_active (organization_id, snoozed_until),
  CONSTRAINT fk_reminder_acknowledgement_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
