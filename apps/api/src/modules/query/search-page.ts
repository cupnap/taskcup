import type {QueryIssue} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {Database} from '../../core/database';
import {queryPage} from '../../core/pagination';
import {issuesPerSortPartition, type compileTql} from './compiler';
import type {searchCursor} from './search-cursor';

type Plan = ReturnType<typeof compileTql> & Partial<ReturnType<typeof searchCursor>>;

const preferSetJoins = 'SET LOCAL enable_nestloop=off; SET LOCAL enable_indexscan=off; SET LOCAL enable_mergejoin=off';
const restoreJoinSettings = 'SET LOCAL enable_nestloop=DEFAULT; SET LOCAL enable_indexscan=DEFAULT; SET LOCAL enable_mergejoin=DEFAULT';
export const preferBitmapScans = 'SET LOCAL enable_seqscan=off; SET LOCAL enable_indexscan=off';
export const restoreScanOptions = 'RESET enable_seqscan; RESET enable_indexscan';

async function boundedProject(client: Pick<PoolClient, 'query'>, plan: Plan) {
  if (!plan.smallProjectPage) return undefined;
  const {rows: [project]} = await client.query<{id: string}>(`
    SELECT p.project_id AS id FROM issue_counters c JOIN project_keys p ON p.project_id=c.project_id
    WHERE p.key=$1 AND c.last_number<=$2
      AND NOT EXISTS (SELECT FROM issues i WHERE i.project_id=p.project_id AND i.number>$2)`,
    [plan.smallProjectPage.key, issuesPerSortPartition]);
  return project?.id;
}

export async function readPlanPage(db: Database, client: Pick<PoolClient, 'query'>, plan: Plan,
  page: {limit:number;cursor?:string;legacySkip?:number}, includeTotal = false) {
  if (plan.countPageMatches) await client.query("SET LOCAL work_mem='32MB'");
  const source = {sql: plan.pageSql ?? plan.sql, values: plan.values, cursorContext: plan.cursorContext,
    cursorFallback: plan.cursorFallback, legacyCursorSuffix: plan.legacyUpdatedOrder ? 2 as const : undefined,
    legacyCursorKeys: plan.legacyUpdatedOrder, legacySkip:page.legacySkip};
  const smallProject = includeTotal ? await boundedProject(client, plan) : undefined;
  const projectHeap = !!smallProject || !!(plan.heapLabelExclusion && plan.anchoredProject);
  const partitioned = smallProject ? undefined : plan.orderedPage ?? plan.projectPage;
  const batchPage = includeTotal ? smallProject ? plan.smallProjectPage?.page : plan.batchPage : undefined;
  const updatedPage = includeTotal && plan.updatedPageWithCount ? {sql:plan.updatedPageWithCount} : undefined;
  let pageSource: Parameters<typeof queryPage>[1] = {...source, ...(partitioned ?? updatedPage ?? batchPage)};
  if (smallProject) pageSource.values = [...plan.values, smallProject];
  if (includeTotal && plan.projectPage && !plan.orderedPage) {
    pageSource = {...pageSource, partitions: {...plan.projectPage.partitions, countBy: ['project_id','bucket']}};
  }
  const order = {keys: plan.order,id:{column:'id' as const,direction:plan.order.at(-1)?.direction}};
  const read = (source: Parameters<typeof queryPage>[1]) => queryPage<QueryIssue & {matched?: number} & Record<string, unknown>>(
    db, source, page, order, client);
  if (!page.cursor && !page.legacySkip && plan.viewedPrefixSql) {
    const rows = await read({...source,sql:plan.viewedPrefixSql,cursorContext:source.cursorContext ?? source.sql});
    if (rows.nextCursor) return {rows, hydrate:true};
  }
  let indexOrder = !!plan.orderedPage && !smallProject;
  if (plan.indexedScalarOrder) {
    pageSource = {...source,...plan.indexedScalarOrder,tupleCursor:true,
      physicalNulls:{sort0:plan.order[0]!.direction === 'asc' ? 'last' : 'first'}};
    indexOrder = true;
  }
  if (plan.uniformLevel) {
    const {ranks, pageSql, with: scope} = plan.uniformLevel;
    const {rows: [rank]} = await client.query<{position: string}>(ranks.sql, ranks.values);
    if (rank) {
      pageSource = {
        ...source,
        sql: pageSql, with: scope, values: [...plan.values, rank.position],
        constantSortColumns: ['sort0'],
      };
      indexOrder = true;
    }
  }
  const indexedPage = plan.indexedPage || plan.matchedSort;
  const bitmap = (plan.bitmapPage || !!plan.projectPage) && !indexOrder && !indexedPage;
  // An indexed predicate can supply a large set of issue IDs. Keep the
  // batch join settings for fetching those rows before resolving sort values.
  const matchedCandidates = plan.matchedSort && plan.indexedCandidates;
  const batch = !smallProject && !indexOrder && (!indexedPage || matchedCandidates) && !plan.heapLabelExclusion &&
    (!!plan.batchPage || !!plan.projectPage || !bitmap && !!plan.pageSql);
  const hashFallback = plan.fallbackAggregate && !indexOrder && !indexedPage && !plan.bitmapPage;
  const indexed = plan.indexedCandidates || !!plan.projectPage && !plan.wholeScan && !plan.denseFallback;
  // The local pages need no ordering between groups. Hash the partition keys
  // so stale estimates cannot put a full sort in front of their bounded sorts.
  const hashPartitions = !indexOrder && !!partitioned && partitioned === plan.projectPage;
  const avoidFullSort = indexOrder || hashFallback || hashPartitions;
  const denseHistory = hashFallback && plan.denseFallback;
  // The range-only date index serves counts. An ordered per-project page
  // needs the complete (project_id, created_at, id) key before its LIMIT.
  const disableIncrementalSort = plan.indexedScalarOrder ||
    (indexOrder && !!plan.orderedPage?.physicalNulls);
  const settings = [
    (indexed || plan.matchedSort) && 'SET LOCAL enable_seqscan=off',
    disableIncrementalSort && 'SET LOCAL enable_sort=off; SET LOCAL enable_incremental_sort=off',
    !disableIncrementalSort && avoidFullSort && (denseHistory
      ? 'SET LOCAL enable_sort=off; SET LOCAL enable_bitmapscan=off' : 'SET LOCAL enable_sort=off'),
    projectHeap && preferBitmapScans,
    (plan.bitmapSort || bitmap && !batch && !plan.indexedLookups) && 'SET LOCAL enable_indexscan=off',
    batch && (plan.indexedLookups ? 'SET LOCAL enable_nestloop=off; SET LOCAL enable_mergejoin=off' : preferSetJoins),
  ].filter(Boolean);
  if (settings.length) await client.query(settings.join('; '));
  const rows = await read(pageSource);
  const restore = [
    disableIncrementalSort && 'RESET enable_sort; RESET enable_incremental_sort',
    !disableIncrementalSort && avoidFullSort && (denseHistory ? 'RESET enable_sort; RESET enable_bitmapscan' : 'RESET enable_sort'),
    projectHeap && restoreScanOptions,
    batch && restoreJoinSettings,
    (plan.bitmapSort || bitmap && !batch) && 'RESET enable_indexscan',
    (indexed || plan.matchedSort) && 'RESET enable_seqscan',
  ].filter(Boolean);
  if (restore.length) await client.query(restore.join('; '));
  return {rows, hydrate: !!(partitioned || batchPage || indexOrder || plan.pageSql)};
}

