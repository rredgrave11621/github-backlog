ALTER TABLE container_scan_schedules
  ADD COLUMN cooldown_hours SMALLINT UNSIGNED NOT NULL DEFAULT 12 AFTER enabled;

UPDATE container_scan_schedules
SET enabled = TRUE, cooldown_hours = 12;
