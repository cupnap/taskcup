import {Inject,Injectable} from '@nestjs/common';
import {randomBytes} from 'node:crypto';
import {DatabaseError,type PoolClient} from 'pg';
import {AccessService,ApiError,type Transaction} from '../../core';
import {selectablePerson} from '../../core/selectable-people';
import {hashPassword} from '../sessions';
import {revokeAccountAccess} from '../users';
import {affectedGroupProjects,missingDirectoryItem,nameConflict,replaceChildEdges} from './groups';

export type ProvisionedUserInput = {
  email:string; name:string; active:boolean; externalId?:string|null; profile?:Record<string,unknown>;
};
export type ProvisionedGroupInput = {name:string;externalId?:string|null};
export type ProvisionedMember = {id:string; type:'User'|'Group'};
export type DirectoryChanges = {groups:Set<string>; projects:Set<string>};
export const directoryChanges = ():DirectoryChanges => ({groups:new Set(),projects:new Set()});

export const userColumns = 'u.id,u.email,u.name,u.active,d.external_id AS "externalId",d.profile,d.created_at AS "createdAt",d.changed_at AS "changedAt"';
export const groupColumns = 'g.id,g.name,d.external_id AS "externalId",d.created_at AS "createdAt",d.changed_at AS "changedAt"';
export type UserRecord = {id:string;email:string;name:string;active:boolean;externalId:string|null;profile:Record<string,unknown>;createdAt:Date;changedAt:Date};
export type GroupRecord = {id:string;name:string;externalId:string|null;createdAt:Date;changedAt:Date};

async function conflict<T>(query:Promise<T>) {
  try { return await query; }
  catch(error) {
    if (error instanceof DatabaseError && error.code==='23505') throw nameConflict();
    throw error;
  }
}

@Injectable()
export class DirectoryRecords {
  private placeholder?:Promise<string>;

  constructor(@Inject(AccessService) private readonly access:AccessService) {}

  prepare() {
    return this.placeholder ??= hashPassword(randomBytes(64).toString('base64url'));
  }

  async user(client:Pick<PoolClient,'query'>,source:string,id:string) {
    const {rows:[row]} = await client.query<UserRecord>(`SELECT ${userColumns} FROM users u
      JOIN directory_sync_users d ON d.user_id=u.id WHERE d.source_id=$1 AND d.user_id=$2
      AND d.removed_at IS NULL AND u.deleted_at IS NULL AND u.deletion_at IS NULL`,[source,id]);
    if (!row) throw missingDirectoryItem();
    return row;
  }

  async group(client:Pick<PoolClient,'query'>,source:string,id:string) {
    const {rows:[row]} = await client.query<GroupRecord>(`SELECT ${groupColumns} FROM permission_groups g
      JOIN directory_sync_groups d ON d.group_id=g.id WHERE d.source_id=$1 AND d.group_id=$2`,[source,id]);
    if (!row) throw missingDirectoryItem();
    return row;
  }

  async members(client:Pick<PoolClient,'query'>,id:string) {
    const {rows} = await client.query<ProvisionedMember>(`SELECT m.user_id AS id,'User' AS type
      FROM permission_group_members m JOIN directory_sync_users u USING(user_id) WHERE m.group_id=$1 AND u.removed_at IS NULL
      UNION ALL SELECT child_id,'Group' FROM directory_sync_group_edges WHERE parent_id=$1 ORDER BY id`,[id]);
    return rows;
  }

  async saveUser(tx:Transaction,source:string,input:ProvisionedUserInput,changes:DirectoryChanges,id?:string) {
    const {client} = tx;
    if (!id) {
      const created = await conflict(client.query<{id:string}>(`INSERT INTO users(email,name,active,password_hash)
        VALUES($1,$2,$3,$4) RETURNING id`,[input.email,input.name,input.active,await this.prepare()]));
      const userId = created.rows[0]!.id;
      await conflict(client.query(`INSERT INTO directory_sync_users(source_id,user_id,external_id,profile)
        VALUES($1,$2,$3,$4)`,[source,userId,input.externalId??null,input.profile??{}]));
      if (input.active) await client.query(`SELECT directory_add_default_groups($2)
        FROM directory_sync_sources WHERE id=$1 AND provider='ldap' AND config->>'mode'='local-groups'`,[source,userId]);
      return this.user(client,source,userId);
    }
    const prior = await this.user(client,source,id);
    if ((prior.active && !input.active) || prior.email!==input.email) {
      for (const project of await this.access.managedProjects(client,id)) changes.projects.add(project);
      await revokeAccountAccess({...tx,publish:()=>undefined},id);
    }
    const updated = await conflict(client.query(`UPDATE users SET email=$2,name=$3,active=$4 WHERE id=$1
      AND (email,name,active) IS DISTINCT FROM ($2::text,$3::text,$4::boolean)`,[id,input.email,input.name,input.active]));
    if (prior.email!==input.email) {
      await client.query('DELETE FROM mail_verified_addresses WHERE user_id=$1',[id]);
    }
    await conflict(client.query(`UPDATE directory_sync_users SET external_id=$2,profile=$3,changed_at=statement_timestamp()
      WHERE user_id=$1 AND ($4 OR (external_id,profile) IS DISTINCT FROM ($2::text,$3::jsonb))`,
    [id,input.externalId===undefined?prior.externalId:input.externalId,input.profile??prior.profile,!!updated.rowCount]));
    return this.user(client,source,id);
  }

