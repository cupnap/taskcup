import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Page } from '@taskcup/shared';
import type { PoolClient, QueryResultRow } from 'pg';
import type { Database } from './database';
import { ApiError } from './errors';

export type SortKey<T> = {
  column: keyof T & string;
  direction?: 'asc' | 'desc';
  nulls?: 'first' | 'last';
  nonNull?: true;
};
type PageSort<T> = { keys: readonly SortKey<T>[]; id: SortKey<T> };
type PageInput = { limit: number; cursor?: string };
type PageColumn = {
  column: string;
  sql: string;
  direction: 'asc' | 'desc';
  nulls: 'first' | 'last';
  nonNull?: true;
};

function sortColumns<T>(keys: readonly SortKey<T>[]): PageColumn[] {
  return keys.map(({
    column,
    direction = 'asc',
    nulls = direction === 'asc' ? 'last' : 'first',
    nonNull,
  }) => ({
    column,
    sql: 'q."' + column.replaceAll('"', '""') + '"',
    direction,
    nulls,
    nonNull,
  }));
}

const ordering = (column: PageColumn) =>
  `${column.sql} ${column.direction} NULLS ${column.nulls}`;

function cursorContext(source: string, columns: readonly PageColumn[]) {
  return JSON.stringify([source, columns.map(ordering).join(',')]);
}

const signingKeys = new WeakMap<Pick<Database,'pool'>, Promise<string>>();
export function clusterSigningKey(db: Pick<Database,'pool'>, connection: Pick<PoolClient, 'query'> = db.pool) {
  let pending = signingKeys.get(db);
  if (!pending) {
    pending = connection
      .query<{ secret: string }>(
        'SELECT secret FROM pagination_key WHERE singleton',
      )
      .then(({ rows }) => rows[0]!.secret)
      .catch((error: unknown) => {
        signingKeys.delete(db);
        throw error;
      });
    signingKeys.set(db, pending);
  }
  return pending;
}

function signature(key: string, order: string, data: string) {
  return createHmac('sha256', key)
    .update(order)
    .update('\0')
    .update(data)
    .digest('base64url');
}

async function encode(db: Database, connection: Pick<PoolClient, 'query'>, context: string, tuple: readonly (string | null)[],
  fallback?: CursorFallback,
) {
  const boundary = fallback?.boundary;
  const typedRevision = boundary?.revision?.(tuple);
  if (boundary && typedRevision !== undefined) context = boundary.context;
  const revision = typedRevision ?? fallback?.revision;
  const data = Buffer.from(JSON.stringify(revision === undefined ? tuple : {tuple, revision})).toString('base64url');
  return data + '.' + signature(await clusterSigningKey(db, connection), context, data);
}

// Sign the last row from a separately batched first page for use with queryPage.
export function signPageCursor<T>(
  db: Database, source: string, sort: PageSort<T>, tuple: readonly (string | null)[],
  connection: Pick<PoolClient, 'query'>,
) {
  return encode(db, connection, cursorContext(source, sortColumns([...sort.keys, sort.id])), tuple);
}

type CursorFallback = {
  compatible?: () => Iterable<string>;
  expired?: () => Iterable<string>;
  revision?: string;
  restart?: () => Error;
  boundary?: {
    context: string;
    revision?: (tuple: readonly (string | null)[]) => string;
    acceptsLegacy?: (tuple: readonly (string | null)[]) => boolean;
  };
};

function decode(
  cursor: string,
  key: string,
  order: string,
  size: number,
  legacySize?: number,
  fallback?: CursorFallback,
): (string | null)[] {
  let expired = false;
  try {
    const [data, mac, extra] = cursor.split('.');
    if (!data || !mac || mac.length !== 43 || extra !== undefined) throw Error();
    const bytes = Buffer.from(mac);
    const matches = (context: string) => {
      const expected = Buffer.from(signature(key, context, data));
      return bytes.length === expected.length && timingSafeEqual(bytes, expected);
    };
    const matchesAny = (contexts: Iterable<string> = []) => {
      for (const context of contexts) if (matches(context)) return true;
      return false;
    };
    const boundary = fallback?.boundary;
    const typed = boundary && matches(boundary.context);
    if (!typed && !matches(order) && !matchesAny(fallback?.compatible?.())) {
      expired = matchesAny(fallback?.expired?.());
      if (!expired) throw Error();
    }
    const payload: unknown = JSON.parse(
      Buffer.from(data, 'base64url').toString('utf8'),
    );
    let values = payload;
    let revision: string | undefined;
    if (payload && typeof payload === 'object' && 'tuple' in payload && 'revision' in payload) {
      if (typeof payload.revision !== 'string') throw Error();
      revision = payload.revision;
      values = payload.tuple;
    }
    if (!Array.isArray(values) || !values.every((v) => v === null || typeof v === 'string')) throw Error();
    if (typed) {
      expired = values.length !== size || revision === undefined || revision !== boundary?.revision?.(values);
    } else {
      if (values.length !== size && values.length !== legacySize) throw Error();
      expired ||= revision !== undefined && revision !== fallback?.revision;
      expired ||= boundary?.acceptsLegacy?.(values) === false;
    }
    if (!expired) return values;
  } catch {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid page cursor');
  }
  throw fallback?.restart?.() ?? new ApiError(400, 'INVALID_INPUT', 'Invalid page cursor');
}

