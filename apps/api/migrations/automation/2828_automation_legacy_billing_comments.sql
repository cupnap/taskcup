-- Refresh the descriptions on installations that already applied the execution limit migration.
COMMENT ON COLUMN automation_limits.plan IS 'Legacy billing column retained for rolling upgrades and rollbacks';
COMMENT ON COLUMN automation_limits.allow_overage IS 'Legacy billing column retained for rolling upgrades and rollbacks';
COMMENT ON COLUMN automation_usage.overage_steps IS 'Legacy billing column retained for rolling upgrades and rollbacks';
