import {Inject,Injectable} from '@nestjs/common';
import {isDeepStrictEqual} from 'node:util';
import {DatabaseError} from 'pg';
import {z} from 'zod';
import {taskcupRecord,emailSchema,nameSchema} from '@taskcup/shared';
import {AccessService,type Transaction} from '../../core';
import {revokeAccountAccess} from '../users';
import {affectedGroupProjects,constrainGroupSessions,DirectoryNameConflict} from './groups';
import {activeDirectoryCount,reserveDeactivations,type DeactivationPolicy} from './deactivation-budget';
import {findConflictCandidate,localConflictUser} from './conflict-candidates';
import {DirectoryRecords,directoryChanges,type DirectoryChanges} from './records';
import {maxDirectoryGroups,maxDirectoryMemberships,maxDirectoryRows} from './connectors/provider';

const externalId = z.string().min(1).max(1024).refine(value=>!value.includes('\0'));
const label = nameSchema.refine(value=>!value.includes('\0'));
const userSchema = z.object({externalId,email:emailSchema,name:label,active:z.boolean(),
  profile:taskcupRecord(z.string(),z.unknown()).optional()});
const memberSchema = z.object({externalId,type:z.enum(['User','Group'])});
const groupSchema = z.object({externalId,name:label,members:z.array(memberSchema).max(maxDirectoryRows+maxDirectoryGroups)});
const snapshotSchema = z.object({users:z.array(userSchema).max(maxDirectoryRows),groups:z.array(groupSchema).max(maxDirectoryGroups)});
export type DirectorySnapshot = z.input<typeof snapshotSchema>;
type User = z.output<typeof userSchema>;
type Group = z.output<typeof groupSchema>;
type Kind = 'user'|'group';
type Stage = {external_id:string;ordinal:string;data:User|Group|null;target_id:string|null};
type Resolution = {candidate_id:string|null;resolution:'link'|'skip'|null};
export type ApplyRun = {id:string;phase:'users'|'groups'|'memberships'|null;apply_cursor:string;baseline:number|null;source_revision:number};
type Outcome = {status:'blocked'|'succeeded';deactivated?:number};
const limits = {user:250,group:100};

export class InvalidSnapshot extends Error {
  constructor() { super('Directory snapshot contains invalid or incomplete resources'); }
}

export function validateSnapshot(input:DirectorySnapshot) {
  const result = snapshotSchema.safeParse(input);
  if (!result.success) throw new InvalidSnapshot();
  const {users,groups} = result.data;
  const userIds = new Set(users.map(user=>user.externalId));
  const groupIds = new Set(groups.map(group=>group.externalId));
  if (userIds.size!==users.length || groupIds.size!==groups.length ||
      groups.reduce((total,group)=>total+group.members.length,0)>maxDirectoryMemberships) throw new InvalidSnapshot();
  const parents = new Map<string,string[]>();
  const pending = new Map<string,number>();
  for (const group of groups) {
    const children = new Set<string>();
    for (const member of group.members) {
      if (member.type==='User') {
        if (!userIds.has(member.externalId)) throw new InvalidSnapshot();
      } else {
        if (!groupIds.has(member.externalId)) throw new InvalidSnapshot();
        children.add(member.externalId);
      }
    }
    pending.set(group.externalId,children.size);
    for (const child of children) {
      const list = parents.get(child)??[];
      list.push(group.externalId);
      parents.set(child,list);
    }
  }
  const ready = [...pending].filter(([,count])=>!count).map(([id])=>id);
  for (let offset=0;offset<ready.length;offset++) {
    for (const parent of parents.get(ready[offset]!)??[]) {
      const left = pending.get(parent)!-1;
      pending.set(parent,left);
      if (!left) ready.push(parent);
    }
  }
  if (ready.length!==groups.length) throw new InvalidSnapshot();
  return result.data;
}

@Injectable()
export class DirectorySnapshotStore {
  constructor(@Inject(DirectoryRecords) private readonly records:DirectoryRecords,
    @Inject(AccessService) private readonly access:AccessService) {}

  prepare() { return this.records.prepare(); }

