UPDATE google_chat_recipients
SET primary_team_slug = 'sre', updated_at = UTC_TIMESTAMP(3)
WHERE primary_team_slug = 'ci';