export async function sealPageCursor(db:Database, context:string, values:(string|null)[], connection:Pick<PoolClient,'query'> = db.pool) {
  const data = Buffer.from(JSON.stringify(values)).toString('base64url');
  return data + '.' + signature(await clusterSigningKey(db,connection),context,data);
}

export async function openPageCursor(db:Database, context:string, cursor:string, size:number, legacySize?:number, connection:Pick<PoolClient,'query'> = db.pool) {
  return decode(cursor,await clusterSigningKey(db,connection),context,size,legacySize);
}

export async function readPageCursor<T>(
  db: Database, source: string, sort: PageSort<T>, cursor: string,
  connection: Pick<PoolClient, 'query'> = db.pool,
) {
  const columns = sortColumns([...sort.keys,sort.id]);
  return decode(cursor, await clusterSigningKey(db, connection), cursorContext(source, columns), columns.length);
}

function encodeTuple(key: string, context: string, tuple: readonly (string | null)[]) {
  const data = Buffer.from(JSON.stringify(tuple)).toString('base64url');
  return data + '.' + signature(key,context,data);
}

// PostgreSQL compares the original column types, preserving collation and
// numeric and timestamp precision. Append the unique ID to break every tie.
export async function queryPage<T extends QueryResultRow>(
  db: Database,
  source: {
    values?: readonly unknown[]; with?: string;
    cursorContext?: string; constantSortColumns?: readonly string[]; tupleSeek?: boolean;
    cursorFallback?: CursorFallback;
    fixedSortPrefix?: readonly SortKey<T>[];
    // Fetch at most one page per independent partition before merging the keys.
    // The row query can refer to the current partition through page_partition.
    partitions?: {
      sql: string; constantSortColumns?: readonly string[];
      // Reuse each partition's matches for its local page and exact total.
      countBy?: readonly string[];
    };
    // One output row per page key. The lateral query can read the selected key as q.
    expand?: string;
    // All sort columns are non-null and have the same direction.
    tupleCursor?: boolean;
    legacyCursorSuffix?: 2;
    legacyCursorKeys?: readonly SortKey<T>[];
    legacySkip?: number;
    // A non-null column can scan the index's NULL order while retaining its signed order.
    physicalNulls?: Readonly<Record<string, 'first' | 'last'>>;
  } & (
    {sql: string | readonly string[]; partitioned?: never} |
    {sql?: never; cursorContext: string; partitioned: (window: {where:string;order:string;limit:string}) => string}
  ),
  page: { limit: number; cursor?: string; count?: boolean },
  sort: PageSort<T>,
  connection: Pick<PoolClient, 'query'> = db.pool,
): Promise<Page<T> & {total?: number}> {
  const columns = sortColumns([...sort.keys, sort.id]);
  const scanColumns = [
    ...sortColumns(source.fixedSortPrefix ?? []),
    ...columns.filter(k => !source.constantSortColumns?.includes(k.column))
      .map(k => ({...k, nulls: source.physicalNulls?.[k.column] ?? k.nulls})),
  ];
  const scanOrder = scanColumns.map(ordering).join(',');
  const partitionOrder = scanColumns.filter(k => !source.partitions?.constantSortColumns?.includes(k.column)).map(ordering).join(',');
  const context = cursorContext(source.cursorContext ?? ((source.with ?? '') + source.sql), columns);
  const values = [...(source.values ?? [])];
  let where = '';
  if (page.cursor) {
    const fallback = source.cursorFallback;
    function* contexts(sources: Iterable<string> = []) {
      for (const value of sources) {
        yield cursorContext(value, columns);
        if (source.legacyCursorKeys) yield cursorContext(value, sortColumns([...source.legacyCursorKeys,sort.id]));
      }
    }
    const tuple = decode(
      page.cursor,
      await clusterSigningKey(db, connection),
      context,
      columns.length,
      source.legacyCursorSuffix && columns.length + source.legacyCursorSuffix,
      fallback && {...fallback, compatible: () => contexts(fallback.compatible?.()), expired: () => contexts(fallback.expired?.())},
    ).slice(0, columns.length);
    const direction = columns[0]!.direction;
    const sameDirection = columns.every(k => k.direction === direction);
    if (tuple.every(value => value !== null) && sameDirection &&
      (source.tupleCursor || source.tupleSeek && columns.every(k => k.nulls === 'first'))) {
      // A row comparison gives PostgreSQL a single composite index starting point.
      const params = tuple.map(value => '$' + values.push(value));
      where = ` WHERE (${columns.map(k => k.sql).join(',')}) ${direction === 'asc' ? '>' : '<'} (${params.join(',')})`;
    } else {
      const alternatives: string[] = [];
      const prefix: string[] = [];
      for (const [i, { sql, direction, nulls, nonNull }] of columns.entries()) {
        const value = tuple[i];
        if (value === null) {
          if (nulls === 'first')
            alternatives.push([...prefix, sql + ' IS NOT NULL'].join(' AND '));
          prefix.push(sql + ' IS NULL');
        } else {
          const param = '$' + values.push(value);
          const cmp = sql + (direction === 'asc' ? ' > ' : ' < ') + param;
          alternatives.push(
            [
              ...prefix,
              nulls === 'last' && !nonNull ? '(' + cmp + ' OR ' + sql + ' IS NULL)' : cmp,
            ].join(' AND '),
          );
          prefix.push(sql + ' = ' + param);
        }
      }
      where = ' WHERE ' + (alternatives.join(' OR ') || 'FALSE');
    }
  }
  const limit = '$' + values.push(page.limit + (source.legacySkip ?? 0) + 1);
  const tuple = columns.map((k) => k.sql + '::text').join(',');
  let withClause = source.with ?? '';
  let select = source.expand ? 'expanded.*' : 'q.*';
  const slice = (rows: string) => `SELECT q.* FROM ${rows} q${where} ORDER BY ${partitionOrder} LIMIT ${limit}`;
  const sourceSql = typeof source.sql === 'string' ? source.sql : source.sql?.join(' UNION ALL ');
  const unpartitioned = typeof source.sql === 'string' ? slice('(' + source.sql + ')')
    : source.sql && slice('(' + source.sql.map(sql => '(' + slice('(' + sql + ')') + ')').join(' UNION ALL ') + ')');
  let candidates = source.partitioned
    ? `SELECT q.* FROM (${source.partitioned({where,order:scanOrder,limit})}) q ORDER BY ${scanOrder} LIMIT ${limit}`
    : source.partitions ? `SELECT q.* FROM (${source.partitions.sql}) page_partition
       CROSS JOIN LATERAL (${slice('(' + source.sql + ')')}) q ORDER BY ${scanOrder} LIMIT ${limit}`
    : unpartitioned;
  // A single branch can otherwise be flattened into a join that rescans the source for each key.
  let expand = source.expand ? ` CROSS JOIN LATERAL (${source.expand} LIMIT 1) expanded` : '';
  if (source.partitions?.countBy?.length) {
    const partitionKeys = source.partitions.countBy.map((key, index) => ({
      source: 'page_partition."' + key.replaceAll('"', '""') + '"', alias: '__taskcup_partition_' + index,
    }));
    withClause = (withClause ? withClause.trimEnd() + ', ' : 'WITH ') + `query_partition_pages AS MATERIALIZED (
      SELECT q.*,${partitionKeys.map(({source, alias}) => source + ' AS ' + alias).join(',')}
      FROM (${source.partitions.sql}) page_partition
      CROSS JOIN LATERAL (
        WITH matched AS MATERIALIZED (${sourceSql})
        SELECT q.*, totals.partition_matches FROM (SELECT count(*) AS partition_matches FROM matched) totals
        LEFT JOIN LATERAL (${slice('matched')}) q ON TRUE
      ) q
    ) `;
    const projected = columns.map(column => column.sql).join(',');
    candidates = `SELECT ${projected} FROM query_partition_pages q WHERE q."${sort.id.column.replaceAll('"', '""')}" IS NOT NULL
      ORDER BY ${scanOrder} LIMIT ${limit}`;
    expand = ` CROSS JOIN (SELECT coalesce(sum(partition_matches),0)::int AS matched FROM (
      SELECT DISTINCT ${partitionKeys.map(({alias}) => alias).join(',')},partition_matches FROM query_partition_pages
    ) partitions) totals`;
    select = 'q.*,totals.matched';
  }
  if (source.legacySkip) {
    // The superseded cursor carried a position, so read one ordered prefix and
    // discard its earlier rows inside SQL. The next cursor is an ordinary keyset.
    const start = '$' + values.push(source.legacySkip);
    candidates = `SELECT * FROM (
      SELECT prefix.*, row_number() OVER () AS "__taskcup_position" FROM (${candidates}) prefix
    ) numbered WHERE "__taskcup_position" > ${start}::bigint`;
  }
  const { rows } = await connection.query<
    T & { __taskcup_cursor?: (string | null)[] }
  >(
    withClause + `SELECT ${select}, ARRAY[${tuple}] AS __taskcup_cursor
     FROM (${candidates}) q${expand} ORDER BY ${scanOrder}`,
    values,
  );
  const visible = rows.slice(0, page.limit);
  const nextCursor = rows.length > page.limit
    ? await encode(db, connection, context, visible.at(-1)!.__taskcup_cursor!, source.cursorFallback)
    : null;
  for (const item of visible) {
    delete item.__taskcup_cursor;
    delete item.__taskcup_position;
  }
  const total = page.count && sourceSql !== undefined
    ? (!page.cursor && !source.legacySkip && !nextCursor ? visible.length :
      (await connection.query<{total:number}>(
        (source.with ?? '') + `SELECT count(*)::int AS total FROM (${sourceSql}) matched`,[...(source.values ?? [])],
      )).rows[0]!.total)
    : undefined;
  return {items:visible,nextCursor,...(total !== undefined && {total})};
}

