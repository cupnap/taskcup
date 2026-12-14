ALTER TABLE automation_limits ADD COLUMN version integer NOT NULL DEFAULT 0;

-- The previous release still reads the billing columns during a rolling upgrade or after a rollback.
COMMENT ON COLUMN automation_limits.plan IS 'Legacy billing column retained for rolling upgrades and rollbacks';
COMMENT ON COLUMN automation_limits.allow_overage IS 'Legacy billing column retained for rolling upgrades and rollbacks';
COMMENT ON COLUMN automation_usage.overage_steps IS 'Legacy billing column retained for rolling upgrades and rollbacks';

ALTER TABLE automation_usage
  ADD COLUMN executions bigint NOT NULL DEFAULT 0,
  ADD CONSTRAINT automation_usage_executions_check CHECK (executions>=0) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name)
VALUES ('automation.usage_executions_check','automation_usage','automation_usage_executions_check');

-- Existing per-owner counters include the site-wide owner for runs without a project.
INSERT INTO automation_usage(month,executions)
  SELECT month,sum(executions)::bigint FROM automation_project_usage GROUP BY month
  ON CONFLICT(month) DO UPDATE SET executions=excluded.executions;

-- The former step thresholds do not describe the new execution counter.
UPDATE automation_usage SET threshold=0 WHERE threshold<>0;

CREATE TABLE automation_project_limits (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  monthly_limit integer CHECK(monthly_limit>=0),
  inherit boolean NOT NULL,
  version integer NOT NULL CHECK(version>0),
  CHECK(NOT inherit OR monthly_limit IS NULL)
);
