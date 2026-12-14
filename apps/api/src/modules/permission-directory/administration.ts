import {Inject, Injectable} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {
  directoryDelegationPatchSchema, directoryGlobalGrantActionSchema, directoryGlobalGrantPatchSchema, directoryGroupPatchSchema,
  directoryProductPolicySchema, idSchema, searchPageSchema,
  type Actor, type DirectoryEntry, type DirectoryGlobalGrant, type DirectoryGroup,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, type Transaction} from '../../core';
import {requireWritableDirectoryGroup} from '../../core/permission-principals';
import {byName, queryPage} from '../../core/pagination';
import {selectablePerson} from '../../core/selectable-people';
import {guestDirectoryFilter} from '../../core/guest-access';
import {requireLiveAccountActor} from '../users';

type Connection = Pick<PoolClient, 'query'>;
export const missing = (resource: string) => new ApiError(404, 'NOT_FOUND', resource + ' not found');
export const groupColumns = `g.id,g.name,g.directory_default_access AS "defaultAccess",g.directory_product_access AS "productAccess",
  (EXISTS(SELECT FROM directory_sync_groups synch WHERE synch.group_id=g.id)
    OR EXISTS(SELECT FROM sso_group_maps mapping WHERE mapping.group_id=g.id)) AS managed`;
const productAdminGrant = 'permission-directory.product.admin';
const userAdminGrant = 'permission-directory.users.admin';

async function groupRow(client: Connection, id: string) {
  const {rows: [group]} = await client.query<DirectoryGroup>(
    `SELECT ${groupColumns} FROM permission_groups g WHERE g.id=$1`, [id],
  );
  if (!group) throw missing('Group');
  return group;
}

async function currentProductPolicy(client: Connection) {
  const {rows: [policy]} = await client.query<{required: boolean}>(
    'SELECT product_access_required AS required FROM directory_policy',
  );
  return policy!;
}

export async function directoryProjects(client: Connection, kind: 'group' | 'role', id: string) {
  const targets = kind==='group'
    ? 'SELECT $1::uuid id UNION SELECT parent_id FROM directory_sync_group_closure WHERE child_id=$1'
    : 'SELECT $1::text id';
  const column = kind === 'group' ? 'group_id' : 'role_id';
  const {rows} = await client.query<{id: string}>(
    `WITH targets AS (${targets}), tokens AS (SELECT array_agg($2||':'||id) principals FROM targets)
     SELECT project_id AS id FROM permission_assignments WHERE ${column} IN (SELECT id FROM targets)
     UNION SELECT p.id FROM projects p JOIN project_permission_rules r ON r.scheme_id=p.permission_scheme_id
       CROSS JOIN tokens WHERE r.principals && tokens.principals
     UNION SELECT project_id FROM permission_levels l CROSS JOIN tokens WHERE l.principals && tokens.principals`, [id,kind],
  );
  return rows.map(({id: projectId}) => projectId);
}

export async function allDirectoryProjects(client: Connection) {
  return (await client.query<{id: string}>('SELECT id FROM projects')).rows.map(row => row.id);
}

export async function requireDirectoryGroup(access: AccessService, actor: Actor, id: string, client: Connection) {
  parse(idSchema, id);
  if (await access.can(actor, 'permission-directory.admin', undefined, client)) {
    if (!(await client.query('SELECT FROM permission_groups WHERE id=$1', [id])).rowCount) throw missing('Group');
    return false;
  }
  if (!await access.can(actor, 'permission-directory.groups.delegate', undefined, client)) throw missing('Group');
  const delegated = await client.query(
    `SELECT FROM directory_group_administrators WHERE group_id=$1 AND user_id=$2 AND directory_group_delegable(group_id)`,
    [id, actor.id],
  );
  if (!delegated.rowCount) throw missing('Group');
  return true;
}

async function validateIDs(client: Connection, table: 'groups' | 'accounts', ids: string[]) {
  const sql = table === 'groups' ? 'SELECT id FROM permission_groups WHERE id=ANY($1::uuid[])'
    : `SELECT id FROM users u WHERE u.id=ANY($1::uuid[]) AND ${selectablePerson('u')} AND NOT u.service_account
      AND NOT EXISTS(SELECT FROM policy_guests WHERE user_id=u.id)`;
  if ((await client.query(sql, [ids])).rowCount !== ids.length) throw missing(table === 'groups' ? 'Group' : 'Active user');
}

