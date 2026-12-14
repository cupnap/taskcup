import {Inject, Injectable} from '@nestjs/common';
import type {Actor, DomainEvent, IssueHierarchySettings, IssueHierarchyUpdate} from '@taskcup/shared';
import {ApiError, Database, wakeWorkOnCommit} from '../../core';
import {lockIssueConfiguration} from '../../core/issue-configuration';
import {hierarchyTransferRunning, lockHierarchyTypes} from '../../core/issue-hierarchy-configuration';
import type {PoolClient} from 'pg';
import {applyHierarchyMove, countInvalidHierarchyLinks, type HierarchyMove} from './hierarchy-transfer';

type Connection = Pick<PoolClient, 'query'>;
type TypeLevel = {id: string; level: string; hierarchy_level: number; retired: boolean};

@Injectable()
export class HierarchySettings {
  constructor(@Inject(Database) private readonly db: Database) {}

  async get(client: Connection = this.db.pool) {
    const {rows: [config]} = await client.query<IssueHierarchySettings>(
      `SELECT s.version,
        (SELECT jsonb_agg(jsonb_build_object('level',l.level,'name',l.name,'typeIds',coalesce(t.ids,'[]')) ORDER BY l.level)
         FROM issue_hierarchy_levels l LEFT JOIN (
           SELECT hierarchy_level,jsonb_agg(id ORDER BY position,id) ids FROM issue_type_catalogue
           WHERE retired_at IS NULL GROUP BY hierarchy_level
         ) t ON t.hierarchy_level=l.level) levels,
        (SELECT jsonb_build_object('id',j.id,'state',j.state,'total',j.total,'processed',j.processed,'errorCode',j.error_code)
         FROM issue_hierarchy_transfers j WHERE j.version IN (s.version,s.version+1) ORDER BY j.version DESC LIMIT 1) transfer
       FROM issue_hierarchy_settings s WHERE singleton`,
    );
    const {transfer, ...settings} = config!;
    return {...settings, ...(transfer && {transfer})};
  }

  change(actor: Actor, next: IssueHierarchyUpdate) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      await client.query('SELECT version FROM issue_hierarchy_settings WHERE singleton FOR UPDATE');
      const current = await this.get(client);
      if (current.transfer && current.transfer.state !== 'completed') throw hierarchyTransferRunning();
      if (current.version !== next.version)
        throw new ApiError(409, 'CONFLICT', 'The hierarchy has changed. Reload it before saving.');
      const levels = [...next.levels].sort((a,b) => a.level - b.level);
      if (levels.some(({level},index) => level !== index - 1) ||
          new Set(levels.map(({name}) => name.toLowerCase())).size !== levels.length)
        throw new ApiError(400, 'INVALID_INPUT', 'Hierarchy levels must be consecutive and have unique names');
      const {rows: types} = await client.query<TypeLevel>(
        'SELECT id,level,hierarchy_level,retired_at IS NOT NULL AS retired FROM issue_type_catalogue');
      const byId = new Map(types.map(type => [type.id,type]));
      const assignments = new Map<string, number>();
      for (const {level,typeIds} of levels) {
        for (const id of typeIds) {
          const type = byId.get(id);
          if (!type || type.retired) throw new ApiError(404, 'NOT_FOUND', 'Issue type not found');
          if (assignments.has(id) || (level === -1) !== (type.level === 'subtask'))
            throw new ApiError(400, 'INVALID_INPUT', 'Each type must belong to one compatible level');
          assignments.set(id,level);
        }
      }
      const affected = types.flatMap(type => {
        const base = type.level === 'subtask' ? -1 : type.level === 'epic' ? 1 : 0;
        const level = assignments.get(type.id) ?? (type.retired && type.hierarchy_level < levels.length - 1
          ? type.hierarchy_level : base);
        return level === type.hierarchy_level ? [] : [{id: type.id, level}];
      });
      const version = current.version+1;
      const move: HierarchyMove = {levels,affected,version};
      const event: DomainEvent = {type: 'teams.hierarchy.changed', payload: {actorId: actor.id, version}};
      if (affected.length) {
        const ids = affected.map(({id}) => id);
        await lockHierarchyTypes(client,ids,true);
        await this.assertNoTypeMigrations(client,ids);
        const {total, required} = await countInvalidHierarchyLinks(client,affected);
        if (required)
          throw new ApiError(409,'HIERARCHY_REQUIRED_PARENTS','Move subtasks to compatible parents before changing the hierarchy',{total:required});
        if (total && !next.confirm)
          throw new ApiError(409,'HIERARCHY_LINKS_IN_USE','Confirm removal of incompatible parent links',{total});
        if (total) {
          await client.query(`INSERT INTO issue_hierarchy_transfers(actor_id,version,value_ids,moves,event,total)
            VALUES($1,$2,$3,$4,$5,$6)`, [actor.id,version,ids,JSON.stringify([move]),event,total]);
          wakeWorkOnCommit(client, 'issue_hierarchy_transfers');
          return this.get(client);
        }
      }
      await applyHierarchyMove(client,move);
      tx.publish(event);
      return this.get(client);
    });
  }

  retry(id: string) {
    return this.db.transaction(async ({client}) => {
      const {rowCount} = await client.query(`UPDATE issue_hierarchy_transfers
        SET state='queued',attempts=0,ready_at=clock_timestamp(),error_code=NULL
        WHERE id=$1 AND state='failed'`, [id]);
      if (!rowCount) {
        const exists = await client.query('SELECT 1 FROM issue_hierarchy_transfers WHERE id=$1',[id]);
        if (!exists.rowCount) throw new ApiError(404,'NOT_FOUND','Hierarchy transfer not found');
        throw new ApiError(409,'CONFLICT','Only unsuccessful hierarchy transfers can be retried');
      }
      wakeWorkOnCommit(client, 'issue_hierarchy_transfers');
      return this.get(client);
    });
  }

  private async assertNoTypeMigrations(client: Connection, affected: string[]) {
    const {rowCount: busy} = await client.query(
      `SELECT 1 FROM issue_config_migrations m JOIN issue_types t ON t.id=ANY(m.value_ids)
       WHERE m.state<>'completed' AND cardinality(m.type_project_ids)>0 AND t.catalogue_id=ANY($1::uuid[]) LIMIT 1`,
      [affected]);
    if (busy) throw new ApiError(409, 'ISSUE_CONFIG_MIGRATING', 'Issue types are being replaced');
  }
}
