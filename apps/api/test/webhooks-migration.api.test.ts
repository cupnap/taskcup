import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../src/migrate';

test('building the webhook history index permits concurrent history writes', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString:url.toString()});
  const name = 'taskcup_case_'+randomUUID().replaceAll('-','');
  url.pathname = '/'+name;
  const pool = new Pool({connectionString:url.toString()});
  try {
    await admin.query('CREATE DATABASE '+name);
    await pool.query(`
      CREATE TABLE history_index_locks(mode text);
      CREATE FUNCTION observe_index_build() RETURNS event_trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT FROM pg_event_trigger_ddl_commands()
                   WHERE object_identity='public.webhook_issue_changes') THEN
          INSERT INTO history_index_locks VALUES ('observed');
          INSERT INTO history_index_locks SELECT mode FROM pg_locks
          WHERE pid=pg_backend_pid() AND relation='issue_history'::regclass AND granted;
        END IF;
      END $$;
      CREATE EVENT TRIGGER watch_history ON ddl_command_end WHEN TAG IN ('CREATE INDEX')
      EXECUTE FUNCTION observe_index_build();
    `);
    // Both replicas may run their migration command during an upgrade.
    const runs = await Promise.allSettled([migrate(pool),migrate(pool)]);
    for (const run of runs) if (run.status === 'rejected') throw run.reason;
    const {rows} = await pool.query<{mode:string}>('SELECT mode FROM history_index_locks');
    assert.ok(rows.length,'observed the index build');
    const conflicting = ['ShareLock','ShareRowExclusiveLock','ExclusiveLock','AccessExclusiveLock'];
    assert.deepEqual(rows.map(row => row.mode).filter(mode => conflicting.includes(mode)),[],
      'the index build must permit the RowExclusiveLock taken by history writers');
    assert.equal((await pool.query("SELECT indisvalid FROM pg_index WHERE indexrelid='webhook_issue_changes'::regclass")).rows[0].indisvalid,true);
    await migrate(pool);
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  }
});
