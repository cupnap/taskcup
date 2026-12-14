import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseError, Pool, type PoolClient } from 'pg';
import { activeHeartbeat } from './core/cluster-heartbeat';
import { databaseTransport } from './core/database-transport';
import { admittedImages, recordCompatibleImages } from './core/image-admission';
import {restoreDatabaseSettings} from './core/database-settings';
import { migrationFiles } from './core/migration-files';
import { assertImageAdmitted, assertRollingMigration, assertRollingUpgrade, supportedPostgresMajor } from './core/release-compatibility';
import { setTransactionTimeouts } from './core/transaction-settings';
import { loginProofSecret, SecretKeys, SecretStore } from './modules/secrets';
import { concurrentIndexSteps } from './concurrent-migration.cjs';
import { migrateNamedAgentSecrets, repairMigratedInstructions } from './modules/ai-agents/migrate-named-secrets';

type MigrationOptions = {rolling?: boolean; maintenance?: boolean; verifyDatabase?: boolean; root?: string};

async function runConcurrentIndexes(client: PoolClient, sql: string, file: string) {
  for (const {statement, index} of concurrentIndexSteps(sql, file)) {
    if (index) {
      // Interrupted concurrent builds leave an invalid index with the same name.
      const invalid = await client.query(
        'SELECT 1 FROM pg_index WHERE indexrelid=to_regclass($1) AND NOT indisvalid', [index],
      );
      if (invalid.rowCount) await client.query('DROP INDEX CONCURRENTLY ' + index);
    }
    await client.query(statement);
  }
}

function recordMigration(client: PoolClient, file: string) {
  return client.query('INSERT INTO taskcup_migrations(name) VALUES ($1)', [file]);
}

const maximumAttempts = 10;
const retryableMigrationErrors = new Set(['55P03', '40P01']);

async function retryMigration(file: string, operation: () => Promise<unknown>) {
  for (let attempt = 1; ; attempt++) {
    try {
      await operation();
      return;
    } catch (error) {
      if (!(error instanceof DatabaseError) || !error.code || !retryableMigrationErrors.has(error.code)) {
        const message = error instanceof Error ? error.message : String(error);
        throw Error('Migration ' + file + ' failed: ' + message, {cause: error});
      }
      if (attempt === maximumAttempts)
        throw Error('Migration ' + file + ' still waiting for a lock after ' + attempt + ' attempts (' + error.code + ')', {cause: error});
      const wait = Math.min(1_000, 100 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 100);
      console.warn('Migration ' + file + ' lock conflict (' + error.code + '), retry ' + (attempt + 1) +
        '/' + maximumAttempts + ' in ' + wait + ' ms');
      await delay(wait);
    }
  }
}

