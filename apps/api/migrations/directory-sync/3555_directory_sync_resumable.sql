ALTER TABLE directory_sync_runs ADD COLUMN phase text,
  ADD COLUMN apply_cursor bigint NOT NULL DEFAULT 0,
  ADD COLUMN conflicts integer NOT NULL DEFAULT 0,
  ADD COLUMN apply_attempt integer NOT NULL DEFAULT 0,
  ADD COLUMN baseline int,
  ADD COLUMN affected_projects uuid[] NOT NULL DEFAULT '{}';

CREATE TABLE directory_sync_stage (
  run_id uuid NOT NULL REFERENCES directory_sync_runs ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('user','group')),
  external_id text NOT NULL,
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  data jsonb,
  target_id uuid,
  PRIMARY KEY (run_id,kind,external_id)
);
CREATE INDEX directory_sync_stage_order ON directory_sync_stage(run_id,kind,ordinal);

CREATE TABLE directory_sync_conflicts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES directory_sync_sources ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES directory_sync_runs ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('user','group')),
  external_id text NOT NULL,
  label text NOT NULL,
  candidate_id uuid,
  resolution text CHECK (resolution IN ('skip','link')),
  UNIQUE (run_id,kind,external_id)
);
CREATE INDEX directory_sync_conflicts_history ON directory_sync_conflicts(source_id,kind,external_id,run_id);
CREATE INDEX directory_sync_conflicts_run ON directory_sync_conflicts(source_id,run_id,id);

CREATE TABLE directory_sync_deactivation_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES directory_sync_sources ON DELETE CASCADE,
  user_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  baseline int NOT NULL CHECK (baseline >= 0)
);
CREATE INDEX directory_sync_deactivation_window ON directory_sync_deactivation_events (source_id,occurred_at);
INSERT INTO directory_sync_deactivation_events(source_id,user_id,occurred_at,baseline)
SELECT d.source_id,d.user_id,b.reset_at-interval '24 hours',b.baseline
FROM directory_sync_scim_deactivations d JOIN directory_sync_scim_deactivation_budget b USING(source_id)
WHERE b.reset_at>statement_timestamp();
DROP TABLE directory_sync_scim_deactivations;
DROP TABLE directory_sync_scim_deactivation_budget;

CREATE INDEX directory_sync_windows_username ON directory_sync_users(source_id,lower(profile->>'username'))
  WHERE removed_at IS NULL;
CREATE INDEX directory_sync_windows_upn ON directory_sync_users(source_id,lower(profile->>'upn'))
  WHERE removed_at IS NULL;
