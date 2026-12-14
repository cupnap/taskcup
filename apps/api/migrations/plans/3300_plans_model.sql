CREATE TABLE plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  access text NOT NULL DEFAULT 'private' CHECK (access IN ('private','authenticated')),
  sources jsonb NOT NULL,
  exclusions jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deleted_at timestamptz
);

CREATE INDEX plans_active_name ON plans(name,id) WHERE deleted_at IS NULL;
CREATE INDEX plans_owner_active_name ON plans(owner_id,name,id) WHERE deleted_at IS NULL;

CREATE TABLE plan_shares (
  plan_id uuid NOT NULL REFERENCES plans ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('user','group')),
  principal_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer','editor')),
  PRIMARY KEY (plan_id,kind,principal_id)
);

CREATE INDEX plan_shares_principal ON plan_shares(kind,principal_id,plan_id) INCLUDE (role);

CREATE TABLE plan_scenarios (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES plans ON DELETE CASCADE,
  name text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (plan_id,id)
);

CREATE UNIQUE INDEX plan_default_scenario ON plan_scenarios(plan_id) WHERE is_default;
CREATE UNIQUE INDEX plan_scenario_name ON plan_scenarios(plan_id,lower(name));

CREATE TABLE plan_drafts (
  scenario_id uuid NOT NULL REFERENCES plan_scenarios ON DELETE CASCADE,
  issue_id uuid NOT NULL,
  base jsonb NOT NULL,
  patch jsonb NOT NULL,
  PRIMARY KEY (scenario_id,issue_id)
);

CREATE TABLE plan_saved_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES plans ON DELETE CASCADE,
  name text NOT NULL,
  settings jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE UNIQUE INDEX plan_saved_view_name ON plan_saved_views(plan_id,lower(name));
