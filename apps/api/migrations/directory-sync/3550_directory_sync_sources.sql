CREATE TABLE directory_sync_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  provider text NOT NULL CHECK (provider IN ('scim','ldap','google','crowd')),
  config jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  service_account_id uuid UNIQUE REFERENCES users ON DELETE RESTRICT,
  interval_minutes integer NOT NULL DEFAULT 60 CHECK (interval_minutes BETWEEN 5 AND 1440),
  max_deactivation_percent int NOT NULL DEFAULT 20 CHECK (max_deactivation_percent BETWEEN 0 AND 100),
  revision integer NOT NULL DEFAULT 1,
  next_sync_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((provider = 'scim') = (service_account_id IS NOT NULL))
);

CREATE TABLE directory_sync_users (
  source_id uuid NOT NULL REFERENCES directory_sync_sources ON DELETE RESTRICT,
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  external_id text,
  profile jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  removed_at timestamptz,
  UNIQUE (source_id,external_id)
);
CREATE INDEX directory_sync_users_page ON directory_sync_users(source_id,user_id) WHERE removed_at IS NULL;

CREATE TABLE directory_sync_groups (
  source_id uuid NOT NULL REFERENCES directory_sync_sources ON DELETE RESTRICT,
  group_id uuid PRIMARY KEY REFERENCES permission_groups ON DELETE CASCADE,
  external_id text,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (source_id,external_id)
);
CREATE INDEX directory_sync_groups_page ON directory_sync_groups(source_id,group_id);
