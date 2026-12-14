import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {access, readFile, readdir, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';

const requireApi = createRequire(new URL('./apps/api/dist/migrate.js', import.meta.url));
const {Pool} = requireApi('pg');
const db = new Pool({connectionString: process.env.DATABASE_URL});
const migration = '3798_cluster_smoke_issue_title_concurrent.sql';
const column = '3799_cluster_smoke_issue_channel.sql';

async function assertSchema(state) {
  const {rows:[schema]} = await db.query(
    `SELECT EXISTS (SELECT FROM taskcup_migrations WHERE name=$1) AS recorded,
      to_regclass('taskcup_smoke_issue_title') IS NOT NULL AS present,
      EXISTS (SELECT FROM pg_index WHERE indexrelid=to_regclass('taskcup_smoke_issue_title') AND indisvalid) AS valid,
      EXISTS (SELECT FROM taskcup_migrations WHERE name=$2) AS "columnRecorded",
      EXISTS (SELECT FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='issues' AND column_name='smoke_channel') AS "columnPresent"`,
    [migration, column],
  );
  const applied = state === 'applied';
  assert.deepEqual(schema, {recorded:applied, present:applied, valid:applied, columnRecorded:applied, columnPresent:applied},
    'Expected '+state+' migration '+migration+' and '+column);
}

// Every issue written by either release during and after the rollout must
// match the client's record and carry the expand column default.
async function assertWrites() {
  const files = (await readdir('/monitor')).filter(name => /^writes-[a-z]+\.jsonl$/.test(name));
  const expected = (await Promise.all(files.map(name => readFile('/monitor/'+name, 'utf8'))))
    .flatMap(text => text.split('\n').filter(Boolean).map(line => JSON.parse(line)));
  assert.ok(files.length === 3 && expected.length >= 6, 'Expected writes from the monitor and both replica phases');
  const project = expected[0].key.split('-')[0];
  const {rows} = await db.query(
    `SELECT p.key||'-'||i.number AS key, i.title, i.smoke_channel AS channel
     FROM issues i JOIN projects p ON p.id=i.project_id WHERE p.key=$1`,
    [project],
  );
  const stored = new Map(rows.map(row => [row.key, row]));
  for (const {key, title} of expected)
    assert.deepEqual(stored.get(key), {key, title, channel:'previous-release'}, 'Stored issue '+key);
  assert.equal(rows.length, expected.length + 1, 'Only the provisioned issue and the recorded writes exist');
  console.log('Verified '+expected.length+' issues written by both releases during and after the rolling migration');
}

async function until(check, message) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw Error(message);
}

async function roll() {
  const writer = await db.connect();
  try {
    await writer.query("SET transaction_timeout='15s'");
    await writer.query('BEGIN');
    await writer.query('LOCK TABLE issues IN ROW EXCLUSIVE MODE');
    const child = spawn(process.execPath, ['apps/api/dist/migrate.js', '--rolling'], {stdio:'inherit'});
    const completed = once(child, 'close');
    try {
      await until(async () => {
        const {rowCount} = await db.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event_type='Lock' AND query LIKE 'CREATE INDEX CONCURRENTLY IF NOT EXISTS taskcup_smoke_issue_title %'`);
        return rowCount === 1;
      }, 'Rolling migration did not wait for the in-flight issue writer');
      await writeFile('/monitor/migrating','');
      await until(() => access('/monitor/migration-checked').then(() => true, () => false),
        'No successful issue read through the edge during the migration');
    } finally {
      await writer.query('ROLLBACK');
      const [code, signal] = await completed;
      assert.equal(code, 0, 'Rolling migration failed'+(signal ? ' with '+signal : ''));
    }
  } finally {
    writer.release(true);
  }
}

const mode = process.argv[2] ?? 'serve';
try {
  if (mode === 'pending') await assertSchema('pending');
  else if (mode === 'applied') await assertSchema('applied');
  else if (mode === 'writes') await assertWrites();
  else if (mode === 'roll') {
    await assertSchema('pending');
    await roll();
    await assertSchema('applied');
    console.log('Applied '+migration+' while the previous release served issue traffic');
  } else if (mode === 'serve') await assertSchema('applied');
  else throw Error('Unknown rolling smoke mode');
} finally {
  await db.end();
}
if (mode === 'serve') await import('./apps/api/dist/main.js');