  async deactivateUser(tx:Transaction,source:string,id:string,changes:DirectoryChanges,remove=false) {
    const prior = await this.user(tx.client,source,id);
    if (prior.active) await this.saveUser(tx,source,{...prior,active:false},changes,id);
    if (!remove) return;
    const groups = await tx.client.query<{group_id:string}>(`DELETE FROM permission_group_members m USING directory_sync_groups d
      WHERE m.group_id=d.group_id AND d.source_id=$1 AND m.user_id=$2 RETURNING m.group_id`,[source,id]);
    for (const group of groups.rows) changes.groups.add(group.group_id);
    await tx.client.query(`UPDATE users SET email='deleted-scim-'||id||'@deleted.invalid' WHERE id=$1`,[id]);
    await tx.client.query('DELETE FROM mail_verified_addresses WHERE user_id=$1',[id]);
    await tx.client.query('DELETE FROM mail_verification_challenges WHERE user_id=$1',[id]);
    await tx.client.query('DELETE FROM sso_identities WHERE user_id=$1',[id]);
    await tx.client.query(`UPDATE directory_sync_users SET removed_at=statement_timestamp(),external_id=NULL,profile='{}'
      WHERE user_id=$1`,[id]);
  }

  async saveGroup(tx:Transaction,source:string,input:ProvisionedGroupInput,id?:string) {
    const {client} = tx;
    const prior = id ? await this.group(client,source,id) : undefined;
    if ((!prior || prior.name!==input.name) && (await client.query(
      'SELECT FROM permission_group_aliases WHERE name=$1 AND group_id IS DISTINCT FROM $2',[input.name,id??null])).rowCount)
      throw nameConflict();
    if (!prior) {
      const {rows:[row]} = await conflict(client.query<{id:string}>('INSERT INTO permission_groups(name) VALUES($1) RETURNING id',[input.name]));
      await conflict(client.query('INSERT INTO directory_sync_groups(source_id,group_id,external_id) VALUES($1,$2,$3)',
        [source,row!.id,input.externalId??null]));
      return this.group(client,source,row!.id);
    }
    if (input.name!==prior.name) {
      await conflict(client.query('UPDATE permission_groups SET name=$2 WHERE id=$1',[id,input.name]));
      await client.query('INSERT INTO permission_group_aliases(name,group_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[prior.name,id]);
    }
    await conflict(client.query(`UPDATE directory_sync_groups SET external_id=$2,changed_at=statement_timestamp()
      WHERE group_id=$1 AND ($3 OR external_id IS DISTINCT FROM $2)`,
    [id,input.externalId===undefined?prior.externalId:input.externalId,input.name!==prior.name]));
    return this.group(client,source,prior.id);
  }

  async replaceMembers(tx:Transaction,source:string,id:string,members:ProvisionedMember[],changes:DirectoryChanges) {
    const {client} = tx;
    await this.group(client,source,id);
    const users = [...new Set(members.filter(member=>member.type==='User').map(member=>member.id))];
    const groups = [...new Set(members.filter(member=>member.type==='Group').map(member=>member.id))];
    const userCount = await client.query(`SELECT FROM directory_sync_users d JOIN users u ON u.id=d.user_id
      WHERE d.source_id=$1 AND d.user_id=ANY($2::uuid[]) AND d.removed_at IS NULL AND u.deleted_at IS NULL
        AND u.deletion_at IS NULL AND NOT u.sysadmin`,[source,users]);
    const groupCount = await client.query('SELECT FROM directory_sync_groups WHERE source_id=$1 AND group_id=ANY($2::uuid[])',[source,groups]);
    if (userCount.rowCount!==users.length || groupCount.rowCount!==groups.length) throw missingDirectoryItem();
    const prior = await this.members(client,id);
    const next = new Set([...users.map(user=>'User:'+user),...groups.map(group=>'Group:'+group)]);
    if (prior.length===next.size && prior.every(member=>next.has(member.type+':'+member.id))) return;
    await this.trackGroupProjects(client,id,changes);
    await replaceChildEdges(tx,id,groups);
    await client.query('DELETE FROM permission_group_members WHERE group_id=$1 AND NOT user_id=ANY($2::uuid[])',[id,users]);
    await client.query(`INSERT INTO permission_group_members(group_id,user_id)
      SELECT $1,id FROM unnest($2::uuid[]) id ON CONFLICT DO NOTHING`,[id,users]);
    await client.query('UPDATE directory_sync_groups SET changed_at=statement_timestamp() WHERE group_id=$1',[id]);
    changes.groups.add(id);
  }

  async removeGroup(tx:Transaction,source:string,id:string,changes:DirectoryChanges) {
    const {client} = tx;
    await this.group(client,source,id);
    const held = await client.query(`SELECT FROM permission_groups g WHERE g.id=$1 AND
      (g.directory_default_access OR g.directory_product_access
      OR EXISTS(SELECT FROM permission_assignments WHERE group_id=$1)
      OR EXISTS(SELECT FROM project_permission_rules WHERE ('group:'||$1::text)=ANY(principals))
      OR EXISTS(SELECT FROM permission_levels WHERE ('group:'||$1::text)=ANY(principals))
      OR EXISTS(SELECT FROM directory_global_grant_groups WHERE group_id=$1)
      OR EXISTS(SELECT FROM sso_required_groups WHERE group_id=$1)
      OR EXISTS(SELECT FROM account_security_mfa_groups WHERE group_id=$1)
      OR EXISTS(SELECT FROM policy_settings p CROSS JOIN LATERAL jsonb_array_elements(p.authentication_rules) r
        WHERE r->>'groupId'=$1::text))`,[id]);
    if (held.rowCount) throw new ApiError(409,'DIRECTORY_GROUP_IN_USE','Remove permissions and policies assigned to this group first');
    await this.trackGroupProjects(client,id,changes);
    await client.query('DELETE FROM permission_groups WHERE id=$1',[id]);
    changes.groups.add(id);
  }

  private async trackGroupProjects(client:PoolClient,id:string,changes:DirectoryChanges) {
    const affected = await affectedGroupProjects(client,[id]);
    const missing = new Set((await this.access.projectsWithoutManagers(client,affected)).map(project=>project.id));
    for (const project of affected) if (!missing.has(project)) changes.projects.add(project);
  }

  async reportOrphans(tx:Transaction,projectIds:readonly string[],sourceId:string) {
    const {client} = tx;
    const ids = (await this.access.projectsWithoutManagers(client,projectIds)).map(project=>project.id);
    if (!ids.length) return;
    const notice = 'directory-sync.project-without-administrator';
    await client.query(`INSERT INTO audit_entries(via,action,project_id,object_id,user_agent,method,route)
      SELECT 'system','directory-sync.manage',project_id,$2,'other','SYNC',$3 FROM unnest($1::uuid[]) project_id`,
    [ids,sourceId,notice.replace('.','/')]);
    const {rows} = await client.query<{id:string}>(`SELECT u.id FROM users u WHERE ${selectablePerson('u')}
      AND u.sysadmin AND NOT u.service_account AND u.deletion_at IS NULL ORDER BY u.id`);
    const recipients = rows.map(r=>r.id);
    if (!recipients.length) return;
    // The issue module reaches directory sync through sign-in; load notifications on use to keep that graph acyclic.
    const {lockNotificationState,publishNotificationChange} = await import('../notifications');
    await lockNotificationState(tx,recipients);
    await client.query(`WITH added AS (
      INSERT INTO notifications(user_id,system_notice,first_event_at,last_event_at)
      SELECT user_id,$2,statement_timestamp(),statement_timestamp() FROM notification_state WHERE user_id=ANY($1::uuid[])
      RETURNING user_id
    ) UPDATE notification_state n SET unread_count=unread_count+1 FROM added a WHERE n.user_id=a.user_id`,
    [recipients,notice]);
    publishNotificationChange(tx,recipients);
  }

  async finish(tx:Transaction,changes:DirectoryChanges,sourceId:string) {
    const {client} = tx;
    if (changes.groups.size) await client.query(`SELECT policy_limit_sessions(array_agg(DISTINCT user_id))
      FROM permission_effective_group_members WHERE group_id=ANY($1::uuid[]) HAVING count(*)>0`,[[...changes.groups]]);
    await this.reportOrphans(tx,[...changes.projects],sourceId);
    // Realtime revalidates identity on the single public change event attached by the caller.
  }
}
