import type {Pool} from 'pg';
import {wakeMailHeads} from '../../src/modules/mail/delivery-claims';

// Applies the head refreshes writers left to the dispatcher, portion by portion as the worker's wake does
// before each claim. A test that bulk-inserts mail for thousands of new owners settles them before it
// inspects heads or claim plans directly.
export async function settleMailHeads(pool: Pool, portions = 5_000) {
  for (let portion = 0; portion < portions; portion++) {
    if (!(await pool.query('SELECT FROM mail_delivery_head_refreshes LIMIT 1')).rowCount) return;
    await wakeMailHeads(pool);
  }
  throw new Error('deferred mail head refreshes did not settle');
}
