import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../src/bootstrap';
import {Database} from '../src/core';
import {EcosystemJobs} from '../src/modules/ecosystem-jobs';
import {createTestServer} from './harness';
import {issueFixture} from './issues-fixture';

async function waitFor(assertion:()=>Promise<boolean>) {
  const until=Date.now()+10_000;
  while (!await assertion()) {
    assert.ok(Date.now()<until,'expected queued job to reach the requested state');
    await delay(40);
  }
}

test('an active peer lease leaves capacity for Zoom in the same project',async t=>{
  const f=await issueFixture(t);
  const jobs=f.app.get(EcosystemJobs);
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  jobs.register('peer-sync.probe',async()=>held);
  let dispatched=0;
  jobs.register('incidents.zoom.probe',async()=>{dispatched=performance.now();});
  const peerRequest=randomUUID();
  try {
    await f.db.transaction(tx=>jobs.enqueue(tx,f.main.id,'peer-sync.probe',randomUUID(),peerRequest));
    await waitFor(async ()=>(await f.db.pool.query(
      'SELECT FROM ecosystem_jobs WHERE request_id=$1 AND lease_id IS NOT NULL',[peerRequest])).rowCount===1);
    const started=performance.now();
    await f.db.transaction(tx=>jobs.enqueue(tx,f.main.id,'incidents.zoom.probe',randomUUID(),randomUUID()));
    await delay(990);
    assert.ok(dispatched>0 && dispatched-started<1000,'expected Zoom dispatch within one second of admission');
  } finally {
    release();
  }
});

test('an idle integration worker wakes at commit and at a scheduled deadline',async t=>{
  const f=await issueFixture(t);
  const jobs=f.app.get(EcosystemJobs);
  const kind='queued-provider.wake-probe';
  const immediate=randomUUID(),scheduled=randomUUID();
  const dispatched=new Map<string,number>();
  jobs.register(kind,async job=>{dispatched.set(job.requestId,Date.now());});

  // Give an empty queue time to reach a much longer pause than the delivery budget.
  await delay(4100);
  const committing=await f.db.transaction(async tx=>{
    await jobs.enqueue(tx,f.main.id,kind,randomUUID(),immediate);
    await delay(1100);
    assert.equal(dispatched.has(immediate),false);
    return Date.now();
  });
  await waitFor(async ()=>dispatched.has(immediate));
  assert.ok(dispatched.get(immediate)!-committing<650,'commit wakes the worker out of idle backoff');

  const readyAt=new Date(Date.now()+1200);
  await f.db.transaction(tx=>jobs.enqueue(tx,f.main.id,kind,randomUUID(),scheduled,readyAt));
  await waitFor(async ()=>dispatched.has(scheduled));
  const lateness=dispatched.get(scheduled)!-readyAt.getTime();
  assert.ok(lateness>=0 && lateness<400,`scheduled job was dispatched ${lateness} ms after its deadline`);
});

test('integration jobs share capacity across projects, deduplicate requests and recover an expired lease',async t=>{
  const f=await issueFixture(t);
  const other=await f.project('SUPPORT');
  const jobs=f.app.get(EcosystemJobs);
  const kind='queued-provider.example';
  const subject=randomUUID();
  const slow=randomUUID(),independent=randomUUID(),recovered=randomUUID();
  const dispatches:string[]=[];
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  jobs.register(kind,async job=>{
    dispatches.push(job.requestId);
    if (job.requestId===slow && job.attempts===1) {
      await held;
      throw new Error('provider unavailable');
    }
  });
  const status=async (id:string)=>(await f.db.pool.query<{outcome:string|null;attempts:number}>(`
    SELECT outcome,attempts FROM ecosystem_jobs WHERE kind=$1 AND request_id=$2`,[kind,id])).rows[0];
  try {
    await f.db.transaction(tx=>jobs.enqueue(tx,f.main.id,kind,subject,slow));
    await waitFor(async ()=>(await status(slow))?.attempts===1);
    await f.db.transaction(async tx=>{
      await jobs.enqueue(tx,f.main.id,kind,subject,slow);
      await jobs.enqueue(tx,other.id,kind,subject,independent);
      await jobs.enqueue(tx,f.main.id,kind,subject,recovered,new Date(Date.now()+60_000));
      await tx.client.query(`UPDATE ecosystem_jobs SET attempts=1,lease_id=gen_random_uuid(),
        lease_until=clock_timestamp()-interval '1 minute',ready_at=clock_timestamp() WHERE request_id=$1`,[recovered]);
    });
    await waitFor(async ()=>(await status(independent))?.outcome==='done');
    assert.deepEqual(dispatches,[slow,independent]);
  } finally {
    release();
  }
  await waitFor(async ()=>(await status(slow))?.outcome==='done' && (await status(recovered))?.outcome==='done');
  assert.deepEqual(await status(slow),{outcome:'done',attempts:2});
  assert.deepEqual(await status(recovered),{outcome:'done',attempts:2});
});

