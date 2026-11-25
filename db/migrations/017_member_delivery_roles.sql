ALTER TABLE google_chat_recipients
  ADD COLUMN member_role ENUM('developer', 'manager') NOT NULL DEFAULT 'developer' AFTER work_email;