async function applySchemaMigration(client: PoolClient, sql: string, file: string) {
  await client.query('BEGIN');
  try {
    // Limit write stalls caused by an exclusive lock waiting behind a reader.
    await client.query("SET LOCAL lock_timeout='100ms'");
    if (file==='3655_site_export_seal_login_proof_key.sql') {
      const {rows:[legacy]} = await client.query<{secret:string}>('SELECT secret FROM account_login_proof_key WHERE singleton');
      if (!legacy) throw Error('Existing login proof key is missing');
      await new SecretStore(new SecretKeys()).put(client,loginProofSecret,legacy.secret);
    }
    await client.query(sql);
    if (file === '3409_ai_agents_named_secrets.sql') await migrateNamedAgentSecrets(client);
    if (file === '3413_ai_agents_instruction_secrets.sql') await repairMigratedInstructions(client);
    await recordMigration(client, file);
    await client.query('COMMIT');
  } catch (error) {
    // A disconnected session has already rolled back.
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

// Replicas serving traffic make a plain migration a rolling one. Maintenance
// mode is explicit: the operator has stopped writes and background work.
async function liveReplicas(client: PoolClient) {
  const {rows:[registry]} = await client.query<{present:boolean}>("SELECT to_regclass('cluster_nodes') IS NOT NULL AS present");
  if (!registry?.present) return false;
  const {rows:[nodes]} = await client.query<{live:boolean}>(`SELECT EXISTS (
    SELECT FROM cluster_nodes WHERE state<>'draining' AND seen_at>=${activeHeartbeat}) AS live`);
  return !!nodes?.live;
}

export async function migrate(pool: Pool, before?: string, config: MigrationOptions | string = {}) {
  const options = typeof config === 'string' ? {root: config} : config;
  const files = await migrationFiles(options.root);
  const seen = new Set<string>();
  const client = await pool.connect();
  // The session lock spans the commits required by concurrent index builds.
  const disconnected = () => undefined;
  client.on('error', disconnected);
  try {
    if (options.rolling || options.verifyDatabase) {
      const {rows:[database]} = await client.query<{major:number; writable:boolean}>(`SELECT
        current_setting('server_version_num')::integer/10000 AS major,
        NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off' AS writable`);
      if (database?.major !== supportedPostgresMajor || !database.writable)
        throw Error('A writable PostgreSQL '+supportedPostgresMajor+' server is required');
    }
    await setTransactionTimeouts(client, {active:'15min',idle:'15min'});
    // A blocked SELECT holds a snapshot that the other replica's concurrent
    // index build needs to drain. Wait between short autocommit queries.
    const lockDeadline = performance.now() + 15 * 60_000;
    while (!(await client.query<{locked:boolean}>('SELECT pg_try_advisory_lock(8351951) AS locked')).rows[0]!.locked) {
      if (performance.now() >= lockDeadline) throw Error('Timed out waiting for another migration session');
      await delay(250);
    }
    const rolling = options.rolling || !options.maintenance && await liveReplicas(client);
    if (rolling) {
      const {rows:[ledger]} = await client.query<{present:boolean}>(
        "SELECT to_regclass('taskcup_migrations') IS NOT NULL AS present",
      );
      if (!ledger?.present) throw Error('Rolling migration requires an initialized database');
    } else {
      await client.query(
        'CREATE TABLE IF NOT EXISTS taskcup_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
      );
    }
    const {rows:applied} = await client.query<{name:string}>('SELECT name FROM taskcup_migrations');
    const names = new Set(applied.map(({name}) => name));
    assertImageAdmitted({known: new Set(files.map(({file}) => file)), applied: names, admitted: await admittedImages(client)});
    if (rolling) assertRollingUpgrade(names);
    const candidates = files.filter(({file}) => {
      const number = file.slice(0, 4);
      if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(file) || seen.has(number))
        throw Error('Invalid or duplicate migration: ' + file);
      seen.add(number);
      return (!before || number < before) && !names.has(file);
    });
    const pending = [];
    for (const {file, path} of candidates) {
      const sql = await readFile(path, 'utf8');
      const requiredSchema = /^-- taskcup:requires (\d{4})$/m.exec(sql)?.[1];
      if (before && requiredSchema && requiredSchema >= before) continue;
      if (rolling) assertRollingMigration(file);
      pending.push({file, sql});
    }
    for (const {file, sql} of pending) {
      const indexMigration = file.endsWith('_concurrent.sql');
      // A concurrent index build may legitimately take longer than the schema
      // transaction budget. Repeatedly killing it would leave an invalid index.
      await setTransactionTimeouts(client, {active:indexMigration ? '0' : '15min',idle:'15min'});
      if (!indexMigration && sql.startsWith('-- taskcup:batched\n')) {
        await client.query(sql);
        await recordMigration(client, file);
        names.add(file);
        continue;
      }
      await retryMigration(file, async () => {
        if (indexMigration) {
          await runConcurrentIndexes(client, sql, file);
          await recordMigration(client, file);
        } else {
          // Release schema locks before the next migration or concurrent build.
          await applySchemaMigration(client, sql, file);
        }
      });
      names.add(file);
    }
    await recordCompatibleImages(client, names);
    await restoreDatabaseSettings(client, names);
  } finally {
    // Closing the session releases its lock and rolls back an interrupted batch. The pool forgets the
    // client before its socket closes, so wait for the close: a caller that drops the database next
    // would otherwise terminate this session and surface its error on the pool.
    const closed = new Promise<void>(resolve => {
      const removed = (released: unknown) => {
        if (released !== client) return;
        pool.off('remove', removed);
        resolve();
      };
      pool.on('remove', removed);
    });
    client.off('error', disconnected);
    client.release(true);
    await closed;
  }
}
if (require.main === module) {
  const pool = new Pool({...databaseTransport,connectionString:process.env.DATABASE_URL});
  const report = (error: unknown) => {
    console.error(
      'migrate failed: ' +
        (error instanceof Error ? error.message : String(error)),
    );
    process.exitCode = 1;
  };
  pool.on('error', report);
  const [mode,...extra] = process.argv.slice(2);
  const rolling = mode === '--rolling';
  const maintenance = mode === '--maintenance';
  const run = !extra.length && (mode === undefined || rolling || maintenance)
    ? migrate(pool,undefined,{rolling,maintenance,verifyDatabase:true})
    : Promise.reject(Error('Usage: migrate [--rolling | --maintenance]'));
  void run
    .finally(() => pool.end())
    .catch(report);
}