test('upgrading dormant peers moves live pairs out of the legacy integration queue and schedules broken ones for a recheck',async t=>{
  const server=await createTestServer(async()=>{
    const app=await createApp();
    const {pool}=app.get(Database);
    const {rows:[owner]}=await pool.query<{id:string}>(`
      INSERT INTO users(name,email) VALUES('Руководитель базы снабжения','owner@example.test') RETURNING id`);
    const {rows:[project]}=await pool.query<{id:string}>(`
      INSERT INTO projects(key,name,lead_id) VALUES('SUP','Снабжение и запасные части',$1) RETURNING id`,[owner!.id]);
    const {rows:[site]}=await pool.query<{id:string}>(`
      INSERT INTO peer_sites(project_id,name,provider,base_url)
      VALUES($1,'Ремонтный склад','jira-data-center','https://warehouse.example.test') RETURNING id`,[project!.id]);
    await pool.query(`
      INSERT INTO peer_sync_configurations(site_id,enabled,sync_comments,sync_attachments,statuses,authentication,authorization_state)
      VALUES($1,false,true,false,'[]','token','configured')`,[site!.id]);
    await pool.query(`
      WITH sample AS (
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT $1,n,t.id,s.id,r.id,'Проверить поставку №'||n,$3
        FROM generate_series(1,3) n JOIN issue_types t ON t.project_id=$1 AND t.is_default
        JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=$1 AND r.is_default RETURNING id,number
      ) INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,initial,state)
      SELECT $2,id,'WARE-'||number,'latest',
        CASE number WHEN 1 THEN 'synced' WHEN 2 THEN 'remote-unavailable' ELSE 'pending' END FROM sample`,
    [project!.id,site!.id,owner!.id]);
    await pool.query('INSERT INTO ecosystem_job_owners(project_id) VALUES($1)',[project!.id]);
    assert.equal((await pool.query(`
      INSERT INTO ecosystem_jobs(project_id,kind,subject_id,request_id,ready_at)
      SELECT $1,'peer-sync.reconcile',id,gen_random_uuid(),'2030-07-14 08:35Z'
      FROM peer_sync_bindings WHERE site_id=$2 AND remote_key<>'WARE-3'`,[project!.id,site!.id])).rowCount,2);
    return app;
  },undefined,'4063');
  t.after(server.close);
  const pairs=await server.db.pool.query(`
    SELECT remote_key,state,sync_ready_at FROM peer_sync_bindings ORDER BY remote_key`);
  assert.deepEqual(pairs.rows[0],{remote_key:'WARE-1',state:'synced',sync_ready_at:new Date('2030-07-14T08:35:00Z')});
  // A broken pair is rechecked later instead of stopping for good.
  assert.equal(pairs.rows[1]?.state,'remote-unavailable');
  assert.ok(pairs.rows[1]?.sync_ready_at instanceof Date);
  assert.equal(pairs.rows[2]?.state,'pending');
  assert.ok(pairs.rows[2]?.sync_ready_at instanceof Date);
  const legacy=await server.db.pool.query(`
    SELECT outcome,finished_at IS NOT NULL AS finished FROM ecosystem_jobs WHERE kind='peer-sync.reconcile'`);
  assert.deepEqual(legacy.rows,[{outcome:'discarded',finished:true},{outcome:'discarded',finished:true}]);
});
