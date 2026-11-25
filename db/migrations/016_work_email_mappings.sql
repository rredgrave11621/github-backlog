ALTER TABLE google_chat_recipients
  ADD COLUMN work_email VARCHAR(320) NULL AFTER telegram_username;
