-- Keep one version per permission input. The existing epoch orders commits
-- for both API writers and direct SQL, and still serves unscoped readers.
CREATE TYPE permission_change_scope AS (kind text, subject uuid, target uuid);

CREATE TABLE permission_scope_changes (
  kind text NOT NULL,
  subject uuid NOT NULL,
  target uuid NOT NULL,
  epoch bigint NOT NULL,
  PRIMARY KEY (kind,subject,target)
);
CREATE INDEX permission_scope_changes_epoch ON permission_scope_changes(epoch);

CREATE FUNCTION mark_permission_scopes(scopes permission_change_scope[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF cardinality(scopes) IS NULL OR cardinality(scopes)=0 THEN RETURN; END IF;
  PERFORM mark_permission_change();
  INSERT INTO permission_scope_changes AS recorded(kind,subject,target,epoch)
  SELECT DISTINCT kind,coalesce(subject,'00000000-0000-0000-0000-000000000000'),
    coalesce(target,'00000000-0000-0000-0000-000000000000'),epoch
  FROM unnest(scopes) CROSS JOIN permission_change_epoch
  ON CONFLICT (kind,subject,target) DO UPDATE SET epoch=excluded.epoch
  WHERE recorded.epoch<excluded.epoch;
END $$;

CREATE FUNCTION track_permission_scope_statement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  input text := TG_ARGV[0];
  scopes permission_change_scope[];
  changes text;
BEGIN
  IF TG_OP='TRUNCATE' THEN
    PERFORM mark_permission_scopes(ARRAY[ROW('global',NULL,NULL)::permission_change_scope]);
    RETURN NULL;
  END IF;
  -- Symmetric difference of the authorization columns. Empty writes and
  -- equivalent sets of grants leave both the scopes and the epoch untouched.
  changes := CASE TG_OP
    WHEN 'INSERT' THEN 'SELECT '||input||' FROM new_permissions'
    WHEN 'DELETE' THEN 'SELECT '||input||' FROM old_permissions'
    ELSE format('(SELECT %1$s FROM new_permissions EXCEPT SELECT %1$s FROM old_permissions)
      UNION ALL (SELECT %1$s FROM old_permissions EXCEPT SELECT %1$s FROM new_permissions)',input)
  END;
  EXECUTE format('SELECT array_agg(DISTINCT (%s)::permission_change_scope) FROM (%s) changed',TG_ARGV[1],changes)
    INTO scopes;
  PERFORM mark_permission_scopes(scopes);
  RETURN NULL;
END $$;

DROP TRIGGER permission_epoch_account_update ON users;
DROP TRIGGER permission_epoch_account_removal ON users;
DROP TRIGGER permission_epoch_group_members ON permission_group_members;
DROP TRIGGER permission_epoch_group_edges ON directory_sync_group_edges;
DROP TRIGGER permission_epoch_group_closure ON directory_sync_group_closure;
DROP TRIGGER permission_epoch_project_members ON project_members;
DROP TRIGGER permission_epoch_project_assignments ON permission_assignments;
DROP FUNCTION track_permission_change();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON permission_group_members
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'user_id,group_id','ROW(''membership'',user_id,group_id)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON permission_group_members
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'user_id,group_id','ROW(''membership'',user_id,group_id)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON permission_group_members
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'user_id,group_id','ROW(''membership'',user_id,group_id)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON permission_group_members
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON directory_sync_group_closure
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'child_id,parent_id','ROW(''inheritance'',child_id,parent_id)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON directory_sync_group_closure
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'child_id,parent_id','ROW(''inheritance'',child_id,parent_id)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON directory_sync_group_closure
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'child_id,parent_id','ROW(''inheritance'',child_id,parent_id)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON directory_sync_group_closure
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON project_members
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'project_id,user_id,role','ROW(''project-person'',project_id,user_id)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON project_members
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'project_id,user_id,role','ROW(''project-person'',project_id,user_id)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON project_members
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'project_id,user_id,role','ROW(''project-person'',project_id,user_id)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON project_members
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON permission_assignments
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'project_id,user_id,group_id,role_id','ROW(CASE WHEN user_id IS NULL THEN ''project-group'' ELSE ''project-person'' END,project_id,coalesce(user_id,group_id))');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON permission_assignments
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'project_id,user_id,group_id,role_id','ROW(CASE WHEN user_id IS NULL THEN ''project-group'' ELSE ''project-person'' END,project_id,coalesce(user_id,group_id))');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON permission_assignments
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'project_id,user_id,group_id,role_id','ROW(CASE WHEN user_id IS NULL THEN ''project-group'' ELSE ''project-person'' END,project_id,coalesce(user_id,group_id))');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON permission_assignments
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON permission_rules
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'scheme_id,action,principals','ROW(''scheme'',scheme_id,NULL)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON permission_rules
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'scheme_id,action,principals','ROW(''scheme'',scheme_id,NULL)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON permission_rules
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'scheme_id,action,principals','ROW(''scheme'',scheme_id,NULL)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON permission_rules
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON permission_extension_rules
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'scheme_id,action,principals','ROW(''scheme'',scheme_id,NULL)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON permission_extension_rules
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'scheme_id,action,principals','ROW(''scheme'',scheme_id,NULL)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON permission_extension_rules
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'scheme_id,action,principals','ROW(''scheme'',scheme_id,NULL)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON permission_extension_rules
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON permission_levels
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'id,principals','ROW(''level'',id,NULL)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON permission_levels
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'id,principals','ROW(''level'',id,NULL)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON permission_levels
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'id,principals','ROW(''level'',id,NULL)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON permission_levels
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON policy_guests
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'user_id,project_id','ROW(''person'',user_id,NULL)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON policy_guests
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'user_id,project_id','ROW(''person'',user_id,NULL)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON policy_guests
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'user_id,project_id','ROW(''person'',user_id,NULL)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON policy_guests
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON directory_policy
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'product_access_required','ROW(''global'',NULL,NULL)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON directory_policy
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'product_access_required','ROW(''global'',NULL,NULL)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON directory_policy
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'product_access_required','ROW(''global'',NULL,NULL)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON directory_policy
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON directory_global_grant_groups
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'group_id,action','ROW(''group'',group_id,NULL)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON directory_global_grant_groups
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'group_id,action','ROW(''group'',group_id,NULL)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON directory_global_grant_groups
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'group_id,action','ROW(''group'',group_id,NULL)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON directory_global_grant_groups
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON sso_signup_pending
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'user_id','ROW(''person'',user_id,NULL)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON sso_signup_pending
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'user_id','ROW(''person'',user_id,NULL)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON sso_signup_pending
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'user_id','ROW(''person'',user_id,NULL)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON sso_signup_pending
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_insert AFTER INSERT ON plugin_installations
REFERENCING NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'account_id,enabled,project_ids,manifest->''scopes'' AS scopes','ROW(''person'',account_id,NULL)');
CREATE TRIGGER permission_scope_update AFTER UPDATE ON plugin_installations
REFERENCING OLD TABLE AS old_permissions NEW TABLE AS new_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'account_id,enabled,project_ids,manifest->''scopes'' AS scopes','ROW(''person'',account_id,NULL)');
CREATE TRIGGER permission_scope_delete AFTER DELETE ON plugin_installations
REFERENCING OLD TABLE AS old_permissions
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement(
  'account_id,enabled,project_ids,manifest->''scopes'' AS scopes','ROW(''person'',account_id,NULL)');
