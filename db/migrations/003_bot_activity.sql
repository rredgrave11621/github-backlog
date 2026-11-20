ALTER TABLE backlog_items
  ADD COLUMN bot_touch_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER ghost,
  ADD COLUMN human_reply_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER bot_touch_count,
  ADD COLUMN bot_activity_json JSON NULL AFTER human_reply_count,
  ADD KEY ix_backlog_bot_activity (run_id, bot_touch_count);
