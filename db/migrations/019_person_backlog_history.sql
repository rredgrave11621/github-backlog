CREATE TABLE IF NOT EXISTS person_backlog_run_summaries (
  run_id BIGINT UNSIGNED NOT NULL,
  person_id BIGINT UNSIGNED NOT NULL,
  generated_at DATETIME(3) NOT NULL,
  neglect_score INT UNSIGNED NOT NULL DEFAULT 0,
  total_actions INT UNSIGNED NOT NULL DEFAULT 0,
  new_actions INT UNSIGNED NOT NULL DEFAULT 0,
  warn_actions INT UNSIGNED NOT NULL DEFAULT 0,
  critical_actions INT UNSIGNED NOT NULL DEFAULT 0,
  nuke_actions INT UNSIGNED NOT NULL DEFAULT 0,
  ghost_actions INT UNSIGNED NOT NULL DEFAULT 0,
  issue_actions INT UNSIGNED NOT NULL DEFAULT 0,
  pull_request_actions INT UNSIGNED NOT NULL DEFAULT 0,
  review_actions INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, person_id),
  KEY ix_person_backlog_history (person_id, generated_at, run_id),
  CONSTRAINT fk_person_backlog_summary_run FOREIGN KEY (run_id) REFERENCES collection_runs(id) ON DELETE CASCADE,
  CONSTRAINT fk_person_backlog_summary_person FOREIGN KEY (person_id) REFERENCES people(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO person_backlog_run_summaries
  (run_id, person_id, generated_at, neglect_score, total_actions, new_actions, warn_actions,
   critical_actions, nuke_actions, ghost_actions, issue_actions, pull_request_actions, review_actions)
SELECT b.run_id, a.person_id, c.generated_at,
  GREATEST(0, SUM(a.score)), COUNT(*),
  SUM(b.severity = 'new'), SUM(b.severity = 'warn'), SUM(b.severity = 'crit'), SUM(b.severity = 'nuke'),
  SUM(b.ghost = TRUE), SUM(a.action_kind = 'issue'), SUM(a.action_kind = 'pull_request'), SUM(a.action_kind = 'review')
FROM accountability_actions a
JOIN backlog_items b ON b.id = a.backlog_item_id
JOIN collection_runs c ON c.id = b.run_id
WHERE c.status = 'completed'
GROUP BY b.run_id, a.person_id, c.generated_at;
