import type {Actor, QueryFilterPermission, QueryFilterShare} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, projectRoleHoldersSql} from '../../core';
import {guestDirectoryFilter} from '../../core/guest-access';
import {selectablePerson} from '../../core/selectable-people';
import type {IssueConnection} from '../issues';

const forbidden = (message: string) => new ApiError(403, 'FORBIDDEN', message);
const notFound = (entity: string) => new ApiError(404, 'NOT_FOUND', entity + ' not found');

// Site-level links span all projects. Project links follow only their own coverage.
const publicSharing = (project: string) => `(SELECT anonymous FROM policy_settings) AND CASE
    WHEN ${project} IS NOT NULL THEN ${project} NOT IN (SELECT policy_blocked_projects('publicLinks'))
    ELSE NOT EXISTS (SELECT FROM policy_blocked_projects('publicLinks')) AND NOT EXISTS (
      SELECT FROM policy_settings, jsonb_array_elements(data_rules) rule WHERE rule->'blocks' ? 'publicLinks'
        AND rule->'projectIds'='[]' AND rule->'classifications'='[]' AND rule->'exceptProjectIds'='[]')
    END`;

export function sharingProject(share: QueryFilterShare) {
  return share.kind === 'project' || share.kind === 'public' ? share.id ?? null : null;
}

export function readableSharing(access: AccessService, actor: Actor, alias: string, projectOnly = false) {
  const allowed = access.accessibleProjects(actor);
  const values: unknown[] = [...allowed.values, actor.id];
  const user = '$' + values.length;
  const owner = `${!actor.anonymous} AND ${alias}.owner_id=${user}`;
  const projects = `SELECT id FROM (${allowed.sql}) allowed`;
  const groups = `SELECT gm.group_id FROM permission_effective_group_members gm WHERE gm.user_id=${user}`;
  // Scoped clients may read project-bound metadata only within that project's coverage.
  const scope = projectOnly ? `${alias}.project_id IN (${projects}) AND ` : '';
  return {
    user, values, projects, groups, owner, scope,
    predicate: `${scope}((${alias}.share_kind='public' AND ${publicSharing(alias + '.project_id')}
      AND (${alias}.project_id IS NULL OR ${alias}.project_id IN (${projects}))) OR
      (${!actor.anonymous} AND (${alias}.owner_id=${user} OR (${!actor.guest} AND ${alias}.share_kind='all')
      OR (${alias}.share_kind='project' AND ${alias}.project_id IN (${projects}))
      OR (${!actor.guest} AND ${alias}.group_id IN (${groups})))))`,
    share: `jsonb_strip_nulls(jsonb_build_object('kind',${alias}.share_kind,'id',coalesce(${alias}.project_id,${alias}.group_id)))`,
  };
}

export function readableFilterSharing(access: AccessService, actor: Actor, alias: string, projectOnly = false) {
  const legacy = readableSharing(access, actor, alias);
  const {user, projects, groups, owner} = legacy;
  const matches = `(
    (acl.kind='public' AND ${publicSharing('NULL::uuid')}) OR
    (${!actor.anonymous} AND (
      (${!actor.guest} AND (acl.kind='all' OR (acl.kind='group' AND acl.group_id IN (${groups}))))
      OR (acl.kind='user' AND acl.user_id=${user})
      OR (acl.kind IN ('project','role') AND acl.project_id IN (${projects}) AND
        (acl.kind='project' OR ${user} IN (${projectRoleHoldersSql('acl.project_id', 'acl.role_id')})))
    )))`;
  const grants = `SELECT FROM query_filter_grants acl WHERE acl.filter_id=${alias}.id AND ${matches}`;
  const edit = `(${owner} OR EXISTS (${grants} AND acl.can_edit))`;
  const permissions = `(SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'kind',acl.kind,'id',coalesce(acl.user_id,acl.group_id,CASE WHEN acl.kind='project' THEN acl.project_id END),
    'projectId',CASE WHEN acl.kind='role' THEN acl.project_id END,'roleId',acl.role_id,
    'access',CASE WHEN acl.can_edit THEN 'edit' ELSE 'view' END
    )) ORDER BY acl.kind,acl.user_id,acl.group_id,acl.project_id,acl.role_id),'[]')
    FROM query_filter_grants acl WHERE acl.filter_id=${alias}.id)`;
  const scope = projectOnly ? `${alias}.project_id IN (${projects}) AND ` : '';
  return {...legacy, scope, predicate: `${scope}(${legacy.predicate} OR EXISTS (${grants}))`, edit, permissions};
}

