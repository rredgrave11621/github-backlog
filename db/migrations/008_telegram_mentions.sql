ALTER TABLE google_chat_recipients
  MODIFY COLUMN chat_user_id VARCHAR(128) NULL,
  ADD COLUMN telegram_username VARCHAR(32) NULL AFTER chat_user_id;