CREATE TRIGGER permission_scope_truncate AFTER TRUNCATE ON plugin_installations
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE FUNCTION track_permission_scope_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM mark_permission_scopes(ARRAY[
    ROW(TG_ARGV[0],CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END,NULL)::permission_change_scope
  ]);
  RETURN NULL;
END $$;

CREATE TRIGGER permission_scope_user
AFTER UPDATE OF active,sysadmin,service_account,deletion_at,deleted_at,anonymous_author ON users
FOR EACH ROW WHEN ((OLD.active,OLD.sysadmin,OLD.service_account,OLD.deletion_at,OLD.deleted_at,OLD.anonymous_author)
  IS DISTINCT FROM (NEW.active,NEW.sysadmin,NEW.service_account,NEW.deletion_at,NEW.deleted_at,NEW.anonymous_author))
EXECUTE FUNCTION track_permission_scope_row('person');

CREATE TRIGGER permission_scope_user_delete AFTER DELETE ON users
REFERENCING OLD TABLE AS old_permissions FOR EACH STATEMENT
EXECUTE FUNCTION track_permission_scope_statement('id','ROW(''person'',id,NULL)');

CREATE TRIGGER permission_scope_user_truncate AFTER TRUNCATE ON users
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_scope_statement();

CREATE TRIGGER permission_scope_product_group
AFTER UPDATE OF directory_product_access ON permission_groups
FOR EACH ROW WHEN (OLD.directory_product_access IS DISTINCT FROM NEW.directory_product_access)
EXECUTE FUNCTION track_permission_scope_row('group');

CREATE TRIGGER permission_scope_project
AFTER UPDATE OF permission_scheme_id,archived ON projects
FOR EACH ROW WHEN ((OLD.permission_scheme_id,OLD.archived) IS DISTINCT FROM (NEW.permission_scheme_id,NEW.archived))
EXECUTE FUNCTION track_permission_scope_row('project');

CREATE TRIGGER permission_scope_issue_security
AFTER UPDATE OF security_level_id ON issues
FOR EACH ROW WHEN (OLD.security_level_id IS DISTINCT FROM NEW.security_level_id)
EXECUTE FUNCTION track_permission_scope_row('issue');

-- Record changed effective edges only. Rebuilding the entire closure would
-- make an edit in one directory branch appear to touch every other branch.
CREATE OR REPLACE FUNCTION directory_sync_refresh_groups() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  LOCK TABLE directory_sync_group_closure IN SHARE ROW EXCLUSIVE MODE;
  WITH RECURSIVE wanted(child_id,parent_id) AS (
    SELECT child_id,parent_id FROM directory_sync_group_edges
    UNION
    SELECT a.child_id,e.parent_id FROM wanted a JOIN directory_sync_group_edges e ON e.child_id=a.parent_id
  ), removed AS (
    DELETE FROM directory_sync_group_closure old
    WHERE NOT EXISTS (SELECT FROM wanted WHERE (child_id,parent_id)=(old.child_id,old.parent_id))
  )
  INSERT INTO directory_sync_group_closure(child_id,parent_id)
  SELECT child_id,parent_id FROM wanted w
  WHERE NOT EXISTS (SELECT FROM directory_sync_group_closure existing
    WHERE (existing.child_id,existing.parent_id)=(w.child_id,w.parent_id))
  ON CONFLICT DO NOTHING;
  IF EXISTS(SELECT FROM directory_sync_group_closure WHERE child_id=parent_id) THEN
    RAISE EXCEPTION 'Group nesting forms a cycle' USING ERRCODE='23514', CONSTRAINT='directory_sync_group_cycle';
  END IF;
  RETURN NULL;
END $$;