async function requireProject(access: AccessService, actor: Actor, projectId: string, conn: IssueConnection) {
  const allowed = access.accessibleProjects(actor);
  const {rowCount} = await conn.query(
    `SELECT p.id FROM projects p JOIN (${allowed.sql}) allowed ON allowed.id=p.id
     WHERE p.id=$${allowed.values.length + 1} FOR KEY SHARE OF p`, [...allowed.values, projectId],
  );
  if (!rowCount) throw notFound('Project');
}

export async function requireShare(access: AccessService, actor: Actor, share: QueryFilterShare, conn: IssueConnection, settingShare = true) {
  if (settingShare && share.kind !== 'private' && !await access.can(actor, 'permission-directory.shared.create', undefined, conn, 'write'))
    throw forbidden('The global permission to share filters and dashboards is required');
  const project = sharingProject(share);
  if (project) await requireProject(access, actor, project, conn);
  if (share.kind === 'group') {
    const {rowCount} = await conn.query(
      `SELECT g.id FROM permission_groups g JOIN permission_effective_group_members m ON m.group_id=g.id
       WHERE g.id=$1 AND m.user_id=$2 FOR KEY SHARE OF g,m`, [share.id, actor.id],
    );
    if (!rowCount) throw notFound('Group');
  }
  if (share.kind === 'public' && !(await conn.query(
    'SELECT FROM policy_settings WHERE ' + publicSharing('$1::uuid') + ' FOR SHARE', [project],
  )).rowCount) throw forbidden('Public sharing is restricted');
}

export const visibleFilterPerson = (actor: string) =>
  `${selectablePerson('u')} AND directory_product_allowed(u) AND ${guestDirectoryFilter(actor, 'u.id')}`;

export async function requireFilterPerson(access: AccessService, actor: Actor, id: string, client: PoolClient, administrating = false) {
  const browse = administrating || actor.id === id || await access.can(actor, 'permission-directory.people.browse', {}, client, 'read');
  const {rowCount} = await client.query(
    `SELECT FROM users u WHERE u.id=$1 AND $3 AND ${visibleFilterPerson('$2')} FOR KEY SHARE OF u`,
    [id, actor.id, browse],
  );
  if (!rowCount) throw notFound('Active account');
}

export async function replaceFilterPermissions(
  access: AccessService, actor: Actor, filterId: string, permissions: readonly QueryFilterPermission[], client: PoolClient,
) {
  for (const grant of permissions) {
    if (grant.kind === 'user' || grant.kind === 'role') {
      await requireShare(access, actor, grant.kind === 'role' ? {kind: 'project', id: grant.projectId} : {kind: 'all'}, client);
      if (grant.kind === 'user') await requireFilterPerson(access, actor, grant.id, client);
      else if (!(await client.query('SELECT FROM permission_roles WHERE id=$1 FOR KEY SHARE', [grant.roleId])).rowCount)
        throw notFound('Project role');
    } else await requireShare(access, actor, grant, client);
  }
  await client.query('DELETE FROM query_filter_grants WHERE filter_id=$1', [filterId]);
  if (!permissions.length) return;
  const rows = permissions.map(grant => ({
    kind: grant.kind, can_edit: grant.access === 'edit',
    user_id: grant.kind === 'user' ? grant.id : null,
    group_id: grant.kind === 'group' ? grant.id : null,
    project_id: grant.kind === 'role' ? grant.projectId : grant.kind === 'project' ? grant.id : null,
    role_id: grant.kind === 'role' ? grant.roleId : null,
  }));
  await client.query(`INSERT INTO query_filter_grants(filter_id,kind,user_id,group_id,project_id,role_id,can_edit)
    SELECT $1,kind,user_id,group_id,project_id,role_id,can_edit FROM jsonb_to_recordset($2::jsonb)
      AS g(kind text,user_id uuid,group_id uuid,project_id uuid,role_id text,can_edit boolean)`, [filterId, JSON.stringify(rows)]);
}
