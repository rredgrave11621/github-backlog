ALTER TABLE repositories
  ADD COLUMN ownership_json JSON NULL AFTER policy_json;