export async function readPlanCount(client: Pick<PoolClient, 'query'>, plan: Plan) {
  const smallProject = await boundedProject(client, plan);
  if (plan.smallProjectPage && smallProject) {
    await client.query(preferBitmapScans);
    const result = await client.query<{count: number}>(plan.smallProjectPage.countSql, [...plan.values, smallProject]);
    await client.query(restoreScanOptions);
    return result.rows[0]!.count;
  }
  // The page can seek through a link count in order. An exact total needs all
  // matches, so collect their heap pages once even when the count is unselective.
  const projectHeap = !!(plan.heapLabelExclusion && plan.anchoredProject);
  const bitmap = projectHeap || (plan.indexedScalarOrder?.countWithBitmap ?? Boolean(
    plan.orderedPage || plan.countCatalogue || plan.bitmapPage && !plan.projectPage && !plan.indexedPage));
  const batch = !plan.indexedScalarOrder && !plan.indexedPage && !plan.heapLabelExclusion &&
    (!!plan.batchPage || !!plan.projectPage) && !plan.countCatalogue || plan.setJoinInCount;
  const indexed = projectHeap || plan.indexedScalarOrder || plan.indexedCandidates || plan.countCatalogue ||
    !!plan.orderedPage || !!plan.projectPage && !plan.wholeScan;
  const settings = [indexed && 'SET LOCAL enable_seqscan=off',batch && preferSetJoins,
    bitmap && !batch && 'SET LOCAL enable_indexscan=off'].filter(Boolean);
  if (settings.length) await client.query(settings.join('; '));
  const result = await client.query<{ count: number }>(plan.countSql, plan.values);
  const restore = [batch && restoreJoinSettings,bitmap && !batch && 'RESET enable_indexscan',
    indexed && 'RESET enable_seqscan'].filter(Boolean);
  if (restore.length) await client.query(restore.join('; '));
  return result.rows[0]!.count;
}
