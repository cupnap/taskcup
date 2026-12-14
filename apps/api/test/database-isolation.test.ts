import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Pool } from 'pg';
import { waitForFile } from './database-isolation-fixture';
import { cloneTestDatabase, databaseUrl, dropDatasets } from './database-templates';

async function workspace(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'taskcup-db-isolation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(t: TestContext, args: string[], env = process.env) {
  return runProcess(t, process.execPath, args, env);
}

function runProcess(t: TestContext, command: string, args: string[], env = process.env) {
  return startProcess(t, command, args, env).done;
}

function startProcess(t: TestContext, command: string, args: string[], env = process.env) {
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, output }));
  });
  t.after(async () => { child.kill(); await done; });
  return { child, done };
}

async function datasetRows(admin: Pool, name: string) {
  const { rows } = await admin.query<{ datname: string; datistemplate: boolean; bytes: string; sessions: number }>(
    `SELECT datname, datistemplate, pg_database_size(oid) AS bytes, pg_stat_get_db_numbackends(oid) AS sessions
     FROM pg_database WHERE starts_with(datname, $1)`,
    ['taskcup_dataset_' + name],
  );
  return rows;
}

test('two processes clone different hashes concurrently and only one cached hash remains', async t => {
  const dir = await workspace(t);
  const name = 'iso' + Date.now();
  const workers = await Promise.all(['first', 'second'].map(async role => {
    await writeFile(join(dir, role + '.txt'), 'Источник: ' + role);
    return run(t, ['--import', 'tsx', 'test/database-isolation-fixture.ts', dir, name, role]);
  }));
  for (const worker of workers) assert.equal(worker.code, 0, worker.output);
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => admin.end());
  const rows = await datasetRows(admin, name + '_');
  assert.equal(rows.length, 1, 'a completed concurrent build leaves only one template for the dataset');
  assert.equal(rows[0]?.datistemplate, true);
});

async function datasetWorkspace(t: TestContext) {
  const dir = await workspace(t);
  const base = process.env.DATABASE_URL;
  assert.ok(base);
  const admin = new Pool({ connectionString: base });
  const targets: string[] = [];
  t.after(async () => {
    try {
      for (const target of targets) await admin.query('DROP DATABASE IF EXISTS ' + target);
      await dropDatasets(base);
    } finally {
      await admin.end();
    }
  });
  const prefix = 'iso' + randomUUID().replaceAll('-', '').slice(0, 12);
  async function clone(name: string, content: string) {
    const source = join(dir, name + '.txt');
    await writeFile(source, content);
    const target = 'taskcup_case_' + randomUUID().replaceAll('-', '');
    targets.push(target);
    await cloneTestDatabase(admin, base!, target, {
      name: prefix + name,
      sources: [source],
      async build(pool) {
        await pool.query('CREATE TABLE isolation_example (body text)');
        await pool.query('INSERT INTO isolation_example VALUES ($1)', [content]);
      },
    });
    return target;
  }
  const templates = (name = '') => datasetRows(admin, prefix + name);
  return { admin, base, clone, dir, prefix, targets, templates };
}

test('dataset maintenance removes an interrupted seed while retaining ready templates', async t => {
  const { base, clone, dir, prefix, templates } = await datasetWorkspace(t);
  const ready = await clone('stock', 'Остатки партии');
  await writeFile(join(dir, 'crash.txt'), 'Незавершённая отгрузка');
  const builder = startProcess(t, process.execPath,
    ['--import', 'tsx', 'test/database-isolation-fixture.ts', dir, prefix + 'broken', 'crash']);
  try {
    await waitForFile(join(dir, 'crash'));
    const [building] = await templates('broken');
    assert.ok(building);
    assert.equal(building.datistemplate, false);
    assert.ok(building.sessions > 0);
    await clone('ledger', 'Журнал приёмки');
    assert.equal((await templates('broken'))[0]?.datname, building.datname);
  } finally {
    builder.child.kill('SIGKILL');
    await builder.done;
  }
  const { signal, output } = await builder.done;
  assert.equal(signal, 'SIGKILL', output);
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && (await templates('broken'))[0]?.sessions !== 0) {
    await delay(20);
  }
  assert.equal((await templates('broken'))[0]?.sessions, 0);
  await clone('routes', 'Маршрут поставки');
  assert.deepEqual(await templates('broken'), [], 'the next cache maintenance removes the unfinished database');
  for (const name of ['stock', 'ledger', 'routes']) {
    assert.equal((await templates(name))[0]?.datistemplate, true);
  }
  const session = new Client({ connectionString: databaseUrl(base, ready) });
  await session.connect();
  try {
    assert.equal((await session.query('SELECT body FROM isolation_example')).rows[0]?.body, 'Остатки партии');
  } finally {
    await session.end();
  }
});

