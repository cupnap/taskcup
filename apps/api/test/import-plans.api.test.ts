import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {importJobSchema,type ImportJob,type ImportJobInput} from '@taskcup/shared';
import {fileImportNamespace} from '../src/modules/import/source';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';
import {perfIssues,perfProject,seedPool} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';
import {captureStatements,planNodes,sequentialScans,sourcePlanWork,type Statement} from './import-plan-capture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Status = {id:string;name:string;category:string};
const key = 'IMPLAN';
const large = ['issues','query_document_issue_rows','import_issue_sources','import_job_rows','import_job_matches','import_keyed_effects',
  'import_job_source_matches','import_job_problems','issue_history','issue_comments'];
const tables = ['issues','projects','issue_comments','import_issue_sources','import_job_rows','import_jobs',
  'import_job_matches','import_job_source_matches','import_keyed_effects','import_job_problems'];
const sourceTables = /\bimport_(issue_sources|job_rows|job_matches|keyed_effects|job_problems)\b/;
const compact = ({text}:Statement) => text.replace(/\s+/g,' ').trim().slice(0,160);

async function submit(f:Fixture,user:IssueTestUser,route:string,input:ImportJobInput,document:unknown) {
  const form = new FormData();
  form.set('file',new Blob([JSON.stringify(document)]),'выгрузка.json');
  form.set('config',JSON.stringify(input));
  const request = await fetch(f.base+route,{method:'POST',headers:{
    cookie:user.cookie,origin:'http://taskcup.test','x-taskcup-request':'1',
  },body:form});
  return route+'/'+importJobSchema.parse(await response(request,202)).id;
}

async function settled(f:Fixture,path:string) {
  const id = path.split('/').at(-1);
  for (const until = Date.now()+1_200_000; Date.now()<until;) {
    const {rows:[job]} = await f.db.pool.query<{state:string;error_code:string|null;created:number;updated:number;report:ImportJob['report']}>(
      'SELECT state,error_code,created,updated,report FROM import_jobs WHERE id=$1',[id]);
    assert.ok(job && !['failed','cancelled'].includes(job.state),JSON.stringify(job));
    if (job.state === 'ready' || job.state === 'completed') return job;
    await sleep(200);
  }
  assert.fail('The import job did not settle');
}

