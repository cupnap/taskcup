CREATE TABLE automation_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL,
  enabled boolean NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  owner_id uuid NOT NULL REFERENCES users(id),
  notify_on_error boolean NOT NULL,
  project_ids uuid[],
  trigger jsonb NOT NULL,
  steps jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  scheduled_minute timestamptz,
  CHECK (project_id IS NULL OR project_ids = ARRAY[project_id] AND project_ids IS NOT NULL)
);
CREATE INDEX automation_rules_project ON automation_rules(project_id,name,id);
CREATE INDEX automation_rules_events ON automation_rules USING gin((trigger->'events')) WHERE enabled;
CREATE INDEX automation_rules_schedule ON automation_rules(scheduled_minute,id) WHERE enabled AND trigger->>'kind'='scheduled';
CREATE TABLE automation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id uuid NOT NULL REFERENCES automation_rules(id),
  rule_version integer NOT NULL,
  source text NOT NULL,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  issue_id uuid,
  initiator_id uuid,
  context jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','success','skipped','failed','limited')),
  code text,
  steps integer NOT NULL DEFAULT 0,
  trace jsonb NOT NULL DEFAULT '[]',
  writer_xid xid8,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(rule_id,source)
);
CREATE INDEX automation_runs_ready ON automation_runs(created_at,id) WHERE status='queued';
CREATE INDEX automation_runs_rule ON automation_runs(rule_id,created_at DESC,id DESC);
CREATE INDEX automation_runs_global ON automation_runs(created_at DESC,id DESC);
CREATE INDEX automation_runs_writer ON automation_runs(writer_xid) WHERE writer_xid IS NOT NULL;
ALTER TABLE automation_rules ADD COLUMN deleted boolean NOT NULL DEFAULT false;
CREATE TABLE automation_usage (
  month date PRIMARY KEY,
  steps bigint NOT NULL DEFAULT 0,
  threshold integer NOT NULL DEFAULT 0
);
CREATE TABLE automation_limits (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  plan text NOT NULL DEFAULT 'dc' CHECK(plan IN ('dc','free','standard','premium','enterprise')),
  monthly_limit integer CHECK(monthly_limit>=0)
);
INSERT INTO automation_limits DEFAULT VALUES;
CREATE TABLE automation_rotation (
  rule_id uuid NOT NULL REFERENCES automation_rules(id),
  step integer NOT NULL,
  last_user uuid NOT NULL,
  PRIMARY KEY(rule_id,step)
);