test('a new hash evicts idle templates and an active old hash is evicted after disconnect', async t => {
  const { admin, base, clone, templates } = await datasetWorkspace(t);
  const initial = await clone('stock', 'Проверить номенклатуру');
  const [old] = await templates('stock');
  assert.ok(old);
  await admin.query('ALTER DATABASE ' + old.datname + ' ALLOW_CONNECTIONS true');
  const session = new Client({ connectionString: databaseUrl(base, old.datname) });
  await session.connect();
  try {
    await admin.query('ALTER DATABASE ' + old.datname + ' ALLOW_CONNECTIONS false');
    await clone('stock', 'Пересчитать номенклатуру');
    assert.equal((await templates('stock')).find(row => row.datname === old.datname)?.datistemplate, true);
    assert.equal((await session.query('SELECT count(*)::int AS count FROM isolation_example')).rows[0]?.count, 1);
    await clone('stock', 'Пересчитать остатки на складе');
    assert.equal((await templates('stock')).length, 2, 'the idle middle version was evicted');
  } finally {
    await session.end();
  }
  await clone('stock', 'Пересчитать остатки на складе');
  const remaining = await templates('stock');
  assert.equal(remaining.length, 1);
  assert.notEqual(remaining[0]?.datname, old.datname);
  const initialClone = new Client({ connectionString: databaseUrl(base, initial) });
  await initialClone.connect();
  try {
    assert.equal((await initialClone.query('SELECT body FROM isolation_example')).rows[0]?.body, 'Проверить номенклатуру');
  } finally {
    await initialClone.end();
  }
});

test('dataset byte limit evicts the least recently cloned template', async t => {
  const { clone, templates } = await datasetWorkspace(t);
  const previous = process.env.TEST_DB_DATASET_CACHE_BYTES;
  t.after(() => {
    if (previous === undefined) delete process.env.TEST_DB_DATASET_CACHE_BYTES;
    else process.env.TEST_DB_DATASET_CACHE_BYTES = previous;
  });
  process.env.TEST_DB_DATASET_CACHE_BYTES = '21474836480';
  await clone('stock', 'Остатки партии');
  await clone('ledger', 'Журнал приёмки');
  await clone('routes', 'Маршрут поставки');
  await clone('stock', 'Остатки партии');
  const retained = [...await templates('stock'), ...await templates('routes')];
  process.env.TEST_DB_DATASET_CACHE_BYTES = String(retained.reduce((bytes, row) => bytes + Number(row.bytes), 0));
  await clone('routes', 'Маршрут поставки');
  assert.deepEqual((await templates()).map(row => row.datname).sort(), retained.map(row => row.datname).sort());
});

