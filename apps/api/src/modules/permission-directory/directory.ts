import {guestDirectoryFilter} from '../../core/guest-access';
import {registeredPerson, selectablePerson} from '../../core/selectable-people';
import {Inject, Injectable} from '@nestjs/common';
import {
  directoryCreateSchema, directoryKindSchema, directoryRoleIdSchema, idSchema, searchPageSchema,
  type Actor, type DirectoryEntry,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse} from '../../core';
import {byName, queryPage} from '../../core/pagination';
import {requireWritableDirectoryGroup} from '../../core/permission-principals';
import {projectRoleHoldersSql} from '../../core/access';
import {requireLiveAccountActor} from '../users';
import {
  assertGroupNameAvailable, directoryProjects, editPrincipals, forbidden, missing, requireDirectoryGroup,
} from './administration';

const tables = {roles: 'permission_roles', groups: 'permission_groups', users: 'users', accounts: 'users'};
const builtInRoles = new Set(['admin', 'member', 'viewer']);

@Injectable()
export class Directory {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  async list(actor: Actor, kind: string, query: unknown, projectId?: string) {
    const category = parse(directoryKindSchema, kind);
    const page = parse(searchPageSchema, query);
    const people = category==='users' ? selectablePerson('users') : category==='accounts' ? registeredPerson('users') : 'TRUE';
    const values = [page.q];
    const personList = tables[category] === 'users';
    const scope = personList ? guestDirectoryFilter('$' + values.push(actor.id), 'users.id') : 'TRUE';
    let visibility = 'TRUE';
    if (category !== 'roles' && !await this.access.can(actor, 'permission-directory.people.browse')) {
      if (!projectId) throw forbidden();
      if (personList) visibility = `id IN (${projectRoleHoldersSql('$' + values.push(projectId))})`;
      else {
        const actorParam = '$' + values.push(actor.id);
        visibility = `id IN (SELECT group_id FROM permission_effective_groups(${actorParam})
          UNION SELECT group_id FROM permission_assignments WHERE project_id=$${values.push(projectId)})`;
      }
    }
    return queryPage<DirectoryEntry>(this.db, {
      sql: `SELECT id,name FROM ${tables[category]} WHERE ${people} AND ${scope} AND ${visibility}
        AND ($1::text IS NULL OR strpos(lower(name),lower($1))>0)`,
      values,
    }, page, byName);
  }

