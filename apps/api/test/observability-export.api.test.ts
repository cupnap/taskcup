import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ObservabilityExport } from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { issueFixture, rejected, response } from './issues-fixture';

const route = '/admin/observability/exports';
const future = () => new Date(Date.now() + 60_000).toISOString();

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[ [f.admin.id,f.outsider.id] ]);
  const create = (input: unknown = {}) => f.request(f.admin,route,'POST',input).then(r=>response<ObservabilityExport>(r,201));
  const read = (id: string) => f.request(f.admin,route+'/'+id).then(r=>response<ObservabilityExport>(r,200));
  const download = (id: string) => f.request(f.admin,route+'/'+id+'/download');
  const release = (id: string) => f.db.pool.query("UPDATE observability_exports SET scheduled_at=statement_timestamp() WHERE id=$1",[id]);
  const until = async (id: string, state: ObservabilityExport['state']) => {
    for (let attempts = 0; attempts < 100; attempts++) {
      const job = await read(id);
      if (job.state === state) return job;
      if (['cancelled','completed','failed'].includes(job.state)) assert.equal(job.state,state,JSON.stringify(job));
      await delay(50);
    }
    assert.fail('scheduled export did not reach '+state+': '+JSON.stringify(await read(id)));
  };
  const issue = (title: string, projectId = f.main.id) => f.request(f.admin,'/projects/'+projectId+'/issues','POST',{title})
    .then(r=>response<{id:string;key:string}>(r,201));
  return {...f,create,read,download,release,until,issue};
}

test('BI scheduler resumes stored CSV rows, protects spreadsheets and rechecks project and issue access at download', async t => {
  const f = await fixture(t);
  const title = '=СУММ("грузы",1)';
  const plain = await f.issue(title);
  const restricted = await f.issue('Строго ограниченная карточка');
  const block = await f.project('DEPOT');
  await f.issue('Внутренний маршрут склада',block.id);
  const unrelatedOwner = await f.project('HIDDEN',f.outsider);
  await f.issue('Внутренний заказ друга');
  const archived = await f.project('OLD');
  await f.issue('Закрытый склад',archived.id);
  await f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1',[archived.id]);
  await f.db.pool.query("UPDATE issues SET updated_at=now()-interval '1 year' WHERE title='Внутренний заказ друга'");
  const since = new Date(Date.now()-86400_000).toISOString();

  for (const projectId of [randomUUID(),unrelatedOwner.id,archived.id])
    await rejected(await f.request(f.admin,route,'POST',{projectIds:[projectId]}),404,'NOT_FOUND');
  const scheduled = await f.create({since,runAt:future()});
  assert.equal(scheduled.state,'queued');
  await rejected(await f.download(scheduled.id),409,'OBSERVABILITY_EXPORT_NOT_READY');
  const { ExportWorker } = await import('../src/modules/observability-export/worker');
  await f.app.get(ExportWorker).onModuleDestroy();
  // Leave the first batch committed exactly as it would be before an interrupted run.
  const {rows:[first]} = await f.db.pool.query<{id:string;number:number}>(`SELECT id,number FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id LIMIT 1`,
    [[plain.id,restricted.id]]);
  assert.ok(first);
  const escapedTitle = first.id === plain.id ? `"'=СУММ(""грузы"",1)"` : 'Строго ограниченная карточка';
  const persisted = `${f.main.key}-${first.number},${f.main.key},${escapedTitle},,,,,,,,,,[]\r\n`;
  await f.db.pool.query(`INSERT INTO observability_export_issues(export_id,issue_id,source_project_id,csv_row) VALUES($1,$2,$3,$4)`,
    [scheduled.id,first.id,f.main.id,persisted]);
  await f.db.pool.query(`UPDATE observability_exports SET state='running',started_at=statement_timestamp(),
    lease_until=statement_timestamp()-interval '1 minute',cursor=$2,row_count=1 WHERE id=$1`,[scheduled.id,first.id]);
  await f.release(scheduled.id);
  const replica = await createApp();
  let ready: ObservabilityExport;
  try {
    await replica.init();
    ready = await f.until(scheduled.id,'completed');
  } finally {
    await replica.close();
  }
  // The other project's UUID may sort before the interrupted checkpoint.
  assert.ok(ready.rowCount >= 2 && ready.rowCount <= 3,JSON.stringify(ready));

  const policy = {name:'Внутренние маршруты',blocks:['export'],projectIds:[block.id],exceptProjectIds:[],classifications:[]};
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([policy])]);
  const {rows:[level]} = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Для владельца поставки',$2) RETURNING id`,[f.main.id,['user:'+f.member.id]]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level!.id,restricted.id]);
  await rejected(await f.request(f.outsider,route+'/'+ready.id),404,'NOT_FOUND');
  await rejected(await f.request(f.outsider,route+'/'+ready.id+'/download'),404,'NOT_FOUND');
  const csv = await f.download(ready.id);
  assert.equal(csv.status,200);
  assert.match(csv.headers.get('content-type') ?? '',/^text\/csv/);
  assert.match(csv.headers.get('cache-control') ?? '',/no-store/);
  assert.match(csv.headers.get('content-disposition') ?? '',/attachment/);
  const body = await csv.text();
  assert.match(body,/"'=СУММ\(""грузы"",1\)"/);
  assert.doesNotMatch(body,/Строго ограниченная|Внутренний маршрут|Внутренний заказ друга|Закрытый склад/);
  const audit = await response<{items:{objectId:string;details:{method:string}}[]}>(
    await f.request(f.admin,'/admin/audit?action=observability.export'),200);
  assert.ok(audit.items.some(row=>row.objectId===ready.id && row.details.method==='GET'));
  await f.db.pool.query("UPDATE observability_exports SET finished_at=now()-interval '8 days' WHERE id=$1",[ready.id]);
  await rejected(await f.download(ready.id),404,'NOT_FOUND');
});

