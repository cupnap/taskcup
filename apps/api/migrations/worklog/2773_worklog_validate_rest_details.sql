INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('worklog.rest_editor_fk','worklog_entries','worklog_entries_editor_id_fkey'),
  ('worklog.rest_properties_check','worklog_entries','worklog_entries_properties_check');
