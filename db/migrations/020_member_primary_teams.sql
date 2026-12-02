ALTER TABLE google_chat_recipients
  ADD COLUMN primary_team_slug VARCHAR(100) NULL AFTER member_role;

CREATE INDEX ix_google_chat_recipients_primary_team
  ON google_chat_recipients (organization_id, primary_team_slug);
