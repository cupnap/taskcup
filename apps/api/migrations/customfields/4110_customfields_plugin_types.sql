ALTER TABLE customfield_definitions
  ADD COLUMN plugin_type jsonb,
  ADD COLUMN plugin_revision integer;

ALTER TABLE customfield_definitions
  ADD CONSTRAINT customfield_plugin_type_matches_storage
  CHECK ((plugin_type IS NULL AND plugin_revision IS NULL) OR
    (plugin_type IS NOT NULL AND jsonb_typeof(plugin_type)='object' AND
      (plugin_type->>'kind') IS NOT DISTINCT FROM kind AND plugin_revision IS NOT NULL AND plugin_revision>0))
  NOT VALID;
