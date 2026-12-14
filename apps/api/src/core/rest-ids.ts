import {taskcupPipeline, taskcupUnion,taskcupNumber,idSchema} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {notFound,parse} from './errors';

type Connection = Pick<PoolClient,'query'>;
export const restNumericIdResources = [
  'projects','boards','board_sprints','project_components','release_versions',
  'issues','issue_comments','worklog_entries','issue_links',
] as const;
type Resource = typeof restNumericIdResources[number];

export function restNumericIdBackfillName(resource:Resource) {
  return 'rest.numeric_ids.' + resource;
}

export const restId = z.string().regex(/^[1-9][0-9]{0,14}$/);
const restNumber = taskcupPipeline(taskcupNumber().int().positive().max(999_999_999_999_999).transform(String));
export const restEntityRef = taskcupUnion([idSchema.toLowerCase(),restId,restNumber]);

export async function resolveRestIds(client:Connection,resource:Resource,refs:readonly string[]):Promise<readonly (string|null)[]> {
  const numeric = [...new Set(refs.filter(ref=>restId.safeParse(ref).success))];
  if (!numeric.length) return refs;
  const {rows} = await client.query<{id:string;external:string}>(
    'SELECT id,rest_id::text AS external FROM ' + resource + ' WHERE rest_id=ANY($1::bigint[])',[numeric],
  );
  const byExternal = new Map(rows.map(({id,external})=>[external,id]));
  return refs.map(ref=>restId.safeParse(ref).success ? byExternal.get(ref) ?? null : ref);
}

export async function restInternalId(client:Connection,resource:Resource,raw:unknown) {
  const ref = parse(restEntityRef,raw);
  const [id] = await resolveRestIds(client,resource,[ref]);
  if (!id) throw notFound();
  return id;
}

export async function restExternalIds(client:Connection,resource:Resource,ids:readonly string[]) {
  if (!ids.length) return new Map<string,string>();
  type Row = {id:string;external:string|null};
  const select = (ids:readonly string[]) => client.query<Row>(
    'SELECT id,rest_id::text AS external FROM ' + resource + ' WHERE id=ANY($1::uuid[])',[ids],
  );
  const {rows} = await select([...new Set(ids)]);
  const mapped = new Map<string,string>();
  const pending = rows.flatMap(({id,external})=>{
    if (external===null) return [id];
    mapped.set(id,external);
    return [];
  });
  if (!pending.length) return mapped;
  // Only callers that already applied resource visibility can allocate IDs.
  // Lock rows in the same order as the background cursor, and skip rows it
  // or another request assigned while this statement was waiting.
  const assigned = await client.query<{id:string;external:string}>(`
    WITH pending AS MATERIALIZED (
      SELECT id FROM ${resource} WHERE id=ANY($1::uuid[]) AND rest_id IS NULL ORDER BY id FOR NO KEY UPDATE
    )
    UPDATE ${resource} r SET rest_id=DEFAULT FROM pending p WHERE r.id=p.id RETURNING r.id,r.rest_id::text AS external
  `,[pending]);
  for (const {id,external} of assigned.rows) mapped.set(id,external);
  const remaining = pending.filter(id=>!mapped.has(id));
  if (remaining.length) {
    // READ COMMITTED sees the concurrent winner in a new statement.
    // REPEATABLE READ instead raises a serialization conflict and retries the transaction.
    const {rows} = await select(remaining);
    for (const {id,external} of rows) if (external!==null) mapped.set(id,external);
  }
  return mapped;
}

export async function resolveProjectRestIds(client:Connection,resource:'project_components'|'release_versions',
  projectId:string,refs:readonly string[]) {
  if (!refs.length) return new Map<string,string>();
  const internal = refs.filter(ref=>idSchema.safeParse(ref).success);
  const external = refs.filter(ref=>restId.safeParse(ref).success);
  const {rows} = await client.query<{id:string;external:string}>(
    'SELECT id,rest_id::text AS external FROM '+resource+' WHERE project_id=$1 AND (id=ANY($2::uuid[]) OR rest_id=ANY($3::bigint[]))',
    [projectId,internal,external],
  );
  const names = new Map(rows.flatMap(({id,external})=>[[id,id],[external,id]]));
  if (refs.some(ref=>!names.has(ref))) throw notFound();
  return names;
}