test('review: completed BI downloads freeze values and recheck visibility', async t => {
  const f = await fixture(t);
  const issue = await f.issue('Первоначальное название склада');
  const moved = await f.issue('График разгрузки закрытого склада');
  const lower = await f.issue('Секрет из прежнего уровня доступа');
  const {rows:[originalLevel]} = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Для команды склада',$2) RETURNING id`,[f.main.id,['user:'+f.admin.id]]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[originalLevel!.id,lower.id]);
  const destination = await f.project('DEST');
  const target = await f.issue('Открытый график общего склада',destination.id);
  const job = await f.create({projectIds:[f.main.id,destination.id]});
  await f.until(job.id,'completed');
  const before = await (await f.download(job.id)).text();
  assert.match(before,/Первоначальное название склада/);
  assert.match(before,/График разгрузки закрытого склада/);
  assert.match(before,/Секрет из прежнего уровня доступа/);
  await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{title:'Уточнённое название склада'}),200);
  assert.equal(await (await f.download(job.id)).text(),before);
  const {rows:[level]} = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Для владельца поставки',$2) RETURNING id`,[f.main.id,['user:'+f.member.id]]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level!.id,issue.id]);
  // A move can leave the current issue visible while its stored source values remain privileged.
  await f.db.pool.query(`UPDATE issues moving SET project_id=dest.project_id,status_id=dest.status_id,type_id=dest.type_id,number=dest.number+100
    FROM issues dest WHERE moving.id=$1 AND dest.id=$2`,[moved.id,target.id]);
  await response(await f.request(f.admin,'/issues/DEST-101'),200);
  // Declassification makes the live issue visible again even after access to its former level is revoked.
  await f.db.pool.query('UPDATE permission_levels SET principals=$1 WHERE id=$2',[['user:'+f.member.id],originalLevel!.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=NULL WHERE id=$1',[lower.id]);
  const visibleDownload = await (await f.download(job.id)).text();
  assert.doesNotMatch(visibleDownload,/название склада|График разгрузки закрытого склада|Секрет из прежнего уровня доступа/);
  assert.match(visibleDownload,/Открытый график общего склада/);
});

test('BI cancellation wins before a due task can start and revocation fails a queued token job', async t => {
  const f = await fixture(t);
  const invalid = [null, {since:'не дата'}, {since:'0000-01-01T00:00:00Z'}, {since:future()}, {runAt:'1999-01-01T00:00:00Z'},
    {projectIds:[f.main.id,f.main.id.toUpperCase()]},{includeHidden:true}];
  for (const input of invalid) await rejected(await f.request(f.admin,route,'POST',input),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,route+'/мусор'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,route+'/'+randomUUID(),'DELETE'),404,'NOT_FOUND');
  const one = await f.create({projectIds:[f.main.id],runAt:future()});
  const two = await f.create({projectIds:[f.main.id],runAt:future()});
  const page = await response<{items:ObservabilityExport[];nextCursor:string}>(await f.request(f.admin,route+'?limit=1&state=queued'),200);
  assert.equal(page.items[0]?.id,two.id);
  const next = await response<{items:ObservabilityExport[]}>(await f.request(f.admin,route+'?limit=1&state=queued&cursor='+page.nextCursor),200);
  assert.equal(next.items[0]?.id,one.id);
  const cancel = () => f.request(f.admin,route+'/'+one.id,'DELETE').then(r=>response<ObservabilityExport>(r,200));
  const cancelled = await Promise.all([cancel(),cancel()]);
  assert.deepEqual(cancelled.map(row=>row.state),['cancelled','cancelled']);
  await f.release(one.id);
  assert.equal((await f.read(one.id)).state,'cancelled');

  const credential = await response<{id:string;secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Экспорт склада',scopes:['system:admin'],
  }),201);
  const headers = {authorization:'Bearer '+credential.secret,'content-type':'application/json'};
  const viaToken = (input:unknown) => fetch(f.base+route,{method:'POST',headers,body:JSON.stringify(input)})
    .then(r=>response<ObservabilityExport>(r,201));
  const tokenJob = await viaToken({runAt:future()});
  const readyTokenJob = await viaToken({});
  await f.until(readyTokenJob.id,'completed');
  await response(await f.request(f.admin,'/admin/tokens/'+credential.id,'DELETE'),204);
  await f.release(tokenJob.id);
  assert.equal((await f.until(tokenJob.id,'failed')).failure,'access');
  await rejected(await fetch(f.base+route+'/'+tokenJob.id,{headers}),401,'UNAUTHENTICATED');
  await rejected(await f.download(readyTokenJob.id),404,'NOT_FOUND');

  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.admin.id]);
  await f.release(two.id);
  for (let attempts = 0; attempts < 100; attempts++) {
    const {rows:[job]} = await f.db.pool.query<{state:string;failure:string}>('SELECT state,failure FROM observability_exports WHERE id=$1',[two.id]);
    if (job?.state === 'failed') {
      assert.equal(job.failure,'access');
      return;
    }
    await delay(50);
  }
  assert.fail('disabled owner job was not failed');
});