  async stage(tx:Transaction,run:ApplyRun,source:DeactivationPolicy,snapshot:ReturnType<typeof validateSnapshot>):Promise<Outcome|undefined> {
    const {client} = tx;
    for (const kind of ['user','group'] as const) {
      const resources = kind==='user'?snapshot.users:snapshot.groups;
      const table = kind==='user'?'directory_sync_users':'directory_sync_groups';
      const live = kind==='user'? `JOIN users u ON u.id=d.user_id` : '';
      const eligible = kind==='user'? `AND d.removed_at IS NULL AND u.deleted_at IS NULL AND u.deletion_at IS NULL` : '';
      await client.query(`WITH remote AS MATERIALIZED (
        SELECT data->>'externalId' AS external_id,data FROM jsonb_array_elements($3::jsonb) data
      ), local AS (
        SELECT d.external_id,d.${kind}_id FROM ${table} d ${live} WHERE d.source_id=$2 ${eligible}
          AND d.external_id IS NOT NULL
      ) INSERT INTO directory_sync_stage(run_id,kind,external_id,data,target_id)
      SELECT $1,'${kind}',coalesce(remote.external_id,local.external_id),remote.data,local.${kind}_id
      FROM remote FULL JOIN local USING(external_id)`,[run.id,source.id,JSON.stringify(resources)]);
    }
    const baseline = await activeDirectoryCount(client,source.id);
    const {rows} = await client.query<{id:string}>(`
      SELECT u.id FROM directory_sync_stage s JOIN users u ON u.id=s.target_id
      WHERE s.run_id=$1 AND s.kind='user' AND u.active AND NOT coalesce((s.data->>'active')::boolean,false)
      UNION
      SELECT u.id FROM directory_sync_stage s
      JOIN LATERAL (
        SELECT c.resolution,c.candidate_id FROM directory_sync_conflicts c JOIN directory_sync_runs r ON r.id=c.run_id
        WHERE c.source_id=$2 AND c.kind='user' AND c.external_id=s.external_id AND c.label=s.data->>'email'
          AND r.source_revision=$3 ORDER BY r.requested_at DESC,r.id DESC LIMIT 1
      ) choice ON choice.resolution='link'
      JOIN users u ON u.id=choice.candidate_id AND u.email=s.data->>'email'
      WHERE s.run_id=$1 AND s.kind='user' AND s.target_id IS NULL AND (s.data->>'active')::boolean=false
        AND u.active AND ${localConflictUser}`,[run.id,source.id,run.source_revision]);
    if (!await reserveDeactivations(client,source,rows.map(row=>row.id),baseline,0,true))
      return {status:'blocked',deactivated:rows.length};
    await client.query("UPDATE directory_sync_runs SET phase='users',baseline=$2 WHERE id=$1",[run.id,baseline]);
  }

