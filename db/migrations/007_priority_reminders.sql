ALTER TABLE delivery_schedules
  ADD COLUMN priority_reminders_enabled BOOLEAN NOT NULL DEFAULT FALSE AFTER enabled,
  ADD COLUMN reminder_window_start TIME NOT NULL DEFAULT '08:00:00' AFTER priority_reminders_enabled,
  ADD COLUMN reminder_window_end TIME NOT NULL DEFAULT '17:30:00' AFTER reminder_window_start,
  ADD COLUMN reminder_min_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 90 AFTER reminder_window_end,
  ADD COLUMN reminder_max_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 180 AFTER reminder_min_minutes;
