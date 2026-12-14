-- audit_entries is large: its new checks are validated by the background backfill worker, not under the migration lock.
INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.audit_entries.outcome','audit_entries','audit_entries_outcome_check'),
  ('schema.audit_entries.coverage_level','audit_entries','audit_entries_coverage_level_check');