async function readGrants(client: Connection, action?: string) {
  const {rows} = await client.query<DirectoryGlobalGrant>(
    `SELECT p.action,p.all_users AS "allUsers",
      coalesce(array_agg(g.id ORDER BY g.id) FILTER(WHERE g.id IS NOT NULL),'{}') AS "groupIds",
      coalesce(jsonb_agg(jsonb_build_object('id',g.id,'name',g.name) ORDER BY g.name,g.id) FILTER(WHERE g.id IS NOT NULL),'[]') AS groups
      FROM directory_global_grants p
      LEFT JOIN directory_global_grant_groups pg ON pg.action=p.action LEFT JOIN permission_groups g ON pg.group_id=g.id
      WHERE ($1::text IS NULL OR p.action=$1) GROUP BY p.action ORDER BY p.action`, [action],
  );
  return rows;
}

async function readGroupAdmins(client: Connection, groupId: string) {
  const {rows: users} = await client.query<DirectoryEntry>(
    `SELECT u.id,u.name FROM directory_group_administrators d JOIN users u ON u.id=d.user_id
      WHERE d.group_id=$1 AND ${selectablePerson('u')} ORDER BY u.name,u.id`, [groupId],
  );
  return {userIds: users.map(({id})=>id), users};
}

async function existingName(client: Connection, name: string, id: string | null) {
  return !!(await client.query(
    'SELECT FROM permission_groups WHERE name=$1 AND id IS DISTINCT FROM $2 UNION ALL SELECT FROM permission_group_aliases WHERE name=$1 AND group_id IS DISTINCT FROM $2',
    [name, id],
  )).rowCount;
}

function nameConflict() {
  return new ApiError(409, 'CONFLICT', 'Name already exists');
}

export async function assertGroupNameAvailable(client: Connection, name: string, id: string | null = null) {
  if (await existingName(client, name, id)) throw nameConflict();
}

export async function editPrincipals(client: PoolClient, token: string) {
  await client.query(
    `WITH changed AS (
      UPDATE permission_rules SET principals=array_remove(principals,$1) WHERE $1=ANY(principals) RETURNING scheme_id
    ), changed_extensions AS (
      UPDATE permission_extension_rules SET principals=array_remove(principals,$1) WHERE $1=ANY(principals) RETURNING scheme_id
    ) UPDATE permission_schemes s SET version=version+1 WHERE s.id IN (
      SELECT scheme_id FROM changed UNION ALL SELECT scheme_id FROM changed_extensions
    )`, [token],
  );
  await client.query('UPDATE permission_levels SET principals=array_remove(principals,$1) WHERE $1=ANY(principals)', [token]);
  await client.query(`UPDATE notification_schemes s SET version=version+1,rules=(
    SELECT jsonb_object_agg(kind,targets-$1) FROM jsonb_each(s.rules) AS r(kind,targets)
  ) WHERE EXISTS (SELECT FROM jsonb_each(s.rules) r WHERE r.value ? $1)`, [token]);
  await client.query(`UPDATE projects p SET notification_scheme_version=notification_scheme_version+1,notification_rules=(
    SELECT jsonb_object_agg(kind,targets-$1) FROM jsonb_each(p.notification_rules) AS r(kind,targets)
  ) WHERE EXISTS (SELECT FROM jsonb_each(p.notification_rules) r WHERE r.value ? $1)`, [token]);
}

function announceProjects(tx: Transaction, ids: string[]) {
  for (const projectId of ids) tx.publish({type:'permissions.changed', payload:{projectId}});
}

