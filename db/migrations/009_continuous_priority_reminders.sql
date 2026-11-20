CREATE TABLE IF NOT EXISTS priority_reminder_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id BIGINT UNSIGNED NOT NULL,
  delivery_key VARCHAR(220) NOT NULL,
  action_key VARCHAR(255) NOT NULL,
  github_login VARCHAR(100) NOT NULL,
  severity VARCHAR(16) NOT NULL,
  item_score INT NOT NULL,
  sent_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_priority_reminder_delivery (delivery_key),
  KEY ix_priority_reminder_action (organization_id, action_key, sent_at),
  KEY ix_priority_reminder_person (organization_id, github_login, sent_at),
  KEY ix_priority_reminder_latest (organization_id, sent_at),
  CONSTRAINT fk_priority_reminder_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE delivery_schedules
  DROP COLUMN reminder_window_start,
  DROP COLUMN reminder_window_end,
  DROP COLUMN reminder_min_minutes,
  DROP COLUMN reminder_max_minutes;
