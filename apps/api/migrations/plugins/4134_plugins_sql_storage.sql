CREATE TABLE plugin_sql_migrations (
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  steps jsonb NOT NULL,
  PRIMARY KEY (installation_id, version)
);

CREATE TABLE plugin_sql_namespaces (
  installation_id uuid PRIMARY KEY REFERENCES plugin_installations ON DELETE CASCADE,
  name text UNIQUE NOT NULL CHECK (name ~ '^trk_sql_[a-f0-9]{32}$')
);
