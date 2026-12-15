CREATE TABLE IF NOT EXISTS container_package_inventories (
  organization_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  packages_json JSON NOT NULL,
  collected_at DATETIME(3) NOT NULL,
  CONSTRAINT fk_container_package_inventory_organization
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
