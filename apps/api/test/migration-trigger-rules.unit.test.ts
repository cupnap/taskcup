import assert from 'node:assert/strict';
import {join} from 'node:path';
import test from 'node:test';
import {accessReaders, migrationFiles, type MigrationFile} from './migration-trigger-rules';

const migrations = migrationFiles(join(__dirname, '..', 'migrations'));
// The exceptions enforce access at once, maintain the ACL itself, or record a one-time onboarding decision.
const exceptions = new Map([
  ['admin_site_on_first_login', 'the onboarding campaign is chosen once, at the first sign-in, for the audience at that moment'],
  ['sso_route_changed', 'moving a domain to another identity provider revokes the old sessions and synced group memberships at once'],
  ['policy_group_sessions', 'a group membership change applies the session limit of the policy in force to its members at once'],
  ['policy_domain_sessions', 'unverifying a domain applies the session limit of the policy in force to its accounts at once'],
  ['directory_sync_refresh_new_edges', 'new group edges update the canonical membership closure as part of the same access change'],
  ['directory_sync_refresh_old_edges', 'removing group edges updates the canonical membership closure as part of the same access change'],
  ['directory_sync_refresh_updated_edges', 'replacing group edges updates the canonical membership closure as part of the same access change'],
]);

// Pin reviewed definitions to their migration so a replacement is checked again.
const reviewed = new Map([
  ['peer_project_update_manager_levels (4429_peer_sync_project_audiences.sql)', 'mirrors the project management grant into a managed ACL in the same transaction'],
  ['peer_project_guard_held_level (4436_peer_sync_held_level_guard.sql)', 'enforces the managed ACL until a verified release; it does not select events or history'],

  ['devops_refresh_link_evidence (3261_devops_issue_evidence.sql)', 'counts links by delivery metric for every projected record'],
  ['devops_refresh_record_evidence (3261_devops_issue_evidence.sql)', 'reprojects delivery metrics on status, environment or item changes'],
  ['sync_mail_delivery_heads (3481_mail_track_queue_heads.sql)', 'marks pending delivery owners from the queue transition rows'],
  ['refresh_issue_form_counts (3901_forms_issue_search.sql)', 'counts forms by issue and lifecycle status from the form rows'],
  ['track_permission_scope_statement (3997_core_scoped_permission_changes.sql)', 'versions authorization inputs changed by a statement'],
  ['track_permission_scope_row (3997_core_scoped_permission_changes.sql)', 'versions the changed authorization row by its primary key'],
  ['directory_sync_refresh_groups (3997_core_scoped_permission_changes.sql)', 'maintains the canonical transitive closure of nested groups'],
  ['track_issue_security_scope (3998_core_bound_issue_permission_scope.sql)', 'invalidates security snapshots once per writing transaction'],
  ['register_issue_transfer_owner (3999_core_issue_transfer_owners.sql)', 'registers the job owner in a trigger-selected scheduling table'],
  ['seed_permission_extension_rules (4059_incidents_ecosystem_permission_rules.sql)', 'copies default extension grants into the newly created ACL'],
  ['remove_permission_extension_principal (4059_incidents_ecosystem_permission_rules.sql)', 'removes deleted principals from the ACL itself'],
]);

const accessTriggerDefinitions = (files: readonly MigrationFile[]) => {
  const {readers,triggers} = accessReaders(files);
  return triggers.filter(([name]) => readers.has(name) && !exceptions.has(name)).map(([name,{file}]) => name + ' (' + file + ')');
};

const offenders = (files: readonly MigrationFile[]) => {
  return accessTriggerDefinitions(files).filter(definition => !reviewed.has(definition));
};

test('trigger functions never decide what to record from permission rules in force at write time', () => {
  const {readers, triggers} = accessReaders(migrations);
  assert.ok(triggers.length > 20, 'trigger functions were not found in the migrations');
  assert.ok(readers.has('permission_subjects'), 'permission helpers were not recognized');
  // A rule can change and change back after the write; the reader must evaluate it instead.
  for (const name of exceptions.keys()) assert.ok(readers.has(name), name + ' no longer needs an exception');
  const definitions = new Set(accessTriggerDefinitions(migrations));
  for (const definition of reviewed.keys()) assert.ok(definitions.has(definition), definition + ' no longer needs an exception');
  assert.deepEqual(offenders(migrations), []);
});

