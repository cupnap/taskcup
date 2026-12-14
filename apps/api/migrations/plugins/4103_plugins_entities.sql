CREATE TABLE plugin_entities (
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  entity text NOT NULL,
  key text NOT NULL,
  encoded_value text NOT NULL,
  bytes integer GENERATED ALWAYS AS (octet_length(encoded_value)) STORED,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (installation_id, entity, key)
);

CREATE TABLE plugin_entity_indexes (
  installation_id uuid NOT NULL,
  entity text NOT NULL,
  index_name text NOT NULL,
  indexed_values text[] NOT NULL,
  key text NOT NULL,
  PRIMARY KEY (installation_id, entity, index_name, indexed_values, key),
  FOREIGN KEY(installation_id, entity, key) REFERENCES plugin_entities ON DELETE CASCADE
);
CREATE INDEX plugin_entity_indexes_by_record ON plugin_entity_indexes(installation_id,entity,key);
