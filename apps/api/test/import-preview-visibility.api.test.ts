import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {importJobSchema} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {submit, settle} from './import-preview-fixture';

test('A ready preview stops exposing a match if the same actor loses access to the matching issue', {timeout:300_000},async t => {
  const f = await issueFixture(t);
  const document = {source:{id:'logistics-estimates'},issues:[{sourceId:'warehouse-52',title:'Реестр затрат на склад'}]};
  const imported = await settle(f,f.member,await submit(f,f.member,document,'json','import'));
  assert.equal(imported.created,1);
  const url = await submit(f,f.member,{...document,issues:[{...document.issues[0],title:'Уточнить реестр затрат'}]},'json','preview');
  const before = await settle(f,f.member,url);
  assert.equal(before.sourcePlan?.update,1);
  const issueKey = before.sourceWarnings[0]!.issueKey;
  assert.equal((await f.request(f.member,'/issues/'+issueKey)).status,200);
  const {rows:[level]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',ARRAY['role:admin']) RETURNING id",[f.main.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE project_id=$2 AND number=$3',[level!.id,f.main.id,Number(issueKey.split('-')[1])]);
  const out = await f.request(f.member,'/issues/'+issueKey);
  const absent = await f.request(f.member,'/issues/'+f.main.key+'-2147483647');
  assert.deepEqual([out.status,await out.text()],[absent.status,await absent.text()]);
  const current = importJobSchema.parse(await response(await f.request(f.member,url),200));
  const unknown = url.replace(/[^/]+$/,randomUUID());
  const hidden = await f.request(f.outsider,url);
  const missing = await f.request(f.outsider,unknown);
  assert.equal(hidden.status,404);
  assert.deepEqual([hidden.status,await hidden.text()],[missing.status,await missing.text()]);
  const bad = await f.request(f.member,url.replace(/[^/]+$/,'broken'));
  assert.ok(bad.status>=400 && bad.status<500);
  t.diagnostic(JSON.stringify({before:before.sourceWarnings,after:current.sourceWarnings,plan:current.sourcePlan,issueAfter:out.status,
    jobAsOutsider:hidden.status,badId:bad.status}));
  assert.deepEqual(current.sourceWarnings,[]);
  assert.deepEqual(current.sourcePlan,{create:1,update:0,skip:0,possible:0});
  await f.db.pool.query('UPDATE issues SET security_level_id=NULL WHERE project_id=$1 AND number=$2',
    [f.main.id,Number(issueKey.split('-')[1])]);
  const restored = importJobSchema.parse(await response(await f.request(f.member,url),200));
  assert.deepEqual(restored.sourceWarnings,before.sourceWarnings);
  assert.deepEqual(restored.sourcePlan,before.sourcePlan);

  await f.db.pool.query('UPDATE import_jobs SET source_warnings=$2 WHERE id=$1',
    [before.id,JSON.stringify(before.sourceWarnings)]);
  const legacy = importJobSchema.parse(await response(await f.request(f.member,url),200));
  assert.deepEqual([legacy.sourceWarnings,legacy.sourcePlan],[[],null]);
});

for (const [legacy,n] of [[false,160],[true,160],[true,80]] as const) test(
  `A ready ${legacy ? 'legacy ' : ''}preview of ${n} matches rechecks hidden issues`,{timeout:300_000},async t => {
  const f = await issueFixture(t);
  const document = (title:string) => ({source:{id:'erp-склад'},issues:Array.from({length:n},(_,index) =>
    ({sourceId:'r-'+index,title:title+' № '+(4875+index),description:'Получатель: Петров. Маршрут '+(index%293)+'.'}))});
  const imported = await settle(f,f.member,await submit(f,f.member,document('Накладная'),'json','import'));
  assert.equal(imported.created,n);
  const url = await submit(f,f.member,document('Уточнённая накладная'),'json','preview');
  const before = await settle(f,f.member,url);
  assert.deepEqual(before.sourcePlan,{create:0,update:n,skip:0,possible:0});
  assert.equal(before.sourceWarnings.length,Math.min(n,100));
  if (legacy) {
    // Older ready jobs stored these entries only in source_warnings.
    await f.db.pool.query('DELETE FROM import_job_source_matches WHERE job_id=$1 AND match_no<100',[before.id]);
    const {rows:[stored]} = await f.db.pool.query<{count:number;first:number|null}>(
      'SELECT count(*)::int AS count,min(match_no) AS first FROM import_job_source_matches WHERE job_id=$1',[before.id]);
    assert.deepEqual(stored,n > 100 ? {count:n-100,first:100} : {count:0,first:null});
  }
  const {rows:[level]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',ARRAY['role:admin']) RETURNING id",[f.main.id]);
  const hide = async (row:number) => {
    const {rows:[source]} = await f.db.pool.query<{issue_id:string}>(
      'SELECT issue_id FROM import_issue_sources WHERE project_id=$1 AND source LIKE $2',[f.main.id,'export:%:id:r-'+row]);
    await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level!.id,source!.issue_id]);
  };
  await hide(n-10);
  const past = importJobSchema.parse(await response(await f.request(f.member,url),200));
  await hide(10);
  const both = importJobSchema.parse(await response(await f.request(f.member,url),200));
  const fresh = await settle(f,f.member,await submit(f,f.member,document('Уточнённая накладная'),'json','preview'));
  t.diagnostic(JSON.stringify({past:past.sourcePlan,both:both.sourcePlan,fresh:fresh.sourcePlan}));
  assert.deepEqual(past.sourcePlan,{create:1,update:n-1,skip:0,possible:0});
  assert.deepEqual(both.sourcePlan,{create:2,update:n-2,skip:0,possible:0});
  assert.deepEqual(both.sourcePlan,fresh.sourcePlan);
  assert.equal(both.sourceWarnings.length,n > 100 ? 99 : n-2);
  assert.ok(both.sourceWarnings.every(warning => warning.issueKey !== before.sourceWarnings[10]?.issueKey));
});