@Injectable()
export class DirectoryAdministration {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  async group(actor: Actor, id: string) {
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      await requireDirectoryGroup(this.access, actor, id, client);
      return groupRow(client, id);
    });
  }

  delegated(actor: Actor, query: unknown) {
    const page = parse(searchPageSchema, query);
    return queryPage<DirectoryGroup>(this.db, {
      sql: `SELECT ${groupColumns} FROM directory_group_administrators d JOIN permission_groups g ON g.id=d.group_id
        WHERE d.user_id=$1 AND directory_group_delegable(d.group_id) AND ($2::text IS NULL OR strpos(lower(g.name),lower($2))>0)`,
      values: [actor.id, page.q],
    }, page, byName);
  }

  product() { return currentProductPolicy(this.db.pool); }

  changeProduct(actor: Actor, input: unknown) {
    const {required} = parse(directoryProductPolicySchema, input);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client, this.access, actor, 'permission-directory.admin');
      if (required && !(await client.query('SELECT FROM permission_groups WHERE directory_product_access LIMIT 1')).rowCount)
        throw new ApiError(409, 'CONFLICT', 'Assign product access to a group first');
      await client.query('UPDATE directory_policy SET product_access_required=$1', [required]);
      if (required) await this.access.assertManagers(client, await allDirectoryProjects(client));
      tx.publish({type: 'permission-directory.changed', payload: {kind: 'product-access', operation: 'updated'}});
      return {required};
    });
  }

  updateGroup(actor: Actor, id: string, input: unknown) {
    parse(idSchema, id);
    const changes = parse(directoryGroupPatchSchema, input);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client, this.access, actor, 'permission-directory.admin');
      const current = await groupRow(client, id);
      if (changes.defaultAccess && !(await client.query('SELECT WHERE directory_group_delegable($1)', [id])).rowCount)
        throw new ApiError(409, 'CONFLICT', 'This group cannot be assigned by default');
      if (changes.name && changes.name !== current.name) {
        await requireWritableDirectoryGroup(client,id);
        await assertGroupNameAvailable(client, changes.name, id);
        await client.query(`INSERT INTO permission_group_aliases(name,group_id) VALUES($1,$2)
          ON CONFLICT(name) DO NOTHING`, [current.name, id]);
      }
      await client.query(`UPDATE permission_groups SET name=coalesce($2,name),directory_default_access=coalesce($3,directory_default_access),
        directory_product_access=coalesce($4,directory_product_access) WHERE id=$1`,
      [id, changes.name, changes.defaultAccess, changes.productAccess]);
      const changesAdmission = current.productAccess !== (changes.productAccess ?? current.productAccess);
      if (changesAdmission && current.productAccess) await this.assertProductAccess(client);
      if (changes.name) announceProjects(tx, await directoryProjects(client, 'group', id));
      tx.publish({type: 'permission-directory.changed', payload: {id, kind: 'group', operation: 'updated'}});
      return groupRow(client, id);
    });
  }

  deleteGroup(actor: Actor, value: string) {
    const id = parse(idSchema, value).toLowerCase();
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client, this.access, actor, 'permission-directory.admin');
      const group = await groupRow(client, id);
      await requireWritableDirectoryGroup(client,id);
      if (group.defaultAccess)
        throw new ApiError(409, 'CONFLICT', 'Choose another default before deleting this group');
      const {rowCount: held} = await client.query(
        `SELECT WHERE EXISTS(SELECT FROM sso_group_maps WHERE group_id=$1)
          OR EXISTS(SELECT FROM sso_required_groups WHERE group_id=$1)
          OR EXISTS(SELECT FROM account_security_mfa_groups WHERE group_id=$1)
          OR EXISTS(SELECT FROM policy_settings p CROSS JOIN LATERAL jsonb_array_elements(p.authentication_rules) r
            WHERE r->>'groupId'=$1::uuid::text)`, [id],
      );
      if (held) throw new ApiError(409, 'CONFLICT', 'Remove the group from authentication policies before deleting it');
      const projects = await directoryProjects(client, 'group', id);
      await editPrincipals(client, 'group:' + id);
      await client.query("UPDATE query_saved_filters SET share_kind='private',group_id=NULL WHERE group_id=$1", [id]);
      await client.query("UPDATE dashboards SET share_kind='private',group_id=NULL,version=version+1 WHERE group_id=$1", [id]);
      await client.query('DELETE FROM permission_groups WHERE id=$1', [id]);
      if ((await currentProductPolicy(client)).required) await this.assertProductAccess(client);
      await this.access.assertManagers(client, projects);
      announceProjects(tx, projects);
      tx.publish({type: 'permission-directory.changed', payload: {id, kind: 'group', operation: 'deleted'}});
    });
  }

  async admins(id: string) {
    parse(idSchema, id);
    await groupRow(this.db.pool, id);
    return readGroupAdmins(this.db.pool, id);
  }

  changeAdmins(actor: Actor, id: string, input: unknown) {
    parse(idSchema, id);
    const {userIds} = parse(directoryDelegationPatchSchema, input);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client, this.access, actor, 'permission-directory.admin');
      await groupRow(client, id);
      if (userIds.length && !(await client.query('SELECT WHERE directory_group_delegable($1)', [id])).rowCount)
        throw new ApiError(409, 'CONFLICT', 'This group cannot be delegated');
      await validateIDs(client, 'accounts', userIds);
      await client.query('DELETE FROM directory_group_administrators WHERE group_id=$1', [id]);
      await client.query('INSERT INTO directory_group_administrators(group_id,user_id) SELECT $1,unnest($2::uuid[])', [id, userIds]);
      tx.publish({type: 'permission-directory.changed', payload: {id, kind: 'group-administrators', operation: 'updated'}});
      return readGroupAdmins(client, id);
    });
  }

  async candidates(actor: Actor, id: string, query: unknown) {
    const page = parse(searchPageSchema, query);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      const delegated = await requireDirectoryGroup(this.access, actor, id, client);
      if (delegated && !await this.access.can(actor, 'permission-directory.people.browse', {}, client)) throw forbidden();
      return queryPage<DirectoryEntry>(this.db, {
        sql: `SELECT u.id,u.name FROM users u WHERE ${selectablePerson('u')} AND ${guestDirectoryFilter('$3','u.id')}
          AND (NOT $4 OR (NOT u.sysadmin AND NOT u.service_account AND NOT EXISTS(SELECT FROM policy_guests WHERE user_id=u.id)))
          AND NOT EXISTS(SELECT FROM permission_group_members m WHERE m.group_id=$1 AND m.user_id=u.id)
          AND ($2::text IS NULL OR strpos(lower(u.name),lower($2))>0)`,
        values: [id, page.q, actor.id, delegated],
      }, page, byName, client);
    });
  }

  async grants() { return {items: await readGrants(this.db.pool)}; }

  changeGrant(actor: Actor, action: string, input: unknown) {
    const key = parse(directoryGlobalGrantActionSchema, action);
    const {allUsers, groupIds} = parse(directoryGlobalGrantPatchSchema, input);
    const administrative = key === userAdminGrant || key === productAdminGrant;
    if (allUsers && administrative)
      throw new ApiError(400, 'INVALID_INPUT', 'Administrative permissions require selected groups');
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client, this.access, actor, 'permission-directory.admin');
      await validateIDs(client, 'groups', groupIds);
      if (administrative && (await client.query(`SELECT FROM permission_groups g WHERE g.id=ANY($1::uuid[]) AND (
        g.directory_default_access OR EXISTS(SELECT FROM directory_group_administrators a WHERE a.group_id=g.id)
        OR EXISTS(SELECT FROM sso_group_maps WHERE group_id=g.id))`, [groupIds])).rowCount)
        throw new ApiError(409, 'CONFLICT', 'Use a dedicated group for an administrative permission');
      await client.query('UPDATE directory_global_grants SET all_users=$2 WHERE action=$1', [key, allUsers]);
      await client.query('DELETE FROM directory_global_grant_groups WHERE action=$1', [key]);
      await client.query('INSERT INTO directory_global_grant_groups(action,group_id) SELECT $1,unnest($2::uuid[])', [key, groupIds]);
      if (key === productAdminGrant && (await currentProductPolicy(client)).required) await this.assertProductAccess(client);
      tx.publish({type: 'permission-directory.changed', payload: {kind: 'global-grant', operation: 'updated'}});
      return (await readGrants(client, key))[0]!;
    });
  }

  private async assertProductAccess(client: PoolClient) {
    if (!(await currentProductPolicy(client)).required) return;
    if (!(await client.query('SELECT FROM permission_groups WHERE directory_product_access LIMIT 1')).rowCount)
      throw new ApiError(409, 'CONFLICT', 'Taskcup must retain a product access group');
    await this.access.assertManagers(client, await allDirectoryProjects(client));
  }
}

export function forbidden() { return new ApiError(403, 'FORBIDDEN', 'Permission denied'); }
