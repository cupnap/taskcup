ALTER TABLE plugin_installations DROP CONSTRAINT plugin_installations_storage_bytes_check,
  ADD CONSTRAINT plugin_installations_storage_bytes_check CHECK (storage_bytes BETWEEN 0 AND 67108864) NOT VALID;
ALTER TABLE plugin_installations VALIDATE CONSTRAINT plugin_installations_storage_bytes_check;

CREATE TABLE plugin_storage_quotas (
  installation_id uuid PRIMARY KEY REFERENCES plugin_installations ON DELETE CASCADE,
  bytes integer NOT NULL CHECK (bytes BETWEEN 0 AND 67108864),
  sql_bytes integer NOT NULL CHECK (sql_bytes BETWEEN 0 AND 67108864),
  revision integer NOT NULL CHECK (revision > 0)
);