test('Import hot paths on 200 thousand work items with earlier imports use indexes before and after ANALYZE', {timeout:7_200_000}, async t => {
  const f = await issueFixture(t,undefined,perfIssues(key,200_000));
  const project = await perfProject(f.db.pool,key);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin') ON CONFLICT DO NOTHING",[project.id,f.member.id]);
  const earlier = createHash('sha256').update('earlier export').digest('hex');
  const namespace = fileImportNamespace('json','erp-plan');
  await disablePerfAutoAnalyze(f.db.pool,tables);
  const seed = seedPool();
  try {
    await seed.query('TRUNCATE import_issue_sources');
    for (const [source,stable] of [[`'file:${earlier}:id:src-'`,null],[`'export:${namespace}:id:card-'`,namespace]] as const)
      await seed.query(`INSERT INTO import_issue_sources(project_id,source,issue_id,export_namespace,recorded_at)
        SELECT $1,${source}||number,id,$2,now()-interval '1 day' FROM issues WHERE project_id=$1`,[project.id,stable]);
    // The earlier import keeps its prepared rows, matches and problems for the retention period.
    const owner = 'project:'+project.id;
    await seed.query('INSERT INTO import_job_owners(owner_key) VALUES($1) ON CONFLICT DO NOTHING',[owner]);
    const {rows:[old]} = await seed.query<{id:string}>(
      `INSERT INTO import_jobs(actor_id,project_id,owner_key,credential,options,state,mode,digest,total,item_count,next_item,processed,created)
       VALUES($2,$1,$4,'{}','{"format":"json"}','completed','import',$3,200000,200000,200000,200000,200000) RETURNING id`,
      [project.id,f.member.id,earlier,owner]);
    for (let from = 0; from < 200_000; from += 50_000) {
      await seed.query(`INSERT INTO import_job_rows(job_id,ordinal,line,value)
        SELECT $1,n,n+2,jsonb_build_object('kind','issue','row',n+2,'issue',jsonb_build_object('sourceId','src-'||n,'title','Поставка '||n))
        FROM generate_series($2::int,$2::int+49999) n`,[old!.id,from]);
      await seed.query(`INSERT INTO import_job_problems(job_id,ordinal,problem)
        SELECT $1,n,jsonb_build_object('row',n+2,'code','INVALID_FIELD','field','title') FROM generate_series($2::int,$2::int+49999) n`,[old!.id,from]);
    }
    await seed.query(`INSERT INTO import_job_matches(job_id,reference,issue_id)
      SELECT $2,'row:'||number,id FROM issues WHERE project_id=$1`,[project.id,old!.id]);
  } finally { await seed.end(); }
  const route = `/projects/${project.id}/imports/jobs`;
  const {rows:statuses} = await f.db.pool.query<Status>(
    'SELECT id,name,category FROM issue_statuses WHERE project_id=$1 ORDER BY position',[project.id]);
  assert.ok(statuses.length >= 3 && statuses.some(status => status.category === 'done'));
  const {rows:[member]} = await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.member.id]);
  const ownStatements = (statements:readonly Statement[]) => statements.filter(statement =>
    sourceTables.test(statement.text) || /\bissues\b/.test(statement.text) && statement.values.includes(project.id));

  for (const statistics of ['stale','fresh'] as const) {
    if (statistics === 'fresh') await f.db.pool.query('ANALYZE '+tables.join(','));
    const {rows:[stats]} = await f.db.pool.query<{reltuples:number}>(
      "SELECT reltuples FROM pg_class WHERE oid='import_issue_sources'::regclass");
    if (statistics === 'stale') assert.equal(stats?.reltuples,-1);
    else assert.ok(stats!.reltuples >= 400_000);

    await t.test(`${statistics}: a dry run plans its source matches once by index and the status reads the stored plan`, async sub => {
      const overlap = {issues:Array.from({length:2000},(_,index) => ({sourceId:'src-'+(index*97+1),title:'Повтор поставки '+index}))};
      const keyed = {source:{id:'erp-plan'},issues:Array.from({length:1500},(_,index) => ({
        sourceId:'card-'+(index*131+1),title:'Сверка склада '+index,
      }))};
      const previews:Record<string,{path:string;plan:ImportJob['sourcePlan'];warnings:number}> = {};
      const validation = await captureStatements(async () => {
        for (const [name,document] of Object.entries({overlap,keyed})) {
          const path = await submit(f,f.member,route,{format:'json',mode:'preview'},document);
          assert.equal((await settled(f,path)).state,'ready');
          previews[name] = {path,plan:null,warnings:0};
        }
      });
      const status = await captureStatements(async () => {
        for (const preview of Object.values(previews)) {
          const job = importJobSchema.parse(await response(await f.request(f.member,preview.path),200));
          preview.plan = job.sourcePlan;
          preview.warnings = job.sourceWarnings.length;
        }
      });
      assert.deepEqual(previews.overlap!.plan,{create:2000,update:0,skip:0,possible:2000});
      assert.deepEqual(previews.keyed!.plan,{create:0,update:1500,skip:0,possible:0});
      assert.deepEqual([previews.overlap!.warnings,previews.keyed!.warnings],[100,100]);
      assert.deepEqual(status.statements.filter(({text}) => sourceTables.test(text)).map(compact),[],
        'The status of a finished dry run reads the stored source plan');
      const visibilityReads = status.statements.filter(({text}) => text.includes('WITH project_grant AS MATERIALIZED') ||
        text.includes('wanted(id,project_id)') || text.includes('FROM import_job_source_matches m'));
      assert.equal(visibilityReads.length,4,'Each status request rechecks every match and resolves readable sample keys in two queries');
      assert.deepEqual(await sequentialScans(f.db.pool,visibilityReads,large),[]);
      const planned = ownStatements(validation.statements);
      assert.ok(planned.some(({text}) => text.includes('import_issue_sources')),'The dry run planned no source matches');
      const sourceReads = planned.filter(({text}) => text.includes('WITH input AS MATERIALIZED') && text.includes('import_issue_sources'));
      assert.equal(sourceReads.length,4,'The source planner should query each page once');
      for (const statement of sourceReads) {
        const work = await sourcePlanWork(f.db.pool,statement);
        sub.diagnostic(JSON.stringify(work));
        assert.ok(work.rows <= 3_000 && work.blocks <= 30_000,JSON.stringify(work));
        assert.ok(work.indexes.includes('import_issue_sources_pkey') && work.indexes.includes('import_issue_sources_file_reference'));
      }
      assert.deepEqual(await sequentialScans(f.db.pool,planned,large),[]);
    });

    await t.test(`${statistics}: provider rows in every workflow status are written in batches by index`, async () => {
      const lists = statuses.map((status,index) => ({id:'l'+index,name:status.name}));
      const cards = Array.from({length:2400},(_,index) => ({
        id:statistics.padEnd(16,'0')+String(index).padStart(8,'0'),name:'Поставка '+statistics+' '+index,
        desc:index%3 ? 'Сверить накладную №'+index : '',idList:'l'+(index%lists.length),
        idMembers:index%4 ? [] : ['m1'],labels:[{name:['склад','сверка','срочно'][index%3]}],
        due:index%7 ? null : '2025-06-22T10:00:00.000Z',
      }));
      const actions = cards.filter((_,index) => index%5 === 0).map((card,index) => ({
        type:'commentCard',date:'2025-06-20T08:00:00.000Z',memberCreator:{email:member!.email},
        data:{card:{id:card.id},text:'Комментарий кладовщика '+index},
      }));
      const board = {id:statistics.padEnd(24,'b'),name:'Склад '+statistics,lists,cards,actions,
        members:[{id:'m1',email:member!.email,fullName:'Ведущий Карандашей'}]};
      const generic = {issues:Array.from({length:600},(_,index) => ({
        title:'Заявка '+statistics+' '+index,status:statuses[index%statuses.length]!.name,labels:['поставка'],
      }))};
      const written = await captureStatements(async () => {
        for (const [format,document] of [['trello',board],['json',generic]] as const) {
          const job = await settled(f,await submit(f,f.member,route,{format,mode:'import'},document));
          assert.equal(job.state,'completed');
          assert.equal(job.report?.problemCount,0,JSON.stringify(job.report?.problems));
        }
      });
      const {rows:placed} = await f.db.pool.query<{name:string;count:number;resolved:number}>(
        `SELECT s.name,count(*)::int AS count,count(i.resolved_at)::int AS resolved
         FROM issues i JOIN issue_statuses s ON s.id=i.status_id
         WHERE i.project_id=$1 AND i.number>$2 AND (i.title LIKE $3 OR i.title LIKE $4) GROUP BY s.name`,
        [project.id,project.lastNumber,'Поставка '+statistics+' %','Заявка '+statistics+' %']);
      const expected = statuses.map((status,index) => ({name:status.name,
        count:cards.filter((_,card) => card%lists.length === index).length+generic.issues.filter((_,row) => row%statuses.length === index).length,
        resolved:0})).map(row => ({...row,resolved:statuses.find(status => status.name === row.name)!.category === 'done' ? row.count : 0}));
      assert.deepEqual(placed.sort((left,right) => left.name.localeCompare(right.name)),
        expected.sort((left,right) => left.name.localeCompare(right.name)));
      const inserts = written.statements.filter(({text}) => /INSERT INTO issues\(id,project_id,number/.test(text)).length;
      assert.ok(inserts <= 60,`${inserts} issue inserts for 3000 rows: rows were written one by one`);
      assert.deepEqual(await sequentialScans(f.db.pool,ownStatements(written.statements),large),[]);
    });

    await t.test(`${statistics}: a keyed re-export finds earlier sources by key and the report pages by index`, async () => {
      const again = {source:{id:'erp-plan'},issues:Array.from({length:300},(_,index) => ({
        sourceId:'card-'+(index*211+5),title:'Сверка склада '+statistics+' v2 '+index,
      }))};
      const broken = {issues:Array.from({length:400},(_,index) => ({title:index%2 ? '' : 'Без ошибок '+index}))};
      const keyed = await captureStatements(async () => {
        const job = await settled(f,await submit(f,f.member,route,{format:'json',mode:'import'},again));
        assert.deepEqual([job.updated,job.created],[300,0]);
        const failed = await submit(f,f.member,route,{format:'json',mode:'preview'},broken);
        const problems = (await settled(f,failed)).report?.problemCount ?? 0;
        assert.ok(problems >= 200,`${problems} problems for 200 rows without a title`);
        const report = await f.request(f.member,failed+'/report');
        assert.equal(report.status,200);
        assert.equal((JSON.parse(await report.text()) as {problems:unknown[]}).problems.length,problems);
      });
      assert.ok(keyed.statements.some(({text}) => text.includes('import_job_problems')));
      assert.deepEqual(await sequentialScans(f.db.pool,ownStatements(keyed.statements),large),[]);
    });
  }
});

