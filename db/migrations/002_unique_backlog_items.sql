UPDATE backlog_items
SET item_key = CONCAT(IF(work_type = 'review', 'pull_request', work_type), ':', COALESCE(repository_id, 0), '#', COALESCE(github_number, 0)),
    work_type = IF(work_type = 'review', 'pull_request', work_type);

UPDATE accountability_actions a
JOIN backlog_items b ON b.id = a.backlog_item_id
JOIN (
  SELECT run_id, item_key, MIN(id) AS keep_id
  FROM backlog_items
  GROUP BY run_id, item_key
  HAVING COUNT(*) > 1
) duplicates ON duplicates.run_id = b.run_id AND duplicates.item_key = b.item_key
SET a.backlog_item_id = duplicates.keep_id
WHERE b.id <> duplicates.keep_id;

DELETE b
FROM backlog_items b
JOIN (
  SELECT run_id, item_key, MIN(id) AS keep_id
  FROM backlog_items
  GROUP BY run_id, item_key
  HAVING COUNT(*) > 1
) duplicates ON duplicates.run_id = b.run_id AND duplicates.item_key = b.item_key
WHERE b.id <> duplicates.keep_id;

ALTER TABLE backlog_items
ADD UNIQUE KEY uq_backlog_items_run_item (run_id, item_key);
