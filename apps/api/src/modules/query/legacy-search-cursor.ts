import type {CompiledSort} from './compiler-sort';
import type { Actor } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { ApiError, Database } from '../../core';
import type {searchCursor} from './search-cursor';
import { readPageCursor } from '../../core/pagination';

const prefix = 's1_';
const sort = {keys: [{column: 'position'}], id: {column: 'snapshot'}} as const;

function isLegacySearchCursor(cursor?: string): cursor is string {
  return cursor?.startsWith(prefix) ?? false;
}

async function legacySearchPosition(
  db: Database, client: PoolClient, cursor: string, q: string, reader: Actor, countedPage: boolean,
) {
  const context = JSON.stringify(['tql-snapshot', q, reader.id, reader.sessionId, reader.token?.id,
    reader.readProjectId, reader.anonymous, reader.guest, reader.token?.pluginProjectIds, countedPage]);
  const [offset] = await readPageCursor(db, context, sort, cursor.slice(prefix.length), client);
  const position = Number(offset);
  if (!Number.isSafeInteger(position) || position < 1)
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid page cursor');
  return position;
}

export async function compatibilityPage<T extends {cursor?:string;q:string}>(db: Database, client: PoolClient,
  reader: Actor, page:T, counted:boolean,
) {
  if (!isLegacySearchCursor(page.cursor)) return page as T & {legacySkip?:number};
  const legacySkip = await legacySearchPosition(db,client,page.cursor,page.q,reader,counted);
  return {...page,cursor:undefined,legacySkip};
}

export function withLegacySearchContexts(cursor:ReturnType<typeof searchCursor>,
  plan:{usesTextIndex:boolean;sql:string;pageSql?:string;cursorContext?:string},
  legacyHeapContext?:()=>string|undefined,
) {
  const previous = cursor.cursorFallback.compatible;
  cursor.cursorFallback.compatible = function* () {
    yield* previous();
    if (!plan.usesTextIndex && legacyHeapContext) {
      yield plan.pageSql ?? plan.sql;
      if (plan.cursorContext) yield plan.cursorContext;
      const heap = legacyHeapContext();
      if (heap) yield heap;
    }
  };
  return cursor;
}

export function compatibleUpdatedSort({sort,order}:CompiledSort) {
  return sort.some(({expression}) => expression === 'i.updated_at')
    ? order.map((key,index) => sort[index]?.expression === 'i.updated_at' ? {
      ...key, nulls: key.direction === 'desc' ? 'first' as const : 'last' as const,
    } : key) : undefined;
}