const trigger = (name: string, condition: string) => `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ${condition} THEN
    INSERT INTO ai_insight_visibility_changes(project_id,kind,revision) VALUES (NEW.project_id,'participants',pg_current_xact_id());
  END IF;
  RETURN NULL;
END
$$;`;
const mutants: Record<string, string> = {
  zz_project_member: trigger('zz_project_member', 'EXISTS (SELECT FROM project_members m WHERE m.project_id=NEW.project_id AND m.user_id=NEW.assignee_id)'),
  zz_group_member: trigger('zz_group_member', 'EXISTS (SELECT FROM permission_group_members g WHERE g.user_id=NEW.assignee_id)'),
  zz_role_assignment: trigger('zz_role_assignment', 'EXISTS (SELECT FROM permission_assignments a WHERE a.project_id=NEW.project_id)'),
  zz_project_role: trigger('zz_project_role', "EXISTS (SELECT FROM permission_roles r WHERE r.name='admin')"),
  zz_team_member: trigger('zz_team_member', 'EXISTS (SELECT FROM team_members t WHERE t.user_id=NEW.assignee_id)'),
  zz_security_scheme: trigger('zz_security_scheme', 'EXISTS (SELECT FROM issue_security_scheme_levels l WHERE l.id=NEW.security_level_id)'),
  zz_subject_helper: trigger('zz_subject_helper', "'group:x' = ANY(account_permission_subjects(NEW.assignee_id))"),
  zz_level_helper: trigger('zz_level_helper', 'effective_issue_security_level(NEW.id) IS NULL'),
  zz_dynamic_table: trigger('zz_dynamic_table', "(SELECT count(*) FROM pg_class) > 0; EXECUTE format('SELECT FROM %I', 'project_' || 'members')"),
  zz_quoted_body: `CREATE FUNCTION zz_quoted_body() RETURNS trigger LANGUAGE plpgsql AS '
BEGIN
  IF EXISTS (SELECT FROM project_members m WHERE m.role=''admin'') THEN RETURN NEW; END IF;
  RETURN NULL;
END';`,
};