test('a warm dataset clone copies rows without logging the database contents', async t => {
  const { admin, base, dir, prefix, targets } = await datasetWorkspace(t);
  const source = join(dir, 'inventory.txt');
  await writeFile(source, 'Партии на складе');
  const dataset = { name: prefix + 'stock', sources: [source], async build(pool: Pool) {
    await pool.query(`CREATE TABLE stock AS SELECT n AS id, 'Партия ' || n || ' ' || md5(n::text) AS item
      FROM generate_series(1, 200000) AS n`);
  } };
  const initial = 'taskcup_case_' + prefix + '_seed';
  const copy = 'taskcup_case_' + prefix + '_copy';
  targets.push(initial, copy);
  await cloneTestDatabase(admin, base, initial, dataset);
  const { rows: [start] } = await admin.query<{ lsn: string }>('SELECT pg_current_wal_insert_lsn() AS lsn');
  await cloneTestDatabase(admin, base, copy, dataset);
  const { rows: [finish] } = await admin.query<{ bytes: string }>(
    'SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1) AS bytes', [start!.lsn],
  );
  const clone = new Pool({ connectionString: databaseUrl(base, copy) });
  try {
    assert.equal((await clone.query('SELECT count(*)::int AS count FROM stock')).rows[0]?.count, 200_000);
  } finally {
    await clone.end();
  }
  t.diagnostic(`Warm clone WAL: ${finish!.bytes} bytes`);
  assert.ok(Number(finish!.bytes) < 1024 ** 2, 'the WAL must not contain a copy of the dataset');
});

test('dataset cleanup skips a template in use by a clone and removes it afterward', async t => {
  const dir = await workspace(t);
  const name = 'iso' + Date.now();
  await writeFile(join(dir, 'clone.txt'), 'Источник клонирования');
  const cloning = run(t, ['--import', 'tsx', 'test/database-isolation-fixture.ts', dir, name, 'clone']);
  await waitForFile(join(dir, 'cloning'));
  const clean = () => run(t, ['--import', 'tsx', 'test/drop-datasets.ts']);
  const whileCloning = await clean();
  await writeFile(join(dir, 'continue'), '');
  const clone = await cloning;
  assert.equal(whileCloning.code, 0, whileCloning.output);
  assert.equal(clone.code, 0, clone.output);
  const afterCloning = await clean();
  assert.equal(afterCloning.code, 0, afterCloning.output);
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const found = await admin.query('SELECT datname FROM pg_database WHERE starts_with(datname, $1)', ['taskcup_dataset_' + name + '_']);
    assert.equal(found.rowCount, 0);
  } finally {
    await admin.end();
  }
});

function runnerEnv(base: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_DATABASE_URL: base };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test('four parallel test files get four distinct PostgreSQL cluster ports', async t => {
  const dir = await workspace(t);
  const count = 4;
  const pgPath = require.resolve('pg');
  const files = await Promise.all(Array.from({ length: count }, async (_, index) => {
    const file = join(dir, `worker-${index}.cjs`);
    await writeFile(file, `
      const { test } = require('node:test');
      const { readdir, writeFile } = require('node:fs/promises');
      const { setTimeout } = require('node:timers/promises');
      const { Client } = require(${JSON.stringify(pgPath)});
      test('worker ${index}', { timeout: 8000 }, async () => {
        const client = new Client({ connectionString: process.env.DATABASE_URL });
        await client.connect();
        try {
          const { rows: [row] } = await client.query('SELECT inet_server_port() AS port');
          await writeFile(${JSON.stringify(join(dir, `port-${index}`))}, String(row.port));
          while ((await readdir(__dirname)).filter(name => name.startsWith('port-')).length < ${count}) {
            await setTimeout(20);
          }
        } finally {
          await client.end();
        }
      });
    `);
    return file;
  }));
  const base = process.env.DATABASE_URL;
  assert.ok(base);
  const result = await run(t, ['test/run-database-tests.mjs', String(count), ...files], runnerEnv(base));
  assert.equal(result.code, 0, result.output);
  const ports = await Promise.all(files.map((_, index) => readFile(join(dir, `port-${index}`), 'utf8')));
  t.diagnostic('PostgreSQL ports: ' + ports.join(', '));
  const firstPort = Number(new URL(base).port || '5432');
  assert.deepEqual(ports.map(Number).sort((a, b) => a - b), Array.from({ length: count }, (_, index) => firstPort + index));
});

