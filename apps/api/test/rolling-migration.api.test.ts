import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../src/bootstrap';
import { assertImageAdmitted } from '../src/core/release-compatibility';
import { migrate } from '../src/migrate';
import { createTestServer } from './harness';

const additive = '3752_cluster_node_diagnostics.sql';

test('outbox notifications can migrate while an old replica serves traffic', async t => {
  const migration = '4407_core_outbox_notify.sql';
  const f = await createTestServer(undefined, undefined, '4407', async pool => {
    assert.equal(await recorded(pool, migration), false);
    await pool.query("INSERT INTO cluster_nodes(release,state) VALUES('scheduler-leases','ready')");
    await pool.query("INSERT INTO outbox_events(type,payload) VALUES('test.oldReplica','{}')");
    // Later schema work is not classified for a rolling upgrade. It runs after the old replica drains.
    await migrate(pool, '4411', {rolling:true});
    assert.equal(await recorded(pool, migration), true);
    await pool.query("UPDATE cluster_nodes SET state='draining' WHERE release='scheduler-leases'");
  });
  t.after(() => f.close());
  const {rows} = await f.db.pool.query<{tgname:string}>(`SELECT tgname FROM pg_trigger
    WHERE NOT tgisinternal AND tgname IN ('outbox_events_notify','outbox_replay_notify') ORDER BY tgname`);
  assert.deepEqual(rows.map(row => row.tgname), ['outbox_events_notify','outbox_replay_notify']);
});

test('rolling migration refuses the cluster scheduler upgrade even when only declared expand steps are pending', async t => {
  let result: {before:string[];after:string[];outcome:string;leaseTable:string|null} | undefined;
  const f = await createTestServer(async () => {
    const pool = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const ledger = async () => (await pool.query<{name:string}>('SELECT name FROM taskcup_migrations ORDER BY name')).rows.map(row=>row.name);
      const before = await ledger();
      const outcome = await migrate(pool,undefined,{rolling:true}).then(
        () => 'Rolling upgrade unexpectedly accepted',
        (error:unknown) => String(error),
      );
      const {rows:[schema]} = await pool.query<{leaseTable:string|null}>(
        `SELECT to_regclass('scheduler_leases') AS "leaseTable"`,
      );
      result = {before,after:await ledger(),outcome,leaseTable:schema!.leaseTable};
    } finally {
      await pool.end();
    }
    return createApp();
  },undefined,'3751');
  t.after(() => f.close());
  assert.ok(result);
  assert.ok(result.before.includes('3750_cluster_nodes.sql'));
  assert.match(result.outcome,/Rolling upgrade from cluster to scheduler-leases requires maintenance/);
  assert.deepEqual(result.after,result.before);
  assert.equal(result.leaseTable,null);
});

test('rolling migration refuses unclassified schema work and applies a declared expand step', async t => {
  const f = await createTestServer();
  t.after(() => f.close());
  const {rows:[first]} = await f.db.pool.query<{name:string}>(
    'SELECT name FROM taskcup_migrations ORDER BY name LIMIT 1',
  );
  assert.ok(first);
  const offline = first.name;
  await f.db.pool.query('DELETE FROM taskcup_migrations WHERE name=$1', [offline]);
  await assert.rejects(migrate(f.db.pool,undefined,{rolling:true}),
    new RegExp('Not approved for rolling migration: '+offline.replaceAll('.','\\.')));
  assert.equal((await f.db.pool.query('SELECT 1 FROM taskcup_migrations WHERE name=$1',[offline])).rowCount,0);
  await f.db.pool.query('INSERT INTO taskcup_migrations(name) VALUES ($1)',[offline]);
  // Simulate the previous schema. Existing tables are retained during expand.
  await f.db.pool.query('ALTER TABLE cluster_nodes DROP COLUMN diagnostics');
  await f.db.pool.query('DELETE FROM taskcup_migrations WHERE name=$1',[additive]);
  await migrate(f.db.pool,undefined,{rolling:true});
  assert.equal((await f.db.pool.query('SELECT 1 FROM taskcup_migrations WHERE name=$1',[additive])).rowCount,1);
  assert.equal((await f.db.pool.query('SELECT diagnostics FROM cluster_nodes LIMIT 0')).fields[0]?.name,'diagnostics');
  await migrate(f.db.pool,undefined,{rolling:true});
});

test('transfer report values and web links can migrate while an old replica serves traffic', async t => {
  const f = await createTestServer(undefined, undefined, '4620', async pool => {
    await pool.query("INSERT INTO cluster_nodes(release,state) VALUES('scheduler-leases','ready')");
    await migrate(pool, '4625', {rolling:true});
    for (const name of ['4620_peer_sync_report_values.sql','4621_peer_sync_web_links.sql','4622_peer_sync_cutover_pages.sql','4623_peer_sync_parent_links.sql',
      '4624_peer_sync_external_people.sql']) assert.equal(await recorded(pool, name), true);
    await pool.query("UPDATE cluster_nodes SET state='draining' WHERE release='scheduler-leases'");
  });
  t.after(() => f.close());
  // The previous release names the columns it writes, so a new one must not be required.
  const {rows} = await f.db.pool.query<{required:boolean}>(`SELECT attnotnull AND NOT atthasdef AS required FROM pg_attribute
    WHERE attrelid='peer_project_reports'::regclass AND attname='lost_values'`);
  assert.deepEqual(rows, [{required:false}]);
});

