ALTER TABLE plugin_installations
  ADD COLUMN project_ids uuid[] CHECK (cardinality(project_ids)>0),
  ADD COLUMN previous_token_id uuid REFERENCES api_tokens ON DELETE SET NULL,
  ADD COLUMN previous_token_until timestamptz,
  ADD COLUMN error_code text;
ALTER TABLE plugin_operations
  ADD COLUMN project_ids uuid[] CHECK (cardinality(project_ids)>0),
  ADD COLUMN phase text NOT NULL DEFAULT 'notify' CHECK (phase IN ('notify','activate','compensate')),
  ADD COLUMN failures int NOT NULL DEFAULT 0,
  ADD COLUMN rotation boolean NOT NULL DEFAULT false,
  ADD COLUMN staged_token_id uuid REFERENCES api_tokens ON DELETE SET NULL,
  ADD COLUMN compensation_id uuid;

UPDATE plugin_installations SET project_ids=ARRAY[project_id] WHERE project_id IS NOT NULL;
UPDATE plugin_operations SET project_ids=ARRAY[project_id] WHERE project_id IS NOT NULL;

ALTER TABLE webhook_subscriptions ADD COLUMN plugin_installation_id uuid REFERENCES plugin_installations;
UPDATE webhook_subscriptions h SET plugin_installation_id=p.id FROM plugin_installations p WHERE p.hook_id=h.id;
CREATE INDEX webhook_plugin_installation ON webhook_subscriptions(plugin_installation_id) WHERE plugin_installation_id IS NOT NULL;

-- A lifecycle pause used to switch off the account without revoking its token.
-- Manual deactivation already revokes every credential and must stay in effect.
UPDATE users u SET active=true FROM plugin_installations p JOIN api_tokens t ON t.id=p.token_id
  WHERE u.id=p.account_id AND NOT p.enabled AND NOT u.active AND t.revoked_at IS NULL;

ALTER TABLE plugin_installations DROP COLUMN project_id, DROP COLUMN hook_id;
ALTER TABLE plugin_operations DROP COLUMN project_id;
CREATE INDEX plugin_operation_credential ON plugin_operations(installation_id,staged_token_id)
  WHERE status='pending' AND staged_token_id IS NOT NULL;
CREATE INDEX plugin_completed_configuration ON plugin_operations(installation_id,sequence DESC)
  WHERE status='done' AND event IN ('installed','updated') AND NOT rotation;

CREATE FUNCTION plugin_credential_matches(installation plugin_installations, credential uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT installation.token_id=credential
    OR (installation.previous_token_id=credential AND installation.previous_token_until>statement_timestamp())
    OR EXISTS (SELECT 1 FROM plugin_operations o WHERE o.installation_id=installation.id
      AND o.staged_token_id=credential AND o.status='pending' AND o.phase<>'compensate')
$$;

-- Site installations inherit the role granted at consent for current and future
-- projects. A project installation's explicit cap takes precedence over any
-- memberships or permission scheme grants added later.
ALTER FUNCTION service_account_in_project(uuid,uuid) RENAME TO assigned_service_account_in_project;
CREATE FUNCTION service_account_in_project(person uuid, project uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    (SELECT p.enabled AND CASE WHEN p.project_ids IS NULL THEN true
      ELSE project=ANY(p.project_ids) AND assigned_service_account_in_project(person,project) END
      FROM plugin_installations p WHERE p.account_id=person),
    assigned_service_account_in_project(person,project)
  )
$$;

CREATE OR REPLACE FUNCTION permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN u.active AND (NOT u.service_account OR service_account_in_project(person,project))
    THEN ARRAY['authenticated','user:' || u.id] ||
    (CASE WHEN system_admin AND u.sysadmin THEN ARRAY['sysadmin'] ELSE '{}'::text[] END) ||
    ARRAY(SELECT 'group:' || group_id FROM permission_group_members WHERE user_id=person) ||
    ARRAY(SELECT 'role:' || role FROM project_members WHERE project_id=project AND user_id=person
      UNION SELECT 'role:' || a.role_id FROM permission_assignments a WHERE a.project_id=project
        AND (a.user_id=person OR a.group_id IN (SELECT group_id FROM permission_group_members WHERE user_id=person))
      UNION SELECT CASE WHEN p.manifest->'scopes' ? 'project:admin' THEN 'role:admin'
        WHEN p.manifest->'scopes' ? 'write' THEN 'role:member' ELSE 'role:viewer' END
        FROM plugin_installations p WHERE u.service_account AND p.account_id=person AND p.project_ids IS NULL)
    ELSE '{}'::text[] END FROM users u WHERE u.id=person
$$;

DELETE FROM permission_rules WHERE action='plugins.project.storage.write';
