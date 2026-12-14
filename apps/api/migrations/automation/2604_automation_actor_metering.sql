ALTER TABLE automation_limits ADD COLUMN allow_overage boolean NOT NULL DEFAULT false;
ALTER TABLE automation_rules ADD COLUMN actor_mode text NOT NULL DEFAULT 'user' CHECK(actor_mode IN ('user','automation'));
CREATE TABLE automation_account (
  singleton boolean PRIMARY KEY CHECK(singleton),
  user_id uuid NOT NULL REFERENCES users(id)
);
CREATE TABLE automation_account_projects (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
);