const unclassified = '3715_observability_export_source_scope.sql';

async function pendUnclassified(pool:Pool) {
  await pool.query(`ALTER TABLE observability_export_issues DROP CONSTRAINT observability_export_snapshot_scope,
    DROP COLUMN source_project_id, DROP COLUMN source_security_level_id`);
  await pool.query('DELETE FROM taskcup_migrations WHERE name=$1',[unclassified]);
}

async function recorded(pool:Pool, name:string) {
  return (await pool.query('SELECT 1 FROM taskcup_migrations WHERE name=$1',[name])).rowCount===1;
}

test('plain migration treats live replicas as a rolling upgrade unless maintenance is explicit', async t => {
  let result: Record<string,unknown> | undefined;
  const f = await createTestServer(async () => {
    const pool = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      await pendUnclassified(pool);
      const {rows:[replica]} = await pool.query<{id:string}>(
        "INSERT INTO cluster_nodes(release,state) VALUES('scheduler-leases','ready') RETURNING id",
      );
      const live = await migrate(pool).then(() => 'applied under traffic',(error:unknown) => String(error));
      const pendingWhileLive = !(await recorded(pool,unclassified));
      await pool.query("UPDATE cluster_nodes SET seen_at=clock_timestamp()-interval '1 minute' WHERE id=$1",[replica!.id]);
      await migrate(pool);
      const afterHeartbeatExpired = await recorded(pool,unclassified);
      await pendUnclassified(pool);
      await pool.query("UPDATE cluster_nodes SET state='draining',seen_at=clock_timestamp() WHERE id=$1",[replica!.id]);
      await migrate(pool);
      const afterDrain = await recorded(pool,unclassified);
      await pendUnclassified(pool);
      await pool.query("UPDATE cluster_nodes SET state='ready',seen_at=clock_timestamp() WHERE id=$1",[replica!.id]);
      await migrate(pool,undefined,{maintenance:true});
      result = {live,pendingWhileLive,afterHeartbeatExpired,afterDrain,maintenance:await recorded(pool,unclassified)};
      await pool.query('DELETE FROM cluster_nodes WHERE id=$1',[replica!.id]);
    } finally {
      await pool.end();
    }
    return createApp();
  });
  t.after(() => f.close());
  assert.ok(result);
  assert.match(String(result.live),new RegExp('Not approved for rolling migration: '+unclassified.replaceAll('.','\\.')));
  assert.deepEqual({...result,live:undefined},
    {live:undefined,pendingWhileLive:true,afterHeartbeatExpired:true,afterDrain:true,maintenance:true});
});

const future = '3799_cluster_future_release.sql';

async function startOutcome() {
  return createApp().then(async app => {
    await app.close();
    return 'started';
  },(error:unknown) => String(error));
}

test('an image refuses to start or migrate on a schema whose newer release does not admit its family', async t => {
  let result: Record<string,string> | undefined;
  const f = await createTestServer(async () => {
    const pool = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const present = async () =>
        (await pool.query("SELECT to_regclass('taskcup_compatible_images') IS NOT NULL AS present")).rows[0].present as boolean;
      const admit = async (...families:string[]) => {
        if (!(await present())) return;
        await pool.query('DELETE FROM taskcup_compatible_images');
        await pool.query('INSERT INTO taskcup_compatible_images(family) SELECT unnest($1::text[])',[families]);
      };
      // A newer release behind a maintenance boundary admits only its own images.
      await pool.query('INSERT INTO taskcup_migrations(name) VALUES ($1)',[future]);
      await admit('next-release');
      const start = await startOutcome();
      const migration = await migrate(pool).then(() => 'migrated',(error:unknown) => String(error));
      const kept = await present()
        ? (await pool.query<{family:string}>('SELECT family FROM taskcup_compatible_images')).rows.map(row => row.family).join()
        : 'no admission list';
      // A newer rolling-compatible release keeps admitting the previous family.
      await admit('next-release','scheduler-leases');
      const rolling = await startOutcome();
      result = {start,migration,kept,rolling};
      await pool.query('DELETE FROM taskcup_migrations WHERE name=$1',[future]);
      await migrate(pool);
    } finally {
      await pool.end();
    }
    return createApp();
  });
  t.after(() => f.close());
  assert.ok(result);
  const refusal = /Release scheduler-leases cannot run on a database migrated by a newer release \(3799_cluster_future_release\.sql\)/;
  assert.match(result.start!,refusal);
  assert.match(result.migration!,refusal);
  assert.equal(result.kept,'next-release');
  assert.equal(result.rolling,'started');
  const {rows} = await f.db.pool.query<{family:string}>('SELECT family FROM taskcup_compatible_images ORDER BY family');
  assert.deepEqual(rows.map(row => row.family),['scheduler-leases']);
});