  async advance(tx:Transaction,run:ApplyRun,source:DeactivationPolicy):Promise<Outcome|undefined> {
    if (run.phase==='memberships') return this.memberships(tx,run,source);
    const kind = run.phase==='users'?'user':'group';
    const {client} = tx;
    const {rows} = await client.query<Stage>(`SELECT external_id,ordinal,data,target_id FROM directory_sync_stage
      WHERE run_id=$1 AND kind=$2 AND ordinal>$3 ORDER BY ordinal LIMIT $4`,[run.id,kind,run.apply_cursor,limits[kind]]);
    const changes = directoryChanges();
    const counts = {created:0,updated:0,conflicts:0};
    const deactivated:string[] = [];
    if (kind==='user') await client.query('SAVEPOINT directory_user_page');
    for (const row of rows) {
      if (!row.data) {
        if (kind==='user' && await this.deactivate(tx,source.id,row.target_id!,changes)) deactivated.push(row.target_id!);
        continue;
      }
      const result = await this.resource(tx,run,source,kind,row,changes);
      if (result.conflict) counts.conflicts++;
      if (!result.id) {
        if (kind==='user' && row.target_id && !(row.data as User).active &&
            await this.deactivate(tx,source.id,row.target_id,changes)) deactivated.push(row.target_id);
      } else {
        if (!row.target_id && kind==='user') counts.created+=Number(!result.linked);
        counts.updated+=Number(kind==='user' && !!result.updated);
        if (result.deactivated) deactivated.push(result.id);
      }
      if (result.id!==row.target_id) await client.query(`UPDATE directory_sync_stage SET target_id=$3
        WHERE run_id=$1 AND ordinal=$2 AND kind=$4`,[run.id,row.ordinal,result.id,kind]);
    }
    if (kind==='user' && !await reserveDeactivations(client,source,deactivated,run.baseline!)) {
      await client.query('ROLLBACK TO SAVEPOINT directory_user_page');
      return this.blocked(tx,run.id,deactivated.length);
    }
    const next = rows.length===limits[kind]?run.phase:kind==='user'?'groups':'memberships';
    await client.query(`UPDATE directory_sync_runs SET phase=$2,apply_cursor=$3,created=created+$4,
      updated=updated+$5,deactivated=deactivated+$6,conflicts=conflicts+$7,
      affected_projects=affected_projects||$8::uuid[] WHERE id=$1`,[run.id,next,
      next===run.phase?rows.at(-1)!.ordinal:0,counts.created,counts.updated,deactivated.length,counts.conflicts,[...changes.projects]]);
  }

  private async deactivate(tx:Transaction,source:string,id:string,changes:DirectoryChanges) {
    const {rows:[person]} = await tx.client.query<{active:boolean}>(`SELECT u.active FROM users u JOIN directory_sync_users d ON d.user_id=u.id
      WHERE u.id=$1 AND d.source_id=$2 AND d.removed_at IS NULL AND u.deleted_at IS NULL AND u.deletion_at IS NULL FOR UPDATE OF u`,[id,source]);
    if (!person?.active) return false;
    await this.records.deactivateUser(tx,source,id,changes);
    return true;
  }

  private async resource(tx:Transaction,run:ApplyRun,source:DeactivationPolicy,kind:Kind,row:Stage,changes:DirectoryChanges) {
    const {client} = tx;
    const data = row.data!;
    const value = kind==='user'?(data as User).email:data.name;
    const oldId = row.target_id??undefined;
    const {rows:[decision]} = await client.query<Resolution>(`
      SELECT c.candidate_id,c.resolution FROM directory_sync_conflicts c JOIN directory_sync_runs r ON r.id=c.run_id
      WHERE c.source_id=$1 AND c.kind=$2 AND c.external_id=$3 AND c.label=$4 AND r.source_revision=$5
      ORDER BY r.requested_at DESC,r.id DESC LIMIT 1`,[source.id,kind,row.external_id,value,run.source_revision]);
    const candidate = !oldId && decision?.resolution==='link' && decision.candidate_id
      && await this.candidate(tx,kind,value,decision.candidate_id);
    if (decision?.resolution==='skip') {
      await this.reportConflict(tx,run,source,kind,row,value,await this.candidate(tx,kind,value),decision);
      return {id:null,conflict:true};
    }
    await client.query('SAVEPOINT directory_resource');
    const current = directoryChanges();
    try {
      const id = candidate || oldId;
      if (candidate) await this.link(tx,source.id,kind,row.external_id,candidate);
      let result;
      if (kind==='user') {
        const user = data as User;
        const prior = id ? await this.records.user(client,source.id,id) : undefined;
        const changed = !prior || prior.email!==user.email || prior.name!==user.name || prior.active!==user.active ||
          !isDeepStrictEqual(prior.profile,user.profile??{});
        const entry = changed
          ? await this.records.saveUser(tx,source.id,{...user,profile:user.profile??{}},current,id)
          : prior;
        result = {id:entry!.id,updated:!!prior && (changed || !!candidate),linked:!!candidate,
          deactivated:prior?.active===true && !user.active};
      } else {
        const prior = id ? await this.records.group(client,source.id,id) : undefined;
        const group = prior?.name===data.name ? prior : await this.records.saveGroup(tx,source.id,data,id);
        result = {id:group.id};
      }
      await client.query('RELEASE SAVEPOINT directory_resource');
      for (const project of current.projects) changes.projects.add(project);
      return result;
    } catch (error) {
      const bindingConflict = candidate && error instanceof DatabaseError && error.code==='23505';
      if (!(error instanceof DirectoryNameConflict) && !bindingConflict) throw error;
      await client.query('ROLLBACK TO SAVEPOINT directory_resource');
      await client.query('RELEASE SAVEPOINT directory_resource');
      await this.reportConflict(tx,run,source,kind,row,value,oldId?undefined:await this.candidate(tx,kind,value),decision);
      return {id:null,conflict:true};
    }
  }

