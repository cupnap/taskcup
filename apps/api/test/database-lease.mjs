import { createRequire } from 'node:module';
import { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { usesDatasetCache } from './database-test-file.mjs';
import { guardIssueInserts } from './large-dataset-guard.mjs';

if (process.env.TEST_LARGE_DATASETS !== '1') guardIssueInserts(pg.Client);

// pg-pool resolves end() once it has asked its clients to close, not once their sockets have closed.
// A test that drops its database WITH (FORCE) right after end() can terminate such a session, and pg-pool
// raises that error on the pool. Without a listener it became an uncaught exception of whichever test ran.
// Only that teardown error (57P01 admin_shutdown) is absorbed; every other pool error is raised as before.
const emit = pg.Pool.prototype.emit;
pg.Pool.prototype.emit = function (event, error, ...rest) {
  if (event === 'error' && error?.code === '57P01' && this.listenerCount('error') === 0) return true;
  return emit.call(this, event, error, ...rest);
};

const clusters = Number(process.env.TEST_DB_CLUSTERS ?? '1');
if (!Number.isSafeInteger(clusters) || clusters < 1) throw Error('TEST_DB_CLUSTERS must be a positive integer');
const configuredDatasetClusters = Number(process.env.TEST_DB_DATASET_CLUSTERS || '1');
if (!Number.isSafeInteger(configuredDatasetClusters) || configuredDatasetClusters < 1) {
  throw Error('TEST_DB_DATASET_CLUSTERS must be a positive integer');
}
const datasetClusters = Math.min(configuredDatasetClusters, clusters);
const base = new URL(process.env.TEST_DATABASE_URL);
if (!base.pathname.endsWith('_test')) throw Error('A dedicated *_test database is required');
const firstPort = Number(base.port || '5432');
const require = createRequire(import.meta.url);
const datasetFile = process.argv[1] && await usesDatasetCache(process.argv[1]);
const clusterPorts = Array.from({ length: clusters }, (_, index) => firstPort + index);
const datasetPorts = clusterPorts.slice(0, datasetClusters);
const ports = datasetFile ? datasetPorts : [...clusterPorts.slice(datasetClusters), ...datasetPorts];

async function tryLease(url) {
  const client = new pg.Client({ connectionString: url });
  let locked = false;
  try {
    await client.connect();
    const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtextextended('taskcup_test_worker', 0)) AS locked");
    locked = rows[0].locked;
    if (locked) return client;
  } finally {
    if (!locked) await client.end();
  }
}

// An open transaction delays outbox delivery across all databases in its cluster. Lease
// a whole cluster on a session owned by this file, including across tools containers.
async function leaseCluster() {
  for (;;) {
    for (const port of ports) {
      base.port = String(port);
      const url = base.toString();
      const lease = await tryLease(url);
      if (!lease) continue;
      process.env.DATABASE_URL = url;
      after(async () => {
        try {
          // Also reclaim copies left on other ports by runs before dataset affinity.
          if (!datasetPorts.includes(port) || process.env.TEST_DB_CLEAN_DATASETS === '1') {
            const { dropDatasets } = require('./database-dataset-cache.ts');
            await dropDatasets(url);
          }
        } finally {
          await lease.end();
        }
      });
      return;
    }
    await delay(50);
  }
}

await leaseCluster();