test('a cluster image is refused on the scheduler-leases schema while a scheduler-leases image is admitted', async t => {
  const f = await createTestServer();
  t.after(() => f.close());
  const applied = new Set((await f.db.pool.query<{name:string}>("SELECT name FROM taskcup_migrations WHERE name<'3754'")).rows.map(row => row.name));
  const admitted = (await f.db.pool.query<{family:string}>('SELECT family FROM taskcup_compatible_images')).rows.map(row => row.family);
  const cluster = new Set([...applied].filter(name => name < '3751'));
  assert.throws(() => assertImageAdmitted({family:'cluster',known:cluster,applied,admitted}),
    /Release cluster cannot run on a database migrated by a newer release \(3753_cluster_compatible_images\.sql\)/);
  assertImageAdmitted({family:'scheduler-leases',known:applied,applied,admitted});
});

test('a replica of release 1.3.0 keeps its transfers while the polling state of sources with a daily call limit is added', async t => {
  const migration = '4632_peer_sync_polling.sql';
  const f = await createTestServer(undefined, undefined, '4632', async pool => {
    assert.equal(await recorded(pool, migration), false);
    await pool.query("INSERT INTO cluster_nodes(release,state) VALUES('scheduler-leases','ready')");
    await migrate(pool, '4633', {rolling:true});
    assert.equal(await recorded(pool, migration), true);
    await pool.query("UPDATE cluster_nodes SET state='draining' WHERE release='scheduler-leases'");
  });
  t.after(() => f.close());
  const {rows:[column]} = await f.db.pool.query<{nullable:string;initial:string|null}>(`SELECT is_nullable AS nullable,column_default AS initial
    FROM information_schema.columns WHERE table_name='peer_project_passes' AND column_name='polling'`);
  assert.deepEqual(column, {nullable:'YES', initial:null});
});

test('a live replica keeps earlier delegated access while administrative clients gain the project feature scopes', async t => {
  const migration = '4633_oauth_feature_scope_grants.sql';
  const live = async (pool: Pool) => (await pool.query<{scopes:string[]}>('SELECT scopes FROM oauth_live_access ORDER BY scopes')).rows.map(row => row.scopes);
  const earlier = [['project:admin','read'],['read'],['write']];
  const f = await createTestServer(undefined, undefined, '4633', async pool => {
    const {rows:[user]} = await pool.query<{id:string}>("INSERT INTO users(name,email) VALUES('Диспетчер','dispatcher@example.test') RETURNING id");
    for (const scopes of [...earlier,['project:releases']]) await pool.query(`WITH app AS (
      INSERT INTO oauth_clients(owner_id,name,redirect_uris,domains,scopes,auth_method)
        VALUES($1,'Помощник','{https://app.example.test/}','{app.example.test}','{read,write,project:admin}','none') RETURNING id
    ), consent AS (INSERT INTO oauth_grants(client_id,user_id,scopes) SELECT id,$1,$2 FROM app RETURNING id),
    family AS (INSERT INTO oauth_families(grant_id,scopes) SELECT id,$2 FROM consent RETURNING id)
    INSERT INTO oauth_access_tokens(family_id,scopes,token_hash) SELECT id,$2,encode(sha256(id::text::bytea),'hex') FROM family`, [user!.id,scopes]);
    assert.deepEqual(await live(pool), earlier);
    await pool.query("INSERT INTO cluster_nodes(release,state) VALUES('scheduler-leases','ready')");
    await migrate(pool, '4634', {rolling:true});
    assert.equal(await recorded(pool, migration), true);
    await pool.query("UPDATE cluster_nodes SET state='draining' WHERE release='scheduler-leases'");
  });
  t.after(() => f.close());
  assert.deepEqual(await live(f.db.pool), [['project:admin','read'],['project:releases'],['read'],['write']]);
});

test('a live replica gains the storage for personal project sections', async t => {
  const migration = '4634_views_project_sections.sql';
  const f = await createTestServer(undefined, undefined, '4634', async pool => {
    assert.equal(await recorded(pool, migration), false);
    await pool.query("INSERT INTO cluster_nodes(release,state) VALUES('scheduler-leases','ready')");
    await migrate(pool, '4635', {rolling:true});
    assert.equal(await recorded(pool, migration), true);
    await pool.query("UPDATE cluster_nodes SET state='draining' WHERE release='scheduler-leases'");
  });
  t.after(() => f.close());
  const {rows:[table]} = await f.db.pool.query<{present:boolean}>("SELECT to_regclass('views_project_sections') IS NOT NULL AS present");
  assert.equal(table!.present, true);
});
