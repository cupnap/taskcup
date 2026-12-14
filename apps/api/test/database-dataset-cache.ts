import { DatabaseError, Pool, type PoolClient } from 'pg';

const datasetPattern = '^taskcup_dataset_[a-z0-9]{1,24}_[0-9a-f]{20}$';
const maintenanceLock = 'taskcup_dataset_cache';
const defaultLimit = 20 * 1024 ** 3;

export function datasetCacheLimit() {
  const raw = process.env.TEST_DB_DATASET_CACHE_BYTES ?? String(defaultLimit);
  const limit = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit)) {
    throw Error('TEST_DB_DATASET_CACHE_BYTES must be a nonnegative integer');
  }
  return limit;
}

export async function withCacheSession(admin: Pool, use: (client: PoolClient) => Promise<void>) {
  const client = await admin.connect();
  try {
    await use(client);
  } finally {
    // Closing the session also releases any lock left by an interrupted build.
    client.release(true);
  }
}

export async function withTemplateLock(client: PoolClient, name: string, wait: boolean, use: () => Promise<void>) {
  const lock = wait ? 'pg_advisory_lock' : 'pg_try_advisory_lock';
  const { rows } = await client.query<{ locked: boolean }>(
    `SELECT ${lock}(hashtextextended($1, 0)) AS locked`, [name],
  );
  if (!wait && !rows[0]?.locked) return;
  try {
    await use();
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [name]);
  }
}

interface DatasetVersion {
  datname: string;
  datistemplate: boolean;
  last_used: string | null;
}

async function dropIdleDataset(client: PoolClient, version: DatasetVersion) {
  let dropped = false;
  const { datname } = version;
  await withTemplateLock(client, datname, false, async () => {
    const { rows: [database] } = await client.query<DatasetVersion>(
      `SELECT datname, datistemplate, shobj_description(oid, 'pg_database') AS last_used
       FROM pg_database WHERE datname=$1 AND pg_stat_get_db_numbackends(oid)=0`, [datname],
    );
    if (!database || database.datistemplate !== version.datistemplate || database.last_used !== version.last_used) return;
    if (database.datistemplate) await client.query('ALTER DATABASE ' + datname + ' IS_TEMPLATE false');
    try {
      await client.query('DROP DATABASE ' + datname);
      dropped = true;
    } catch (error) {
      if (database.datistemplate) await client.query('ALTER DATABASE ' + datname + ' IS_TEMPLATE true');
      // Another session may have connected after the catalog check.
      if (!(error instanceof DatabaseError) || error.code !== '55006') throw error;
    }
  });
  return dropped;
}

const versionsSql = `SELECT datname, datistemplate, shobj_description(oid, 'pg_database') AS last_used
  FROM pg_database WHERE datname ~ $1`;

export async function evictOtherHashes(client: PoolClient, name: string) {
  const { rows } = await client.query<DatasetVersion>(
    versionsSql + ' AND starts_with(datname, $2) AND datname <> $3',
    [datasetPattern, datasetPrefix(name), name],
  );
  for (const version of rows) await dropIdleDataset(client, version);
}

function datasetPrefix(name: string) {
  return name.slice(0, -20);
}

export async function touchDataset(client: PoolClient, name: string) {
  await client.query(`DO $$ BEGIN
    EXECUTE format('COMMENT ON DATABASE %I IS %L', '${name}',
      to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'));
  END $$`);
}

export async function pruneDatasetCache(client: PoolClient, limit: number) {
  // Acquire this lock after releasing the clone's lock. Eviction never waits on a
  // template, so independent builds (including two hashes) can finish in any order.
  await withTemplateLock(client, maintenanceLock, true, async () => {
    const { rows } = await client.query<DatasetVersion & { bytes: string | null }>(
      `SELECT datname, datistemplate, shobj_description(oid, 'pg_database') AS last_used, pg_database_size(oid) AS bytes
       FROM pg_database WHERE datname ~ $1 ORDER BY last_used NULLS FIRST, oid`, [datasetPattern],
    );
    // The builder sets IS_TEMPLATE only after seeding finishes. An abandoned build
    // can be dropped regardless of the budget and never replaces a ready version.
    const newest = new Map(rows.filter(row => row.datistemplate).map(row => [datasetPrefix(row.datname), row]));
    const retained = [];
    let remainingBytes = rows.reduce((total, row) => total + Number(row.bytes), 0);
    for (const row of rows) {
      if ((!row.datistemplate || newest.get(datasetPrefix(row.datname)) !== row) && await dropIdleDataset(client, row)) {
        remainingBytes -= Number(row.bytes);
      } else retained.push(row);
    }
    for (const row of retained) {
      if (remainingBytes <= limit) break;
      if (await dropIdleDataset(client, row)) remainingBytes -= Number(row.bytes);
    }
  });
}

export async function dropDatasets(base: string) {
  if (!new URL(base).pathname.endsWith('_test')) throw Error('A dedicated *_test database is required');
  const admin = new Pool({ connectionString: base });
  try {
    await withCacheSession(admin, async client => {
      const { rows } = await client.query<DatasetVersion>(versionsSql, [datasetPattern]);
      for (const version of rows) await dropIdleDataset(client, version);
    });
  } finally {
    await admin.end();
  }
}
