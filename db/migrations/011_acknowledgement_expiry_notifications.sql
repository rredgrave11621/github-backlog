ALTER TABLE reminder_acknowledgements
  ADD COLUMN resume_notification_claimed_at DATETIME(3) NULL AFTER snoozed_until,
  ADD COLUMN resume_notified_at DATETIME(3) NULL AFTER resume_notification_claimed_at,
  ADD COLUMN resume_notification_outcome VARCHAR(24) NULL AFTER resume_notified_at,
  ADD KEY ix_reminder_acknowledgement_resume (organization_id, resume_notified_at, snoozed_until);