export type RelatedPageInput = PageInput & {parentId:string|null; cursorContext:string};

// Read many independent, index-backed keyset pages with one round trip. The
// source is correlated on requested.parent_id and may share authorization CTEs.
export async function queryRelatedPages<T extends QueryResultRow>(
  db:Database,
  source:{sql:string; values:readonly unknown[]; ctes:readonly string[]},
  pages:readonly RelatedPageInput[],
  sort:PageSort<T>,
  columnTypes:readonly ('uuid'|'integer'|'text'|'timestamptz')[],
):Promise<Page<T>[]> {
  const columns = sortColumns([...sort.keys,sort.id]);
  const order = columns.map(ordering).join(',');
  const contexts = pages.map(page=>cursorContext(page.cursorContext,columns));
  let key = pages.some(page=>page.cursor) ? await clusterSigningKey(db) : undefined;
  const requested = pages.map(({parentId,limit,cursor},index)=>({
    index,parent_id:parentId,page_size:limit+1,after:!!cursor,
    positions:cursor ? decode(cursor,key!,contexts[index]!,columns.length) : [],
  }));
  const values = [...source.values,JSON.stringify(requested)];
  const prefixes:string[] = [];
  const alternatives = columns.map(({sql,direction,nulls},index)=>{
    const bound = `(requested.positions[${index+1}])::${columnTypes[index]}`;
    const compare = sql + (direction==='asc' ? ' > ' : ' < ') + bound;
    const after = nulls==='first' ? `(${compare} OR (${bound} IS NULL AND ${sql} IS NOT NULL))`
      : `(${compare} OR (${bound} IS NOT NULL AND ${sql} IS NULL))`;
    const predicate = [...prefixes,after].join(' AND ');
    prefixes.push(sql + ' IS NOT DISTINCT FROM ' + bound);
    return '(' + predicate + ')';
  });
  const ctes = [...source.ctes,`requested AS (
    SELECT * FROM jsonb_to_recordset($${values.length}::jsonb)
      AS r(index integer,parent_id uuid,page_size integer,after boolean,positions text[])
  )`];
  const {rows} = await db.pool.query<T & {__page:number;__cursor:(string|null)[]}>(`
    WITH ${ctes.join(',')}
    SELECT q.*,requested.index AS __page,ARRAY[${columns.map(column=>column.sql+'::text').join(',')}] AS __cursor
    FROM requested CROSS JOIN LATERAL (
      SELECT q.* FROM (${source.sql}) q
      WHERE NOT requested.after OR ${alternatives.join(' OR ')}
      ORDER BY ${order} LIMIT requested.page_size
    ) q ORDER BY requested.index,${order}`,values);
  const groups = pages.map(()=>[] as typeof rows);
  for (const row of rows) groups[row.__page]!.push(row);
  if (groups.some((group,index)=>group.length>pages[index]!.limit)) key ??= await clusterSigningKey(db);
  return groups.map((group,index)=>{
    const limit = pages[index]!.limit;
    const items = group.slice(0,limit);
    const nextCursor = group.length>limit ? encodeTuple(key!,contexts[index]!,items.at(-1)!.__cursor) : null;
    return {items:items.map(({__page:_,__cursor:__,...item})=>item as unknown as T),nextCursor};
  });
}

export const byName = {
  keys: [{ column: 'name' }],
  id: { column: 'id' },
} as const;