  async create(actor: Actor, kind: 'roles' | 'groups', input: unknown) {
    const {name} = parse(directoryCreateSchema, input);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      const permission = kind === 'groups' ? 'permission-directory.admin' : 'permissions.admin';
      await requireLiveAccountActor(client, this.access, actor, permission);
      if (kind === 'groups') await assertGroupNameAvailable(client, name);
      const {rows: [item]} = await client.query<DirectoryEntry>(
        `INSERT INTO ${tables[kind]}(name) VALUES ($1) ON CONFLICT(name) DO NOTHING RETURNING id,name`, [name]);
      if (!item) throw new ApiError(409, 'CONFLICT', 'Name already exists');
      tx.publish({type: 'permission-directory.changed', payload: {id:item.id, kind: kind === 'groups' ? 'group' : 'role', operation: 'created'}});
      return item;
    });
  }

  async members(actor: Actor, groupId: string, query: unknown) {
    const page = parse(searchPageSchema, query);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      await requireDirectoryGroup(this.access, actor, groupId, client);
      return queryPage<DirectoryEntry>(this.db, {
        sql: `SELECT u.id,u.name FROM permission_group_members m JOIN users u ON u.id=m.user_id
          WHERE m.group_id=$1 AND ${registeredPerson('u')} AND ($2::text IS NULL OR strpos(lower(u.name),lower($2))>0)`,
        values: [groupId, page.q],
      }, page, byName, client);
    });
  }

  async changeMember(actor: Actor, targetGroup: string, userId: string, add: boolean) {
    const groupId = parse(idSchema, targetGroup).toLowerCase();
    parse(idSchema, userId);
    await this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'exclusive',{waitUntilTransactionDeadline:true});
      const delegated = await requireDirectoryGroup(this.access, actor, groupId, client);
      await requireLiveAccountActor(client, this.access, actor, 'permission-directory.groups.delegate');
      await requireWritableDirectoryGroup(client,groupId);
      const projects = new Set(await directoryProjects(client, 'group', groupId));
      if (!add) {
        for (const id of await this.access.managedProjects(client, userId)) projects.add(id);
      }
      if (delegated && !(await client.query(`SELECT FROM users u WHERE u.id=$1 AND NOT u.sysadmin AND NOT u.service_account
        AND ${registeredPerson('u')} AND (NOT $2 OR NOT EXISTS(SELECT FROM policy_guests WHERE user_id=u.id))`,
      [userId, add])).rowCount)
        throw missing('Group membership');
      if (add) {
        if ((await client.query(`SELECT FROM directory_sync_users d JOIN directory_sync_sources s ON s.id=d.source_id
          WHERE d.user_id=$1 AND s.provider='ldap' AND s.config->>'mode'<>'local-groups'`,[userId])).rowCount)
          throw new ApiError(409,'DIRECTORY_READ_ONLY','This LDAP account cannot join local groups');
        const valid = await client.query(`SELECT 1 FROM permission_groups g, users u
          WHERE g.id=$1 AND u.id=$2 AND ${selectablePerson('u')}`, [groupId, userId]);
        if (!valid.rowCount) throw missing('Group or active user');
        const added = await client.query(
          'INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [groupId,userId]);
        if (!added.rowCount) return;
      } else {
        const removed = await client.query(
          'DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2', [groupId, userId]);
        if (!removed.rowCount) throw missing('Group membership');
      }
      const ids = [...projects];
      if (!add) await this.access.assertManagers(client, ids);
      for (const projectId of ids) tx.publish({type:'permissions.changed',payload:{projectId}});
      tx.publish({type:'permission-directory.membership.changed', payload:{userId, groupId}});
    });
  }

  renameRole(actor: Actor, value: string, input: unknown) {
    const id = parse(directoryRoleIdSchema, value).toLowerCase();
    const {name} = parse(directoryCreateSchema, input);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client, this.access, actor, 'permissions.admin');
      if (builtInRoles.has(id)) throw new ApiError(409, 'CONFLICT', 'Built-in roles cannot be renamed');
      const {rows: [item]} = await client.query<DirectoryEntry>(
        `UPDATE permission_roles r SET name=$2 WHERE id=$1 AND NOT EXISTS
          (SELECT FROM permission_roles WHERE name=$2 AND id<>$1) RETURNING id,name`, [id, name],
      );
      if (!item) {
        if (!(await client.query('SELECT FROM permission_roles WHERE id=$1', [id])).rowCount) throw missing('Role');
        throw new ApiError(409, 'CONFLICT', 'Name already exists');
      }
      for (const projectId of await directoryProjects(client, 'role', id)) tx.publish({type:'permissions.changed',payload:{projectId}});
      tx.publish({type: 'permission-directory.changed', payload: {id, kind: 'role', operation: 'updated'}});
      return item;
    });
  }

  deleteRole(actor: Actor, value: string) {
    const id = parse(directoryRoleIdSchema, value).toLowerCase();
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client, this.access, actor, 'permissions.admin');
      if (builtInRoles.has(id)) throw new ApiError(409, 'CONFLICT', 'Built-in roles cannot be deleted');
      const projects = await directoryProjects(client, 'role', id);
      await editPrincipals(client, 'role:' + id);
      await client.query('DELETE FROM permission_assignments WHERE role_id=$1', [id]);
      if (!(await client.query('DELETE FROM permission_roles WHERE id=$1', [id])).rowCount) throw missing('Role');
      await this.access.assertManagers(client, projects);
      for (const projectId of projects) tx.publish({type:'permissions.changed',payload:{projectId}});
      tx.publish({type: 'permission-directory.changed', payload: {id, kind: 'role', operation: 'deleted'}});
    });
  }
}
