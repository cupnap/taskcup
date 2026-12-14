import type { PoolClient } from 'pg';
import type { QueryService } from '../query';

type Plan = Awaited<ReturnType<Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1]>>;

// Match-all reads have no useful index order. After a bulk load PostgreSQL
// can otherwise choose a rank index and bounce around the heap for every row.
export async function preferDashboardHeap(client: PoolClient, plan: Plan) {
  if (!plan.indexedHistoryPage && (plan.heapProject || plan.bitmapPage || plan.pageSql))
    await client.query('SET LOCAL enable_indexscan=off');
}