const body = (cond: string) => `BEGIN
  IF ${cond} THEN
    INSERT INTO ai_insight_visibility_changes(project_id,kind,revision) VALUES (NEW.project_id,'participants',pg_current_xact_id());
  END IF;
  RETURN NULL;
END`;
const plain = (name: string, cond: string) => `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$\n${body(cond)}\n$$;`;
test('a later replacement for a reviewed trigger is still checked for access-dependent writes', () => {
  const name = 'refresh_issue_form_counts';
  const sql = plain(name, 'EXISTS (SELECT FROM project_members WHERE user_id=NEW.owner_id)').replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
  assert.deepEqual(offenders([...migrations,{name:'9999_changed.sql',sql}]), [name + ' (9999_changed.sql)']);
});
const reviewMutants: Record<string, string> = {
  m01_schema_qualified_name: `CREATE FUNCTION public.m01_schema_qualified_name() RETURNS trigger LANGUAGE plpgsql AS $$\n${body('EXISTS (SELECT FROM project_members m WHERE m.user_id=NEW.assignee_id)')}\n$$;`,
  m02_dollar_tag_with_digit: `CREATE FUNCTION m02_dollar_tag_with_digit() RETURNS trigger LANGUAGE plpgsql AS $body1$\n${body('EXISTS (SELECT FROM project_members m WHERE m.user_id=NEW.assignee_id)')}\n$body1$;`,
  m03_format_percent_s: plain('m03_format_percent_s', "(SELECT true); EXECUTE format('SELECT FROM %s WHERE user_id=$1', 'project_' || 'members') USING NEW.assignee_id"),
  m04_execute_prebuilt_variable: `CREATE FUNCTION m04_execute_prebuilt_variable() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE q text; t text := 'project_' || 'members'; found boolean;
BEGIN
  q := 'SELECT EXISTS (SELECT FROM ' || t || ' WHERE user_id=$1)';
  EXECUTE q INTO found USING NEW.assignee_id;
  IF found THEN INSERT INTO ai_insight_visibility_changes(project_id,kind,revision) VALUES (NEW.project_id,'participants',pg_current_xact_id()); END IF;
  RETURN NULL;
END
$$;`,
  m05_view_over_membership: `CREATE VIEW m05_staff AS SELECT user_id FROM project_members;\n` + plain('m05_view_over_membership', 'EXISTS (SELECT FROM m05_staff s WHERE s.user_id=NEW.assignee_id)'),
  m06_set_search_path_quoted: `CREATE FUNCTION m06_set_search_path_quoted() RETURNS trigger LANGUAGE plpgsql SET search_path='public' AS $$\n${body('EXISTS (SELECT FROM project_members m WHERE m.user_id=NEW.assignee_id)')}\n$$;`,
  m07_sysadmin_flag: plain('m07_sysadmin_flag', 'EXISTS (SELECT FROM users u WHERE u.id=NEW.assignee_id AND u.sysadmin)'),
  m08_project_security_scheme: plain('m08_project_security_scheme', 'EXISTS (SELECT FROM project_issue_security_schemes s WHERE s.project_id=NEW.project_id)'),
  m09_nested_group_closure: plain('m09_nested_group_closure', 'EXISTS (SELECT FROM directory_sync_group_closure c WHERE c.descendant_id IS NOT NULL)'),
  m10_guest_policy: plain('m10_guest_policy', 'EXISTS (SELECT FROM policy_guests g WHERE g.user_id=NEW.assignee_id)'),
  m11_global_grants: plain('m11_global_grants', 'EXISTS (SELECT FROM directory_global_grants g)'),
  m12_scheme_of_project: plain('m12_scheme_of_project', "(SELECT permission_scheme_id FROM projects WHERE id=NEW.project_id) IS NOT NULL"),
  m13_uppercase_table: plain('m13_uppercase_table', 'EXISTS (SELECT FROM PROJECT_MEMBERS m WHERE m.user_id=NEW.assignee_id)'),
  m14_sql_language_trigger_helper: `CREATE FUNCTION m14_helper(uuid) RETURNS boolean LANGUAGE sql STABLE BEGIN ATOMIC SELECT EXISTS (SELECT FROM project_members WHERE user_id=$1); END;\n` +
    plain('m14_sql_language_trigger_helper', 'm14_helper(NEW.assignee_id)'),
  m15_procedure_call: `CREATE PROCEDURE m15_record(uuid) LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT FROM project_members WHERE user_id=$1) THEN NULL; END IF; END $$;\n` +
    plain('m15_procedure_call', "true; CALL m15_record(NEW.assignee_id)"),
  m16_dynamic_user_column: `CREATE FUNCTION m16_dynamic_user_column() RETURNS pg_catalog.trigger LANGUAGE plpgsql AS $$
    DECLARE field text := TG_ARGV[0]; enabled boolean;
    BEGIN
      EXECUTE format('SELECT %I FROM users WHERE id=$1', field) INTO enabled USING NEW.assignee_id;
      IF enabled THEN PERFORM pg_notify('issue_qualifies',NEW.id::text); END IF;
      RETURN NEW;
    END $$;`,
};
test('the rule recognizes triggers that read membership, roles or security levels directly, through helpers or dynamic SQL', () => {
  const inputs = {...mutants, ...reviewMutants};
  const found = offenders([...migrations, ...Object.entries(inputs).map(([name, sql]) => ({name: '9999_' + name + '.sql', sql}))]);
  const missed = Object.keys(inputs).filter(name => !found.some(offender => offender.startsWith(name + ' ')));
  assert.deepEqual(missed, []);
});

test('comments, literal labels and a fixed UPDATE with a dynamic issue column are not permission reads', () => {
  const sql = `CREATE FUNCTION example_safe_trigger() RETURNS trigger LANGUAGE plpgsql AS $fn1$
    BEGIN
      -- SELECT sysadmin FROM users
      PERFORM 'project_members';
      EXECUTE format('UPDATE issues SET %1$I=%1$I+$1 WHERE id=$2', TG_ARGV[0]) USING 1, NEW.id;
      RETURN NEW;
    END
    $fn1$;`;
  assert.deepEqual(offenders([{name: '9999_safe.sql', sql}]), []);
});
