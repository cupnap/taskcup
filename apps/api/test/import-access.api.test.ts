import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {importJobSchema,type ImportJob} from '@taskcup/shared';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const route = (f:Fixture) => `/projects/${f.main.id}/imports/jobs`;

async function submit(f:Fixture,user:IssueTestUser,mode:'import'|'preview',document:unknown) {
  const form = new FormData();
  form.set('file',new Blob([JSON.stringify(document)]),'накладные.json');
  form.set('config',JSON.stringify({format:'json',mode}));
  const job = importJobSchema.parse(await response(await fetch(f.base+route(f),{method:'POST',
    headers:{cookie:user.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form}),202));
  return route(f)+'/'+job.id;
}

async function settle(f:Fixture,user:IssueTestUser,url:string) {
  for (const until = Date.now()+600_000; Date.now()<until;) {
    const job = importJobSchema.parse(await response(await f.request(user,url),200));
    if (['ready','completed','failed','cancelled'].includes(job.state)) return job;
    await sleep(200);
  }
  assert.fail('The import did not settle');
}

const invoices = (n:number,title:string) => ({source:{id:'erp-склад'},issues:Array.from({length:n},(_,index) => ({
  sourceId:'r-'+index,title:title+' № '+(4875+index),description:'Получатель: Петров. Маршрут '+(index%293)+'.',
  labels:[index%2 ? 'склад' : 'доставка']}))});

test('Removing the importing member stops the import: nothing is created afterwards and the job is no longer visible to them',
  {timeout:900_000},async t => {
    const f = await issueFixture(t);
    const document = {issues:Array.from({length:3000},(_,index) => ({sourceId:'s-'+index,title:'Сверить накладную № '+(4875+index),
      ...(index%7 === 3 && {worklogs:[{seconds:1800,startedAt:'2025-06-20T08:00:00Z',comment:'Сверка'}]})}))};
    const url = await submit(f,f.member,'import',document);
    const id = url.split('/').at(-1);
    for (const until = Date.now()+300_000;;) {
      const {rows:[job]} = await f.db.pool.query<{state:string;created:number}>('SELECT state,created FROM import_jobs WHERE id=$1',[id]);
      assert.ok(job && job.state !== 'completed' && Date.now()<until,'The import should still be running after 150 rows');
      if (job.created >= 150) break;
      await sleep(20);
    }
    assert.equal((await f.request(f.admin,`/projects/${f.main.id}/members/${f.member.id}`,'DELETE')).status,204);
    const {rows:[mark]} = await f.db.pool.query<{now:string}>('SELECT clock_timestamp()::text AS now');
    let final:{state:string;error_code:string|null}|undefined;
    for (const until = Date.now()+120_000; Date.now()<until;) {
      ({rows:[final]} = await f.db.pool.query<{state:string;error_code:string|null}>('SELECT state,error_code FROM import_jobs WHERE id=$1',[id]));
      if (final && final.state !== 'running' && final.state !== 'queued') break;
      await sleep(200);
    }
    const {rows:[late]} = await f.db.pool.query<{count:number}>(
      'SELECT count(*)::int AS count FROM issues WHERE project_id=$1 AND created_at>$2::timestamptz',[f.main.id,mark!.now]);
    t.diagnostic(JSON.stringify({final,createdAfterRemoval:late?.count}));
    assert.deepEqual(final,{state:'failed',error_code:'IMPORT_ACCESS_REVOKED'});
    assert.equal(late?.count,0);
    assert.equal((await f.request(f.member,url)).status,404);
  });

test('Another member re-importing a named export with half of its work items hidden creates copies and leaves the hidden ones untouched',
  {timeout:900_000},async t => {
    const f = await issueFixture(t);
    const n = 240;
    const first = await settle(f,f.admin,await submit(f,f.admin,'import',invoices(n,'Накладная')));
    assert.deepEqual([first.state,first.created],['completed',n]);
    const {rows:[level]} = await f.db.pool.query<{id:string}>(
      "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',ARRAY['role:admin']) RETURNING id",[f.main.id]);
    const {rows:owned} = await f.db.pool.query<{issue_id:string;source:string}>(
      "SELECT issue_id,source FROM import_issue_sources WHERE project_id=$1 AND source LIKE 'export:%'",[f.main.id]);
    const hidden = owned.filter(row => Number(row.source.split(':id:r-')[1]) % 2 === 0).map(row => row.issue_id);
    assert.equal(hidden.length,n/2);
    await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=ANY($2::uuid[])',[level!.id,hidden]);
    const {rows:keys} = await f.db.pool.query<{key:string}>(
      "SELECT p.key||'-'||i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id WHERE i.id=ANY($1::uuid[])",[hidden]);
    const leaked = (text:string) => keys.filter(({key}) => text.includes('"'+key+'"')).length;
    const revised = invoices(n,'Уточнённая накладная');
    const preview = await settle(f,f.member,await submit(f,f.member,'preview',revised));
    assert.deepEqual(preview.sourcePlan,{create:n/2,update:n/2,skip:0,possible:0});
    assert.equal(leaked(JSON.stringify(preview)),0);
    const url = await submit(f,f.member,'import',revised);
    const imported:ImportJob = await settle(f,f.member,url);
    const report = await f.request(f.member,url+'/report');
    const reportText = await report.text();
    const {rows:[counts]} = await f.db.pool.query<{all:number;revised:number;hiddenChanged:number}>(
      `SELECT count(*)::int AS all,count(*) FILTER (WHERE title LIKE 'Уточнённая%')::int AS revised,
         count(*) FILTER (WHERE id=ANY($2::uuid[]) AND title NOT LIKE 'Накладная%')::int AS "hiddenChanged"
       FROM issues WHERE project_id=$1 AND (title LIKE 'Накладная №%' OR title LIKE 'Уточнённая накладная №%')`,[f.main.id,hidden]);
    t.diagnostic(JSON.stringify({imported:[imported.state,imported.created,imported.updated],counts}));
    assert.deepEqual([imported.state,imported.created,imported.updated,imported.report?.problemCount],['completed',n/2,n/2,0]);
    assert.deepEqual(counts,{all:n+n/2,revised:n,hiddenChanged:0});
    assert.equal(report.status,200);
    assert.equal(leaked(JSON.stringify(imported)),0);
    assert.equal(leaked(reportText),0);
  });
