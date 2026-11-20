CREATE TABLE IF NOT EXISTS google_chat_recipients (
  organization_id BIGINT UNSIGNED NOT NULL,
  github_login VARCHAR(100) NOT NULL,
  chat_user_id VARCHAR(128) NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (organization_id, github_login),
  KEY ix_google_chat_recipients_enabled (organization_id, enabled),
  CONSTRAINT fk_google_chat_recipients_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS google_chat_delivery_runs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id BIGINT UNSIGNED NOT NULL,
  delivery_key VARCHAR(220) NOT NULL,
  snapshot_generated_at DATETIME(3) NOT NULL,
  scheduled_for VARCHAR(64) NOT NULL,
  thread_key VARCHAR(128) NOT NULL,
  status VARCHAR(24) NOT NULL,
  root_message_name VARCHAR(512) NULL,
  attempted_count INT UNSIGNED NOT NULL DEFAULT 0,
  delivered_count INT UNSIGNED NOT NULL DEFAULT 0,
  failed_count INT UNSIGNED NOT NULL DEFAULT 0,
  error_message TEXT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  completed_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_google_chat_delivery_key (delivery_key),
  KEY ix_google_chat_delivery_latest (organization_id, started_at),
  CONSTRAINT fk_google_chat_delivery_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS google_chat_delivery_messages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  delivery_run_id BIGINT UNSIGNED NOT NULL,
  github_login VARCHAR(100) NULL,
  chat_user_id VARCHAR(128) NULL,
  message_kind VARCHAR(24) NOT NULL,
  status VARCHAR(24) NOT NULL,
  attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
  message_name VARCHAR(512) NULL,
  error_message TEXT NULL,
  delivered_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_google_chat_delivery_message (delivery_run_id, message_kind, github_login),
  CONSTRAINT fk_google_chat_delivery_message_run FOREIGN KEY (delivery_run_id) REFERENCES google_chat_delivery_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