test('parallel dataset files use one cluster and reuse a single build with its statistics', async t => {
  const dir = await workspace(t);
  const base = process.env.DATABASE_URL;
  assert.ok(base);
  const pg = require.resolve('pg');
  const templates = require.resolve('./database-templates');
  const harness = require.resolve('./harness');
  const source = join(dir, 'seed.txt');
  const builds = join(dir, 'builds');
  const name = 'iso' + randomUUID().replaceAll('-', '').slice(0, 12);
  await writeFile(source, 'Распределение остатков по складам');
  const files = await Promise.all(['first', 'second'].map(async worker => {
    const file = join(dir, worker + '.cjs');
    await writeFile(file, `// @dataset-cache
      const assert = require('node:assert/strict');
      const { test } = require('node:test');
      const { appendFile, writeFile } = require('node:fs/promises');
      const { setTimeout } = require('node:timers/promises');
      const { Pool } = require(${JSON.stringify(pg)});
      require(${JSON.stringify(harness)});
      const { cloneTestDatabase, databaseUrl } = require(${JSON.stringify(templates)});
      test('clone on ${worker}', async () => {
        const base = process.env.DATABASE_URL;
        const admin = new Pool({ connectionString: base });
        const target = 'taskcup_case_${name}_${worker}';
        try {
          await cloneTestDatabase(admin, base, target, {
            name: '${name}',
            sources: [${JSON.stringify(source)}],
            async build(pool) {
              await appendFile(${JSON.stringify(builds)}, '${worker}\\n');
              await pool.query('CREATE TABLE isolation_example AS SELECT n AS position FROM generate_series(1, 1500) n');
              await pool.query('ANALYZE isolation_example');
            },
          });
          const clone = new Pool({ connectionString: databaseUrl(base, target) });
          try {
            const { rows: [row] } = await clone.query(
              "SELECT inet_server_port() AS port, reltuples FROM pg_class WHERE relname='isolation_example'");
            assert.equal(row.reltuples, 1500);
            await writeFile(${JSON.stringify(join(dir, worker + '.port'))}, String(row.port));
            await setTimeout(500);
          } finally {
            await clone.end();
            await admin.query('DROP DATABASE ' + target);
          }
        } finally {
          await admin.end();
        }
      });
    `);
    return file;
  }));
  const result = await run(t, ['test/run-database-tests.mjs', '4', ...files], {
    ...runnerEnv(base), TEST_DB_DATASET_CLUSTERS: '1',
  });
  assert.equal(result.code, 0, result.output);
  const port = new URL(base).port || '5432';
  const ports = await Promise.all(['first', 'second'].map(worker => readFile(join(dir, worker + '.port'), 'utf8')));
  const buildCount = (await readFile(builds, 'utf8')).trim().split('\n').length;
  assert.deepEqual({ ports, buildCount }, { ports: [port, port], buildCount: 1 });
});

test('four workers allow two isolated dataset files to hold cluster leases concurrently', async t => {
  const dir = await workspace(t);
  const base = process.env.DATABASE_URL;
  assert.ok(base);
  const pg = require.resolve('pg');
  const files = await Promise.all(['first', 'second'].map(async (worker, index, workers) => {
    const file = join(dir, worker + '.cjs');
    await writeFile(file, `// @dataset-cache
      const { test } = require('node:test');
      const { writeFile } = require('node:fs/promises');
      const assert = require('node:assert/strict');
      const { Client } = require(${JSON.stringify(pg)});
      const { waitForFile } = require(${JSON.stringify(require.resolve('./database-isolation-fixture'))});
      test('lease on ${worker}', async () => {
        const client = new Client({ connectionString: process.env.DATABASE_URL });
        await client.connect();
        try {
          const { rows: [row] } = await client.query(
            "SELECT inet_server_port() AS port, pg_try_advisory_lock(hashtextextended('taskcup_test_worker', 0)) AS locked");
          assert.equal(row.locked, false, 'the file exclusively owns the cluster lease');
          await writeFile(${JSON.stringify(join(dir, worker + '.port'))}, String(row.port));
          await waitForFile(${JSON.stringify(join(dir, workers[1 - index] + '.port'))});
        } finally {
          await client.end();
        }
      });
    `);
    return file;
  }));
  const env = runnerEnv(base);
  delete env.TEST_DB_DATASET_CLUSTERS;
  const result = await run(t, ['test/run-database-tests.mjs', '4', ...files], env);
  assert.equal(result.code, 0, result.output);
  const ports = await Promise.all(['first', 'second'].map(worker => readFile(join(dir, worker + '.port'), 'utf8')));
  const firstPort = Number(new URL(base).port || '5432');
  assert.deepEqual(ports.map(Number).sort((a, b) => a - b), [firstPort, firstPort + 1]);
});

