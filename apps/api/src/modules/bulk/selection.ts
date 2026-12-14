import {Inject, Injectable} from '@nestjs/common';
import {idSchema, type Actor, type BulkSelection, type BulkSelectionPreview} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, visibleIssues} from '../../core';
import {issueKeyParts} from '../issues';
import {QueryService, SavedFilters} from '../query';

export type BulkTarget = {id: string; projectId: string};

@Injectable()
export class BulkSelections {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryService) private readonly query: QueryService,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  resolve(actor: Actor, selection: BulkSelection, signal?: AbortSignal): Promise<(BulkTarget | null)[]> {
    if ('issues' in selection) return this.references(actor,[...new Set(selection.issues)]);
    return this.query.matchSnapshot(actor, async (client, prepare) => {
      const plan = await prepare(selection.tql);
      const matches = plan.selectMatches('i.id,i.project_id AS "projectId"');
      const {rows} = await client.query<BulkTarget>(`SELECT * FROM (${matches}) matches LIMIT 1001`, [...plan.values]);
      if (rows.length > 1000) throw new ApiError(400,'BULK_LIMIT','Select at most 1000 work items');
      return rows;
    },signal,this.filters.reader(actor,selection.filterId));
  }

  async preview(actor: Actor, selection: BulkSelection, signal?: AbortSignal): Promise<BulkSelectionPreview> {
    const selected = (await this.resolve(actor,selection,signal)).flatMap(target => target ? [target.id] : []);
    if (!selected.length) return {items:[],canSuppress:false};
    const ids = [...new Set(selected)];
    const scope = this.selectedWithSilence(actor,ids,'i.id,i.number,i.title,i.type_id,i.status_id');
    type PreviewRow = BulkSelectionPreview['items'][number] & {canSuppress:boolean};
    const {rows} = await this.db.pool.query<PreviewRow>(
      `${scope.sql}
       SELECT i.id,p.key || '-' || i.number AS key,i.title,i.project_id AS "projectId",
         i.type_id AS "typeId",i.status_id AS "statusId",silence.allowed AS "canSuppress"
       FROM selected i JOIN projects p ON p.id=i.project_id CROSS JOIN silence`,scope.values,
    );
    const byId = new Map(rows.map(({canSuppress:_canSuppress,...row}) => [row.id,row]));
    const items = ids.flatMap(id => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    return {items,canSuppress:rows[0]?.canSuppress ?? false};
  }

  async canSilenceIssues(
    actor: Actor, ids: string[], client: Pick<PoolClient,'query'> = this.db.pool,
  ) {
    if (!ids.length) return true;
    const {sql,values} = this.selectedWithSilence(actor,ids);
    const {rows:[result]} = await client.query<{allowed:boolean}>(`${sql} SELECT allowed FROM silence`,values);
    return Boolean(result?.allowed);
  }

  private selectedWithSilence(actor:Actor, ids:string[], columns?:string) {
    const visible = visibleIssues(this.access,actor);
    const grant = this.access.issueReadGrantScope(actor,'bulk.silent');
    const shifted = grant.sql.replace(/\$(\d+)/g,(_,index:string) => '$'+(visible.values.length+Number(index)));
    const values = [...visible.values,...grant.values];
    const selection = '$'+values.push(ids);
    const user = '$'+values.push(actor.id);
    const sql = `WITH selected AS MATERIALIZED (
      SELECT i.project_id,i.author_id,i.assignee_id${columns ? ','+columns : ''} FROM (${visible.sql}) i
      WHERE i.id=ANY(${selection}::uuid[])
    ), grants AS MATERIALIZED (
      SELECT g.* FROM (${shifted}) g WHERE g.id IN (SELECT project_id FROM selected)
    ), silence AS (
      SELECT NOT EXISTS (
        SELECT FROM selected i JOIN projects p ON p.id=i.project_id LEFT JOIN grants g ON g.id=i.project_id
        WHERE p.archived OR (g.general OR (g.author AND i.author_id=${user})
          OR (g.assignee AND i.assignee_id=${user})) IS NOT TRUE
      ) AS allowed
    )`;
    return {sql,values};
  }

  async references(
    actor: Actor, references: readonly (string|null)[], client: Pick<PoolClient,'query'> = this.db.pool, includeArchived = false,
  ): Promise<(BulkTarget | null)[]> {
    const visible = visibleIssues(this.access,actor,includeArchived);
    const requested = references.map((reference,index) => {
      if (reference === null) return {index};
      if (idSchema.safeParse(reference).success) return {index,id:reference};
      const [key,number] = issueKeyParts(reference);
      return {index,key,number};
    });
    const {rows:[result]} = await client.query<{ids:(string|null)[];projects:Record<string,string>|null}>(
      `WITH wanted AS MATERIALIZED (
        SELECT input.index,coalesce(input.id,current.id,alias.issue_id) AS id
        FROM jsonb_to_recordset($${visible.values.length+1}::jsonb) input(index int,id uuid,key text,number int)
        LEFT JOIN projects p ON p.key=input.key
        LEFT JOIN LATERAL (SELECT id FROM issues WHERE project_id=p.id AND number=input.number AND deleted_at IS NULL LIMIT 1) current ON true
        LEFT JOIN issue_ops_key_aliases alias ON alias.project_id=p.id AND alias.number=input.number
      )
      SELECT ARRAY(SELECT id FROM wanted ORDER BY index) AS ids,
        (SELECT jsonb_object_agg(i.id,i.project_id) FROM (${visible.sql}) i
         WHERE i.deleted_at IS NULL AND i.id=ANY(ARRAY(SELECT id FROM wanted))) AS projects`,
      [...visible.values,JSON.stringify(requested)],
    );
    // Reattach rows by ID without a nested-loop join against a stale visibility estimate.
    const {ids,projects} = result!;
    return ids.map(id => {
      const projectId = id && projects?.[id];
      return id && projectId ? {id,projectId} : null;
    });
  }
}
