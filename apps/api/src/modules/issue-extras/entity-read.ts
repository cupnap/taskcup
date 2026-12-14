import type {Database, Transaction} from '../../core';

export function readEntity<T>(db: Database, read: (tx: Transaction) => Promise<T>, readOnly = true) {
  return db.transaction(async (tx) => {
    // Resolve access and read dependent rows from the same visibility snapshot.
    await tx.client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ' + (readOnly ? ' READ ONLY' : ''));
    return read(tx);
  });
}
