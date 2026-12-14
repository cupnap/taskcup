CREATE TABLE teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  membership text NOT NULL DEFAULT 'invite' CHECK (membership IN ('invite','open')),
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX teams_active_name ON teams(lower(name)) WHERE archived_at IS NULL;
CREATE INDEX teams_directory_name ON teams(name,id) WHERE archived_at IS NULL;
CREATE TABLE team_members (
  team_id uuid NOT NULL REFERENCES teams ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (team_id,user_id)
);
CREATE INDEX team_members_by_user ON team_members(user_id,team_id);

ALTER TABLE issues ADD COLUMN team_id uuid,
  ADD CONSTRAINT issues_team_id_fkey FOREIGN KEY (team_id) REFERENCES teams NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.issues.team_fk','issues','issues_team_id_fkey');
