CREATE TABLE plugin_web_trigger_urls (
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  trigger_key text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  PRIMARY KEY (installation_id,trigger_key)
);
