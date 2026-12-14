ALTER TABLE automation_rules
  ADD COLUMN folder text,
  ADD COLUMN labels text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT automation_rules_folder_check CHECK (folder IS NULL OR char_length(folder) BETWEEN 1 AND 100) NOT VALID,
  ADD CONSTRAINT automation_rules_labels_check CHECK (cardinality(labels) <= 20) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('automation.rules_folder_check','automation_rules','automation_rules_folder_check'),
  ('automation.rules_labels_check','automation_rules','automation_rules_labels_check');
