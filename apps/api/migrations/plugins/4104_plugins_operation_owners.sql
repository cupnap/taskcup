CREATE TABLE plugin_operation_owners (
  id text PRIMARY KEY,
  last_served_at timestamptz
);
INSERT INTO plugin_operation_owners(id)
SELECT DISTINCT key FROM plugin_operations WHERE status='pending';
