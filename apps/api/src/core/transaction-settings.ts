import type { Pool, PoolClient } from 'pg';
import { isTransactionTimeout } from './errors';

type TransactionTimeouts = { active: string; idle: string };

export async function readTransactionTimeouts(client: PoolClient) {
  const {
    rows: [settings],
  } = await client.query<TransactionTimeouts>(
    `SELECT current_setting('transaction_timeout') AS active,
            current_setting('idle_in_transaction_session_timeout') AS idle`,
  );
  return settings!;
}

export function setTransactionTimeouts(
  client: PoolClient,
  settings: TransactionTimeouts,
) {
  return client.query(
    `SELECT set_config('transaction_timeout',$1,false),
            set_config('idle_in_transaction_session_timeout',$2,false)`,
    [settings.active, settings.idle],
  );
}

export async function maintenanceTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  timeouts: TransactionTimeouts = {active: '15min', idle: '15min'},
) {
  const client = await pool.connect();
  let broken = false;
  const disconnected = () => {
    broken = true;
  };
  client.on('error', disconnected);
  let previous: TransactionTimeouts | undefined;
  try {
    previous = await readTransactionTimeouts(client);
    await setTransactionTimeouts(client, timeouts);
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (isTransactionTimeout(error)) broken = true;
    if (!broken) {
      try {
        await client.query('ROLLBACK');
      } catch {
        broken = true;
      }
    }
    throw error;
  } finally {
    try {
      if (previous && !broken) await setTransactionTimeouts(client, previous);
    } catch {
      broken = true;
    } finally {
      client.off('error', disconnected);
      client.release(broken);
    }
  }
}
