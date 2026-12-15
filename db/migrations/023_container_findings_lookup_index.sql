CREATE INDEX IF NOT EXISTS ix_container_image_package_scan
  ON container_image_scan_results (package_name, scanned_at, run_id);
