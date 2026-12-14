import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { issueFixture, response } from './issues-fixture';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';
import { projectImportStatus, uploadProject, waitFor } from './site-project-transfer-fixture';

const issueCount = 30000;
const tables = ['issues','query_document_issue_rows','issue_comments','issue_history','worklog_entries','issue_links'];
const uploadTables = ['site_export_project_uploads','site_export_project_upload_records','site_export_project_import_items'];
type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function seedSource(f:Fixture) {
  const {pool} = f.db;
  await disablePerfAutoAnalyze(pool,[...tables,...uploadTables]);
  await pool.query(`
    INSERT INTO issues(project_id,number,title,description,author_id,assignee_id,type_id,status_id,priority_id,
      labels,created_at,updated_at)
    SELECT $1,n,(ARRAY['Сверить накладную','Проверить пломбы','Подтвердить отгрузку','Уточнить место хранения'])[n%4+1]||' · '||n,
      CASE WHEN n%7=0 THEN '' ELSE repeat('Сверить журнал приёмки. ',n%9+1) END,
      CASE WHEN n%4<2 THEN $2::uuid ELSE $3::uuid END,CASE WHEN n%3<>0 THEN $3::uuid END,t.id,s.id,p.id,
      CASE WHEN n%5=0 THEN ARRAY['отгрузка','сверка'] ELSE ARRAY[]::text[] END,
      now()-(n%365)*interval '1 day',now()-greatest(n%365-n%13,0)*interval '1 day'
    FROM generate_series(1,$4::int) n
    JOIN issue_types t ON t.project_id=$1 AND t.is_default
    JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
    JOIN project_issue_priorities p ON p.project_id=$1 AND p.is_default`,
  [f.main.id,f.admin.id,f.member.id,issueCount]);
  await pool.query(`
    INSERT INTO issue_comments(issue_id,author_id,body)
    SELECT id,CASE WHEN number%3=0 THEN $3::uuid ELSE $2::uuid END,
      repeat('Расхождений с накладной нет. ',number%7+1)
    FROM issues WHERE project_id=$1 AND number%7<>0`,[f.main.id,f.member.id,f.admin.id]);
  await pool.query(`
    INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment)
    SELECT id,$2,60*(number%90+1),created_at,'Проверка сопроводительных документов'
    FROM issues WHERE project_id=$1 AND number%7=0`,[f.main.id,f.member.id]);
  await pool.query(`
    INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
    SELECT id,$2,'title',to_jsonb('Запись № '||number),to_jsonb(title)
    FROM issues WHERE project_id=$1 AND number%5=0`,[f.main.id,f.admin.id]);
  await pool.query(`
    INSERT INTO issue_links(source_id,target_id,kind)
    SELECT dependent.id,first.id,'blocks'
    FROM issues dependent JOIN issues first ON first.project_id=dependent.project_id AND first.number=dependent.number-1
    WHERE dependent.project_id=$1 AND dependent.number%13=0`,[f.main.id]);
  await pool.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1',[f.main.id,issueCount]);
}

for (const mode of perfStatsModes()) test('a 30,000-issue import permits global field removal and neighboring writes ('+mode+')',
{timeout:780000},async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const neighbor = await f.project('OTHER');
  const neighborIssue = await response<{key:string}>(await f.request(f.admin,'/projects/'+neighbor.id+'/issues','POST',{
    title:'Проверить накладную соседнего склада',
  }),201);
  const patch = async (label:string) => {
    const start = performance.now();
    const result = await f.request(f.admin,'/issues/'+neighborIssue.key,'PATCH',{title:'Сверка соседнего склада · '+label});
    const body = await result.text();
    return {elapsed:performance.now()-start,status:result.status,body};
  };
  await seedSource(f);
  for (let run=1;run<=3;run++) {
    const target = await f.project('CARGOCOPY'+run);
    await analyzePerfTables(f.db.pool,mode,tables);
    const archive = await uploadProject(f,target.id);
    await analyzePerfTables(f.db.pool,mode,uploadTables);
    const disposable = await response<{id:string}>(await f.request(f.admin,'/custom-fields','POST',{
      kind:'text',name:'Временная отметка другого склада '+run,
    }),201);
    for (let warmup=0;warmup<5;warmup++) assert.equal((await patch(run+' · подготовка '+warmup)).status,200);
    const queued = await archive.start();
    const status = () => projectImportStatus(f,target.id,queued.id);
    await waitFor('first active insertion of imported issues',120000,async ()=>{
      const {rows:[current]} = await f.db.pool.query<{installing:boolean}>(`
        SELECT (EXISTS (SELECT FROM issues WHERE project_id=$1) OR EXISTS (
          SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
          AND state='active' AND query ~* 'insert[[:space:]]+into[[:space:]]+issues[[:space:]]*\\('
        )) AS installing`,[target.id]);
      return current?.installing ? true : undefined;
    },20);
    assert.equal((await status()).state,'running','The overlapping checks must start while installation is in progress');

    const samples:Awaited<ReturnType<typeof patch>>[] = [];
    let writing = true;
    const writer = (async ()=>{
      while (writing && samples.length<100) {
        const sample = await patch(run+' · '+samples.length);
        const {rows:[current]} = await f.db.pool.query<{state:string}>(
          'SELECT state FROM site_export_project_imports WHERE id=$1',[queued.id]);
        if (current?.state!=='running') break;
        samples.push(sample);
        await delay(15);
      }
    })();
    try {
      const removeStart = performance.now();
      const removal = await f.request(f.admin,'/custom-fields/'+disposable.id,'DELETE');
      const removalBody = await removal.text();
      const removeTime = performance.now()-removeStart;
      assert.equal(removal.status,204,removalBody);
      assert.equal((await status()).state,'running','The global edit must finish during installation');
      const job = await waitFor('completed 30,000-issue import',150000,async ()=>{
        const current = await status();
        assert.notEqual(current.state,'failed',current.errorCode ?? '');
        return current.state==='completed' ? current : undefined;
      });
      assert.equal(job.processed,job.total);
      t.diagnostic('Global field removal '+mode+' #'+run+' took '+removeTime.toFixed(2)+' ms');
    } finally {
      writing = false;
      await writer;
    }
    assert.ok(samples.length>=20,'Too few neighboring writes overlapped the installation');
    for (const sample of samples) assert.equal(sample.status,200,sample.body);
    const sorted = samples.map(({elapsed})=>elapsed).sort((a,b)=>a-b);
    const p95 = sorted[Math.ceil(sorted.length*.95)-1]!;
    t.diagnostic(mode+' #'+run+' · '+samples.length+' neighboring writes · p95 '+p95.toFixed(2)+' ms');
    assert.ok(p95<=300,'Neighboring write p95 exceeded 300 ms');
    const {rows:[restored]} = await f.db.pool.query<{issues:number}>(
      'SELECT count(*)::int AS issues FROM issues WHERE project_id=$1',[target.id]);
    assert.equal(restored?.issues,issueCount);
  }
});
