import type {PlanDependency} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {backfillReady, type Database} from '../../core';
import {readPageCursor} from '../../core/pagination';
import {dependencyProjects} from './dependency-index';
import {planShape} from './work-shape';
import {readByProject, scopedLinks} from './work-sql';
import {candidateScan, type WorkScope} from './work-visibility';

export type DependencyLink = Pick<PlanDependency,'id'|'fromId'|'toId'>;
export const dependencySort = {keys:[],id:{column:'id'}} as const;

export async function dependencyPageSource(
  db:Database,client:PoolClient,scope:WorkScope,page:{limit:number;cursor?:string},context:string,
) {
  const columns = 'l.id,l.source_id AS "fromId",l.target_id AS "toId"';
  const projects = scope.directProjects;
  if (projects?.size && backfillReady(dependencyProjects)) {
    const sampleSize = 2*page.limit;
    const candidates = candidateScan(scope);
    const {rows} = await client.query<{id:string}>(
      `SELECT id FROM (${candidates.sql}) visible LIMIT ${sampleSize+1}`,[...candidates.values],
    );
    if (rows.length <= sampleSize) {
      // A complete, small endpoint set drives indexed link lookups. A
      // page can be empty even in a project with a large dependency graph.
      const ids = rows.map(({id}) => id);
      return {
        sql:`SELECT ${columns} FROM unnest($1::uuid[]) source(id)
          CROSS JOIN LATERAL (
            SELECT id,source_id,target_id FROM issue_links
            WHERE kind='blocks' AND source_id=source.id AND target_id=ANY($1::uuid[]) OFFSET 0
          ) l`,
        values:[ids],useSetJoins:false,
      };
    }
    const endpoints = scope.endpointLookup?.() ?? scope;
    const values = [...endpoints.values];
    const [after] = page.cursor
      ? await readPageCursor<DependencyLink>(db,context,dependencySort,page.cursor,client) : [];
    const boundary = after === undefined || after === null ? '' : 'AND l.id>$' + values.push(after);
    const limit = '$' + values.push(page.limit+1);
    const projectIds = '$' + values.push([...projects]);
    const visible = `visible_endpoints AS NOT MATERIALIZED (SELECT id FROM (${endpoints.sql}) scoped)`;
    // Try a bounded prefix in dependency order, so dense pages still seek
    // directly to the cursor. An incomplete prefix switches to indexed
    // edges of visible endpoints instead of scanning the remaining graph.
    const windowSize = (scope.mayHideEndpoints ? 4 : 2)*(page.limit+1);
    const cap = '$' + values.push(windowSize);
    // An ordered project range stops at the limit. A bitmap scan followed
    // by a sort would visit the whole range when the estimates are stale.
    await client.query('SET LOCAL enable_sort=off');
    const {rows:[window]} = await client.query<{size:number;items:DependencyLink[]}>(
      `WITH ${visible}, ordered AS MATERIALIZED (
         SELECT links.* FROM unnest(${projectIds}::uuid[]) p(id)
         CROSS JOIN LATERAL (
           SELECT ${columns} FROM issue_links l
           WHERE l.kind='blocks' AND l.plan_source_project_id=p.id ${boundary}
           ORDER BY l.id LIMIT ${cap}
         ) links ORDER BY id LIMIT ${cap}
       )
       SELECT count(*)::int AS size,(SELECT coalesce(jsonb_agg(page),'[]'::jsonb) FROM (
         SELECT l.* FROM ordered l
         WHERE EXISTS (SELECT FROM visible_endpoints WHERE id=l."fromId" OFFSET 0)
           AND EXISTS (SELECT FROM visible_endpoints WHERE id=l."toId" OFFSET 0)
         ORDER BY l.id LIMIT ${limit}
       ) page) AS items FROM ordered`,values,
    );
    await client.query('SET LOCAL enable_sort=DEFAULT');
    if (window!.size < windowSize || window!.items.length > page.limit) return {
      sql:'SELECT * FROM jsonb_to_recordset($1::jsonb) AS links(id uuid,"fromId" uuid,"toId" uuid)',
      values:[JSON.stringify(window!.items)],useSetJoins:false,
    };
    const candidateValues = [...candidates.values];
    const candidateAfter = after ? '$' + candidateValues.push(after) : undefined;
    // Join targets as a set even when stale estimates make the endpoint
    // CTE look small. The source lookup stays indexed through LATERAL.
    return {
      sql:`WITH visible_endpoints AS MATERIALIZED (SELECT id FROM (${candidates.sql}) scoped)
        SELECT ${columns} ${scopedLinks('issues',candidateAfter)}`,
      values:candidateValues,useSetJoins:true,
    };
  }
  const {links,held,largeProjectScope} = await planShape(client,scope);
  const endpoints = readByProject(scope,projects);
  return {
    sql:`WITH visible_endpoints AS ${held || links === 'set' ? 'MATERIALIZED' : 'NOT MATERIALIZED'} (
        SELECT id FROM (${endpoints.sql}) scoped
      ) SELECT ${columns} ${scopedLinks(links)}`,
    values:endpoints.values,useSetJoins:links === 'set' || (largeProjectScope && links === 'issues'),
  };
}
