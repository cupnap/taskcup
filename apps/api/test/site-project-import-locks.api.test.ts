import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maintenanceTransaction } from '../src/core/transaction-settings';
import { issueFixture, response } from './issues-fixture';
import { analyzePerfTables, disablePerfAutoAnalyze } from './perf-stats';
import { projectImportStatus, uploadProject, waitFor, waitForProjectImport } from './site-project-transfer-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const issueCount = 30000;
const sourceTables = ['issues','issue_comments'];
const uploadTables = ['site_export_project_upload_records','site_export_project_import_items'];
const gate = 912037;
const issueConfigurationLock = 8351961;
const permissionChangesLock = 740301;
type AdvisoryLock = {pid:number;objid:number;granted:boolean;blockedBy:number[]};

async function seedSource(f:Fixture) {
  const {pool} = f.db;
  await disablePerfAutoAnalyze(pool,[...sourceTables,...uploadTables]);
  await maintenanceTransaction(pool,async client=>{
    await client.query(`
      INSERT INTO issues(project_id,number,title,description,author_id,type_id,status_id,priority_id,labels)
      SELECT $1,n,(ARRAY['Сверить накладную','Проверить пломбы','Подтвердить отгрузку'])[n%3+1]||' · '||n,
        CASE WHEN n%7=0 THEN '' ELSE repeat('Сверить журнал приёмки. ',n%9+1) END,$2,t.id,s.id,p.id,
        CASE WHEN n%5=0 THEN ARRAY['сверка'] ELSE ARRAY[]::text[] END FROM generate_series(1,$3::int) n
      JOIN issue_types t ON t.project_id=$1 AND t.is_default JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
      JOIN project_issue_priorities p ON p.project_id=$1 AND p.is_default`,[f.main.id,f.admin.id,issueCount]);
    await client.query(`INSERT INTO issue_comments(issue_id,author_id,body) SELECT id,$2,repeat('Расхождений нет. ',1+number%4)
      FROM issues WHERE project_id=$1 AND number%7<>0`,[f.main.id,f.member.id]);
    await client.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1',[f.main.id,issueCount]);
  });
}

async function observeLocks(f:Fixture) {
  return (await f.db.pool.query<AdvisoryLock>(`
    SELECT l.pid,l.objid,l.granted,pg_blocking_pids(l.pid) AS "blockedBy"
    FROM pg_locks l JOIN pg_stat_activity a USING(pid)
    WHERE a.datname=current_database() AND l.locktype='advisory' AND l.classid=0 AND l.objid=ANY($1::oid[])
    ORDER BY l.objid,l.pid,l.granted`,[[gate,issueConfigurationLock,permissionChangesLock]])).rows;
}

for (const mode of ['stale','fresh'] as const) test('30k project import leaves global-field removal and neighboring writes available ('+mode+')',
{timeout:240000},async t=>{
  const f = await issueFixture(t);
  const {pool} = f.db;
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await seedSource(f);
  const neighbor = await f.project('OTHER');
  const issue = await response<{key:string}>(await f.request(f.admin,'/projects/'+neighbor.id+'/issues','POST',{
    title:'Сверка другого склада',
  }),201);
  const field = await response<{id:string}>(await f.request(f.admin,'/custom-fields','POST',{kind:'text',name:'Временная отметка'}),201);
  const target = await f.project('CARGO');
  await analyzePerfTables(pool,mode,sourceTables);
  const upload = await uploadProject(f,target.id);
  await analyzePerfTables(pool,mode,uploadTables);
  // Block the first insert after several committed batches without asking the worker to sleep.
  await pool.query(`
    CREATE FUNCTION transfer_test_pause_import_batch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.project_id=TG_ARGV[0]::uuid AND NEW.number=601 THEN
        PERFORM set_config('lock_timeout','0',true);
        PERFORM pg_advisory_xact_lock(0,${gate});
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER transfer_test_pause_import_batch BEFORE INSERT ON issues FOR EACH ROW
      EXECUTE FUNCTION transfer_test_pause_import_batch('${target.id}')`);
  const blocker = await pool.connect();
  let job:Awaited<ReturnType<typeof upload.start>>|undefined;
  try {
    const {rows:[owner]} = await blocker.query<{pid:number}>('SELECT pg_backend_pid() AS pid FROM pg_advisory_lock(0,$1)',[gate]);
    assert.ok(owner);
    const queued = await upload.start();
    job = queued;
    const paused = await waitFor('blocked batch with committed project import progress',30000,async()=>{
      const current = await projectImportStatus(f,target.id,queued.id);
      assert.notEqual(current.state,'failed',current.errorCode ?? 'Project import failed');
      if (current.state!=='running' || current.processed<600) return;
      const locks = await observeLocks(f);
      const worker = locks.find(row=>row.objid===gate && !row.granted && row.blockedBy.includes(owner.pid));
      if (worker) return {worker,locks};
    },20);
    t.diagnostic('Advisory locks during issue insert '+JSON.stringify(paused.locks));
    assert.deepEqual(paused.locks.filter(lock=>lock.pid===paused.worker.pid && lock.granted && lock.objid!==gate),[]);
    await response(await f.request(f.admin,'/custom-fields/'+field.id,'DELETE'),204);
    const edit = await response<{title:string}>(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{title:'Сверка завершена'}),200);
    assert.equal(edit.title,'Сверка завершена');
    assert.ok((await observeLocks(f)).some(lock=>lock.pid===paused.worker.pid && !lock.granted && lock.blockedBy.includes(owner.pid)),
      'Both writes must complete while the same import batch is blocked');
    assert.equal((await projectImportStatus(f,target.id,queued.id)).state,'running');
  } finally {
    try { await blocker.query('SELECT pg_advisory_unlock(0,$1)',[gate]); }
    finally { blocker.release(); }
  }
  assert.ok(job);
  const done = await waitForProjectImport(f,target.id,job.id,120000);
  assert.equal(done.processed,done.total);
  const {rows:[restored]} = await pool.query('SELECT count(*)::int AS issues FROM issues WHERE project_id=$1',[target.id]);
  assert.deepEqual(restored,{issues:issueCount});
});