test('Ready previews of 12,000 and 200,000 matches use bounded indexed reads before and after ANALYZE',
  {timeout:1_800_000},async t => {
    const f = await issueFixture(t,undefined,perfIssues(key,200_000));
    const project = await perfProject(f.db.pool,key);
    const statisticsTables = ['import_job_source_matches','issues','projects','permission_levels','permission_rules'];
    await disablePerfAutoAnalyze(f.db.pool,statisticsTables);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin') ON CONFLICT DO NOTHING",[project.id,f.member.id]);
    const {rows:sample} = await f.db.pool.query<{id:string;number:number}>(
      'SELECT id,number FROM issues WHERE project_id=$1 ORDER BY number LIMIT 100',[project.id]);
    assert.equal(sample.length,100);
    const first = sample[0]!;
    const warnings = sample.map(({id,number}) => ({line:number-first.number+1,projectId:project.id,issueId:id,priority:3}));
    const owner = 'project:'+project.id;
    await f.db.pool.query('INSERT INTO import_job_owners(owner_key) VALUES($1) ON CONFLICT DO NOTHING',[owner]);
    const jobs = new Map<number,string>();
    for (const n of [12_000,200_000,200_000,200_000]) {
      const {rows:[job]} = await f.db.pool.query<{id:string}>(
        `INSERT INTO import_jobs(actor_id,project_id,owner_key,credential,options,state,mode,total,item_count,next_item,processed,created,
          source_plan,source_warnings)
         VALUES($2,$1,$3,'{}','{"format":"json"}','ready','preview',$4,$4,0,0,0,$5,$6) RETURNING id`,
        [project.id,f.member.id,owner,n,{create:0,update:n,skip:0,possible:0},JSON.stringify(warnings)],
      );
      if (!jobs.has(n)) jobs.set(n,job!.id);
      await f.db.pool.query(`INSERT INTO import_job_source_matches(job_id,match_no,line,project_id,issue_id,priority)
        SELECT $2,number-$4,number-$4+1,project_id,id,3 FROM issues WHERE project_id=$1 AND number >= $4 AND number < ($4+$3::int)`,
      [project.id,job!.id,n,first.number]);
    }
    const {rows:[total]} = await f.db.pool.query<{count:number}>('SELECT count(*)::int AS count FROM import_job_source_matches');
    assert.equal(total?.count,612_000);
    const {rows:[level]} = await f.db.pool.query<{id:string}>(
      "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',ARRAY['user:'||$2::text]) RETURNING id",
      [project.id,project.ownerId]);
    const hidden = await f.db.pool.query(
      'UPDATE issues SET security_level_id=$2 WHERE project_id=$1 AND number=$3 AND author_id<>$4',
      [project.id,level!.id,first.number+100_000,f.member.id]);
    assert.equal(hidden.rowCount,1);
    for (const stats of ['stale','fresh']) {
      if (stats === 'fresh') await f.db.pool.query('ANALYZE '+statisticsTables.join(','));
      const {rows:[statistics]} = await f.db.pool.query<{reltuples:number}>(
        "SELECT reltuples FROM pg_class WHERE oid='import_job_source_matches'::regclass");
      if (stats === 'stale') assert.equal(statistics?.reltuples,-1);
      else assert.ok(statistics!.reltuples >= 600_000);
      for (const [n,id] of jobs) await t.test(`${stats}: ${n} matches among 612,000`,async sub => {
        const path = `/projects/${project.id}/imports/jobs/${id}`;
        const read = await captureStatements(async () => importJobSchema.parse(await response(await f.request(f.member,path),200)));
        const visibility = read.statements.filter(({text}) => /import_job_source_matches|WITH project_grant AS MATERIALIZED|wanted\(id,project_id\)/.test(text));
        assert.ok(visibility.length <= 3,`${visibility.length} queries for ready preview`);
        const hiddenMatches = n === 200_000 ? 1 : 0;
        assert.deepEqual(read.value.sourcePlan,{create:hiddenMatches,update:n-hiddenMatches,skip:0,possible:0});
        assert.equal(read.value.sourceWarnings.length,100);
        const aggregate = visibility.find(({text}) => text.includes('FROM import_job_source_matches m'));
        assert.ok(aggregate,'Ready preview did not recheck stored matches');
        const plan = await planNodes(f.db.pool,aggregate);
        const scans = plan.filter(node => node['Node Type'] === 'Seq Scan' && large.includes(node['Relation Name'] ?? ''));
        const sorts = plan.filter(node => node['Node Type'].includes('Sort')).map(node =>
          (node.Plans ?? []).reduce((rows,input) => rows+(input['Actual Rows'] ?? 0),0));
        const indexes = plan.flatMap(node => node['Index Name'] ? [node['Index Name']] : []);
        sub.diagnostic(JSON.stringify({scans:scans.map(node => node['Relation Name']),sorts,indexes,queries:visibility.length}));
        assert.deepEqual(scans,[]);
        assert.ok(indexes.includes('import_job_source_matches_pkey'));
        assert.ok(sorts.every(rows => rows <= 4096),`Too many input rows for a match sort: ${sorts}`);
      });
    }
  });
