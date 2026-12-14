import type { Actor, DashboardFavoriteCount } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { AccessService } from '../../core';
import { bindQueryScope, type QueryService, type SavedFilters } from '../query';

type Prepare = Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
const limit = 1000;

export function favoriteFilterScope(filters: SavedFilters, actor: Actor) {
  const readable = filters.readable(actor);
  const project = '$' + readable.values.push(actor.readProjectId ?? null);
  return {
    sql: `SELECT id,name,q,share FROM (${readable.sql}) f WHERE favorite AND (
      ${project}::text IS NULL OR share->>'kind'<>'public' OR share->>'id' IS NULL OR share->>'id'=${project}
    )`,
    values: readable.values,
  };
}

export async function countFavoriteFilter(
  client: PoolClient, access: AccessService, filters: SavedFilters, prepare: Prepare, actor: Actor, filterId: string,
): Promise<DashboardFavoriteCount | undefined> {
  const favorite = favoriteFilterScope(filters, actor);
  const id = '$' + favorite.values.push(filterId);
  const {rows: [filter]} = await client.query<{q: string; projectId: string | null}>(
    `SELECT q,CASE WHEN share->>'kind'='public' THEN share->>'id' END AS "projectId"
     FROM (${favorite.sql}) favorites WHERE id=${id}`, favorite.values,
  );
  if (!filter) return undefined;
  const reader = filter.projectId ? {...actor, readProjectId: filter.projectId} : actor;
  const plan = await prepare(filter.q, reader);
  const values = [...plan.values];
  const projects = plan.selectProjects(access.accessibleProjects(reader, 'project.view', 'read'));
  const scope = bindQueryScope(projects, value => '$' + values.push(value));
  // One extra visible match distinguishes an exact 1000 from a capped count.
  const {rows: [result]} = await client.query<{count: number; projectIds: string[]}>(
    `SELECT count,ARRAY(${scope}) AS "projectIds" FROM (${plan.countUpToSql(limit + 1)}) matches`, values,
  );
  return {count: result!.count > limit ? '1000+' : result!.count, projectIds: result!.projectIds};
}