  private async candidate(tx:Transaction,kind:Kind,value:string,expected?:string) {
    const sql = kind==='user'?'SELECT id FROM users WHERE email=$1':`SELECT id FROM permission_groups WHERE name=$1
      UNION SELECT group_id FROM permission_group_aliases WHERE name=$1`;
    const {rows} = await tx.client.query<{id:string}>(sql,[value]);
    if (rows.length!==1 || (expected && rows[0]!.id!==expected)) return;
    const id = rows[0]!.id;
    return (await findConflictCandidate(tx.client,kind,id,!!expected,value))?.id;
  }

  private async link(tx:Transaction,source:string,kind:Kind,external:string,candidate:string) {
    const {client} = tx;
    if (kind==='user') {
      await client.query('INSERT INTO directory_sync_users(source_id,user_id,external_id) VALUES($1,$2,$3)',[source,candidate,external]);
      await revokeAccountAccess({...tx,publish:()=>undefined},candidate);
    } else {
      await client.query('INSERT INTO directory_sync_groups(source_id,group_id,external_id) VALUES($1,$2,$3)',[source,candidate,external]);
    }
  }

  private async reportConflict(tx:Transaction,run:ApplyRun,source:DeactivationPolicy,kind:Kind,row:Stage,value:string,
      candidate:string|undefined,decision:Resolution|undefined) {
    const resolution = decision?.resolution==='skip'?'skip':null;
    await tx.client.query(`INSERT INTO directory_sync_conflicts(source_id,run_id,kind,external_id,label,candidate_id,resolution)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[source.id,run.id,kind,row.external_id,value,candidate??null,resolution]);
  }

  private async memberships(tx:Transaction,run:ApplyRun,source:DeactivationPolicy):Promise<Outcome> {
    const {client} = tx;
    // The source lock already fences these managed parents. Plan their changes before
    // taking the graph lock, which also serializes edits to unrelated local groups.
    await client.query(`CREATE TEMP TABLE directory_group_changes ON COMMIT DROP AS
      WITH managed AS MATERIALIZED (
        SELECT target_id AS parent_id,data FROM directory_sync_stage WHERE run_id=$1 AND kind='group' AND target_id IS NOT NULL
      ), refs AS MATERIALIZED (
        SELECT g.parent_id,lower(entry->>'type') AS kind,entry->>'externalId' AS external_id FROM managed g
        CROSS JOIN LATERAL jsonb_array_elements(g.data->'members') entry
      ), desired AS MATERIALIZED (
        SELECT DISTINCT ref.parent_id,m.target_id AS member_id,m.kind FROM refs ref
        JOIN directory_sync_stage m USING(kind,external_id)
        WHERE m.run_id=$1 AND m.target_id IS NOT NULL
      ), existing AS (
        SELECT e.parent_id,e.child_id AS member_id,'group'::text AS kind
          FROM directory_sync_group_edges e JOIN managed g USING(parent_id)
        UNION ALL SELECT m.group_id,m.user_id,'user'
          FROM permission_group_members m JOIN managed g ON g.parent_id=m.group_id
      )
      SELECT coalesce(d.parent_id,e.parent_id) AS parent_id,coalesce(d.member_id,e.member_id) AS member_id,
        coalesce(d.kind,e.kind) AS kind,e.parent_id IS NULL AS added
      FROM desired d FULL JOIN existing e USING(parent_id,member_id,kind)
      WHERE d.parent_id IS NULL OR e.parent_id IS NULL`,[run.id]);
    const {rows} = await client.query<{parent_id:string}>('SELECT DISTINCT parent_id FROM directory_group_changes');
    if (!rows.length) return {status:'succeeded'};
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('directory-sync.group-edges'))`);
    const groups = rows.map(row=>row.parent_id);
    const affected = new Set(await affectedGroupProjects(client,groups));
    const {rows:[policy]} = await client.query<{product_access_required:boolean}>(
      'SELECT product_access_required FROM directory_policy');
    const admitted = policy?.product_access_required ? await this.admittedMembers(tx,groups) : [];
    for (const project of await this.access.projectsManagedBy(client,admitted)) affected.add(project);
    for (const {id} of await this.access.projectsWithoutManagers(client,[...affected])) affected.delete(id);
    await client.query('SAVEPOINT directory_memberships');
    try {
      await client.query(`DELETE FROM permission_group_members m USING directory_group_changes d
        WHERE d.kind='user' AND NOT d.added AND m.group_id=d.parent_id AND m.user_id=d.member_id`);
      await client.query(`DELETE FROM directory_sync_group_edges e USING directory_group_changes d
        WHERE d.kind='group' AND NOT d.added AND e.parent_id=d.parent_id AND e.child_id=d.member_id`);
      await client.query(`INSERT INTO directory_sync_group_edges(parent_id,child_id)
        SELECT parent_id,member_id FROM directory_group_changes WHERE kind='group' AND added ON CONFLICT DO NOTHING`);
      await client.query(`INSERT INTO permission_group_members(group_id,user_id)
        SELECT d.parent_id,d.member_id FROM directory_group_changes d JOIN users u ON u.id=d.member_id
        WHERE d.kind='user' AND d.added AND u.deleted_at IS NULL AND u.deletion_at IS NULL AND NOT u.sysadmin
        ON CONFLICT DO NOTHING`);
      const lost = await this.productLosses(tx,admitted);
      if (!await reserveDeactivations(client,source,lost,run.baseline!)) {
        await client.query('ROLLBACK TO SAVEPOINT directory_memberships');
        return await this.blocked(tx,run.id,lost.length);
      }
      await constrainGroupSessions(client,groups);
      await client.query(`UPDATE directory_sync_groups SET changed_at=statement_timestamp() WHERE group_id=ANY($1::uuid[])`,[groups]);
      await client.query(`UPDATE directory_sync_runs SET affected_projects=affected_projects||$2::uuid[],
        deactivated=deactivated+$3 WHERE id=$1`,[run.id,[...affected],lost.length]);
      return {status:'succeeded'};
    } catch (error) {
      if (typeof error==='object' && error && 'constraint' in error &&
          ['directory_sync_group_cycle','directory_sync_group_edges_check'].includes(String(error.constraint)))
        throw new InvalidSnapshot();
      throw error;
    }
  }

  private async blocked({client}:Transaction,runId:string,attempted:number):Promise<Outcome> {
    const {rows:[previous]} = await client.query<{deactivated:number}>('SELECT deactivated FROM directory_sync_runs WHERE id=$1',[runId]);
    return {status:'blocked',deactivated:previous!.deactivated+attempted};
  }

  private async admittedMembers({client}:Transaction,groups:string[]) {
    const {rows} = await client.query<{id:string}>(`SELECT DISTINCT u.id FROM users u
      JOIN permission_effective_group_members m ON m.user_id=u.id WHERE m.group_id=ANY($1::uuid[])
        AND u.active AND NOT u.sysadmin AND u.deleted_at IS NULL AND directory_product_allowed(u)`,[groups]);
    return rows.map(row=>row.id);
  }

  private async productLosses({client}:Transaction,ids:string[]) {
    if (!ids.length) return [];
    const {rows} = await client.query<{id:string}>(
      'SELECT id FROM users u WHERE id=ANY($1::uuid[]) AND active AND NOT directory_product_allowed(u)',[ids]);
    return rows.map(row=>row.id);
  }

  reportOrphans(tx:Transaction,projects:string[],source:string) {
    return this.records.reportOrphans(tx,projects,source);
  }
}
