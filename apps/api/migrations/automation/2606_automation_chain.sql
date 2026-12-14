ALTER TABLE automation_rules ADD COLUMN allow_rule_trigger boolean NOT NULL DEFAULT false;
ALTER TABLE automation_runs ADD COLUMN chain_depth smallint NOT NULL DEFAULT 0 CHECK (chain_depth BETWEEN 0 AND 10);
