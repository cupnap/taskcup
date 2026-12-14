import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { settleBackfills } from '../src/core/backfills';
import { migrate } from '../src/migrate';
import {
  datasetCacheLimit, evictOtherHashes, pruneDatasetCache, touchDataset, withCacheSession, withTemplateLock,
} from './database-dataset-cache';

export { dropDatasets } from './database-dataset-cache';

// A dataset is built once per cluster and source digest while the template is retained.
export interface TestDataset {
  name: string;
  sources: readonly string[];
  build(pool: Pool): Promise<void>;
  // The dataset measures the application while its background backfills are still pending.
  pendingBackfills?: boolean;
}

async function digest(parts: readonly string[], files: readonly string[]) {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part + '\0');
  for (const file of files) hash.update(file + '\0').update(await readFile(file)).update('\0');
  return hash.digest('hex').slice(0, 20);
}

async function migrationTemplateName() {
  const root = resolve(__dirname, '../migrations');
  const files = [
    resolve(__dirname, '../src/migrate.ts'), resolve(__dirname, '../src/core/image-admission.ts'),
    resolve(__dirname, '../../../docker/production/release-compatibility.json'),
  ];
  for (const group of (await readdir(root)).sort()) {
    for (const file of (await readdir(join(root, group))).sort()) files.push(join(root, group, file));
  }
  return 'taskcup_template_' + await digest(['settled'], files);
}

let migrationName: Promise<string> | undefined;

export function databaseUrl(base: string, name: string) {
  const url = new URL(base);
  url.pathname = '/' + name;
  return url.toString();
}

type CloneStrategy = 'WAL_LOG' | 'FILE_COPY';

async function cloneDatabase(client: PoolClient, source: string, name: string, strategy: CloneStrategy) {
  await client.query(`CREATE DATABASE ${name} TEMPLATE ${source} STRATEGY ${strategy}`);
  // Per-database settings live outside the copied files.
  await client.query(`DO $$ DECLARE setting text; BEGIN
    FOR setting IN SELECT unnest(setconfig) FROM pg_db_role_setting
      WHERE setrole=0 AND setdatabase=(SELECT oid FROM pg_database WHERE datname='${source}') LOOP
      EXECUTE format('ALTER DATABASE %I SET %s TO %L', '${name}', split_part(setting,'=',1), substr(setting, strpos(setting,'=')+1));
    END LOOP; END $$`);
}

// The dataset lock can nest the migration lock. Eviction uses a nonblocking lock
// on the exact template name, including during CREATE DATABASE ... TEMPLATE.
async function cloneTemplate(client: PoolClient, template: string, target: string, strategy: CloneStrategy,
  build: () => Promise<void>, cloned?: () => Promise<void>,
) {
  await withTemplateLock(client, template, true, async () => {
    const { rows: [existing] } = await client.query<{ datistemplate: boolean }>(
      'SELECT datistemplate FROM pg_database WHERE datname=$1', [template],
    );
    if (!existing?.datistemplate) {
      // A terminated builder can leave an incomplete database. DROP refuses active sessions.
      if (existing) await client.query('DROP DATABASE ' + template);
      await build();
      await client.query('ALTER DATABASE ' + template + ' WITH IS_TEMPLATE true ALLOW_CONNECTIONS false');
    }
    await cloneDatabase(client, template, target, strategy);
    await cloned?.();
  });
}

export async function cloneTestDatabase(admin: Pool, base: string, target: string, dataset?: TestDataset) {
  const source = await (migrationName ??= migrationTemplateName());
  // Avoid the cluster-wide checkpoints of FILE_COPY for the small schema template.
  const cloneMigrations = (client: PoolClient, name: string) => cloneTemplate(client, source, name, 'WAL_LOG', async () => {
    await client.query('CREATE DATABASE ' + source);
    const pool = new Pool({ connectionString: databaseUrl(base, source) });
    try {
      await migrate(pool);
      // A fresh installation validates its deferred constraints in the background within seconds.
      // Tests start from that state, so the finalizers do not compete with the scenario under test.
      await settleBackfills(pool);
    } finally {
      await pool.end();
    }
  });
  if (!dataset) return withCacheSession(admin, client => cloneMigrations(client, target));
  if (!/^[a-z0-9]{1,24}$/.test(dataset.name)) throw Error('Dataset names use 1-24 lowercase letters or digits');
  const name = 'taskcup_dataset_' + dataset.name + '_' + await digest([source, dataset.name], dataset.sources);
  const limit = datasetCacheLimit();
  await withCacheSession(admin, async client => {
    let cloned = false;
    try {
      await cloneTemplate(client, name, target, 'FILE_COPY', async () => {
        await evictOtherHashes(client, name);
        await cloneMigrations(client, name);
        // Only seed sessions get the longer transaction limit. Clones keep the database's 60 s setting.
        const pool = new Pool({ connectionString: databaseUrl(base, name), options: '-c transaction_timeout=15min' });
        try {
          await dataset.build(pool);
        } finally {
          await pool.end();
        }
      }, async () => {
        cloned = true;
        await touchDataset(client, name);
      });
      await pruneDatasetCache(client, limit);
    } catch (error) {
      if (cloned) await client.query('DROP DATABASE ' + target);
      throw error;
    }
  });
}