async function clusterWorkspace(t: TestContext) {
  const dir = await workspace(t);
  const bootId = await readFile('/proc/sys/kernel/random/boot_id', 'utf8');
  const wal = join(dir, 'wal');
  const markClean = async () => {
    for (const port of ['5432', '5433']) await writeFile(join(dir, port, '.clean-boot'), bootId);
  };
  await mkdir(wal);
  await writeFile(join(wal, 'taskcup-plugin-sql-roles'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  for (const port of ['5432', '5433', '5434', '5435', '5437', '5438-other', 'other']) {
    await mkdir(join(dir, port));
    if (port !== '5437') await writeFile(join(dir, port, 'PG_VERSION'), '17\n');
  }
  for (const port of ['5432', '5433']) await symlink(join(wal, port), join(dir, port, 'pg_wal'));
  await markClean();
  await writeFile(join(dir, '5435', 'postmaster.pid'), '321\n');
  await symlink(join(dir, '5432'), join(dir, '5436'));
  const original = await readFile('../../docker/test-db.sh', 'utf8');
  const script = join(dir, 'startup.sh');
  await writeFile(script, `
    id() { echo 1000; }
    postgres() { :; }
    pg_controldata() { echo 'Database cluster state: shut down'; }
    pg_resetwal() { :; }
    pg_isready() { :; }
    psql() { echo 1; }
    ${original.replace('root=/var/lib/postgresql/data', 'root="$TEST_CLUSTER_ROOT"')
      .replace('wal_root=/var/lib/postgresql/wal', 'wal_root="$TEST_CLUSTER_ROOT/wal"')}
  `);
  const env: NodeJS.ProcessEnv = {
    ...process.env, TEST_CLUSTER_ROOT: dir, PATH: wal + ':' + (process.env.PATH ?? ''),
    POSTGRES_USER: 'taskcup', POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'taskcup_test',
  };
  delete env.TEST_DB_CLUSTERS;
  delete env.TEST_DB_DEFAULT_CLUSTERS;
  return { dir, script, env, markClean };
}

test('test-db startup retains existing clusters when no cluster count is explicit', async t => {
  const { dir, script, env, markClean } = await clusterWorkspace(t);
  const expected = [...await readdir(dir), 'ready'].sort();
  for (const config of [env, { ...env, TEST_DB_CLUSTERS: '', TEST_DB_DEFAULT_CLUSTERS: '2' }]) {
    await markClean();
    const start = await runProcess(t, 'sh', [script], config);
    assert.equal(start.code, 0, start.output);
    assert.deepEqual((await readdir(dir)).sort(), expected, 'implicit cluster counts must preserve existing data');
    assert.doesNotMatch(start.output, /removed.*cluster|recreating/i);
  }
});

test('test-db startup removes only stopped surplus cluster directories and logs each removal', async t => {
  const { dir, script, env } = await clusterWorkspace(t);
  const start = await runProcess(t, 'sh', [script], { ...env, TEST_DB_CLUSTERS: '2' });
  assert.equal(start.code, 0, start.output);
  assert.deepEqual((await readdir(dir)).sort(), ['5432', '5433', '5435', '5436', '5438-other', 'other', 'ready', 'startup.sh', 'wal']);
  assert.match(start.output, /removed.*5434/i);
  assert.match(start.output, /removed.*5437/i);
});
