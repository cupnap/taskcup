import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {importJobReportSchema,importJobSchema,importSettingsSchema,type ImportJobInput} from '@taskcup/shared';
import {WebhookProjection} from '../src/modules/webhooks/payload';
import {issueFixture,rejected,response,type IssueTestUser} from './issues-fixture';
import {excel, upload, status} from './import-job-upload-fixture';

function cp1251(value:string) {
  const bytes:number[] = [];
  for (const char of value) {
    const code = char.codePointAt(0)!;
    bytes.push(code >= 0x410 && code <= 0x44f ? code-0x410+0xc0 : code);
  }
  return Uint8Array.from(bytes);
}

test('Multipart CSV validates encoding, physical rows and full report, then replay skips existing sources',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const description = 'Проверить накладную и согласовать дату доставки. '.repeat(130);
  const bad = Array.from({length:105},(_,index) => 'лишняя"кавычка;'+index).join('\r\n');
  const good = ['=1+1;'+description+';накладная;30.11.2026','Следующий шаг;"первая строка\nвторая";приемка;01.12.2026'];
  const content = cp1251(['Тема;Описание;Код;Срок',good[0],bad,good[1]].join('\r\n'));
  const configuration:ImportJobInput = {format:'csv',encoding:'windows-1251',mode:'preview',mapping:excel,dateFormat:'dd.MM.yyyy'};
  const submitted = importJobSchema.parse(await response(await upload(f,f.member,route,configuration,content),202));
  const url = route+'/'+submitted.id;
  const preview = await status(f,f.member,url,['ready']);
  assert.equal(preview.report?.valid,2);
  assert.equal(preview.report?.problemCount,105);
  assert.equal(preview.report?.problems.length,100);
  const report = importJobReportSchema.parse(await response(await f.request(f.member,url+'/report'),200));
  assert.equal(report.problems.length,105);
  assert.deepEqual(report.problems.at(-1),{row:107,code:'INVALID_CSV_ROW'});
  const counts = () => f.db.pool.query<{title:string; due:string | null}>(
    'SELECT title,due_date::text AS due FROM issues WHERE project_id=$1 AND title=ANY($2::text[]) ORDER BY title',
    [f.main.id,['=1+1','Следующий шаг']],
  );
  assert.equal((await counts()).rowCount,0);
  await response(await f.request(f.member,url+'/run','POST'),202);
  const finished = await status(f,f.member,url,['completed']);
  assert.equal(finished.created,2);
  assert.equal(finished.processed,107);
  assert.deepEqual((await counts()).rows,[{title:'=1+1',due:'2026-11-30'},{title:'Следующий шаг',due:'2026-12-01'}]);
  const exported = await f.request(f.member,'/query/export?'+new URLSearchParams({q:'project = SHIP',columns:'title'}));
  assert.equal(exported.status,200);
  assert.ok((await exported.text()).includes("'=1+1"));
  assert.equal((await f.db.pool.query('SELECT DISTINCT xmin::text FROM issues WHERE project_id=$1',[f.main.id])).rowCount,1,
    'Independent rows are written together');
  const replay = importJobSchema.parse(await response(await upload(f,f.member,route,{...configuration,mode:'import'},content),202));
  assert.equal((await status(f,f.member,route+'/'+replay.id,['completed'])).skipped,2);
  assert.equal((await counts()).rowCount,2);
  const event = await f.db.pool.query<{id:string}>(
    "SELECT id FROM outbox_events WHERE type='import.completed' AND payload->>'jobId'=$1",[submitted.id],
  );
  assert.equal(event.rowCount,1);
  const projection = f.app.get(WebhookProjection);
  await f.db.transaction(async ({client}) => {
    const reference = await projection.reference(client,event.rows[0]!.id,f.main.id);
    const actor = (user:IssueTestUser) => ({id:user.id,sessionId:'',sysadmin:false});
    assert.deepEqual(await projection.visibleObjects(client,actor(f.member),reference),
      [{kind:'import-job',id:submitted.id,projectId:f.main.id,status:'completed'}]);
    assert.deepEqual(await projection.visibleObjects(client,actor(f.viewer),reference),[]);
  });
});

test('Project import validates live destination access, access to hidden issues and candidate people', async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const missing = `/projects/${randomUUID()}/imports/jobs`;
  const {rows:[person]} = await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.outsider.id]);
  const content = JSON.stringify({issues:[
    {title:'Не назначать скрытого пользователя',assignee:person!.email,sourceId:'дубль'},
    {title:'Дублирующая строка',sourceId:'дубль'},
    {title:'Неоднозначный родитель',parent:'дубль'},
    {title:'\ud800'}, {title:'Доступная задача',sourceId:'разрешено'},
  ]});
  const config = {format:'json',mode:'preview'} as const;
  const hidden = await response(await upload(f,f.outsider,route,config,content),404);
  assert.deepEqual(hidden,await response(await upload(f,f.outsider,missing,config,content),404));
  await rejected(await upload(f,f.viewer,route,config,content),403,'FORBIDDEN');
  await rejected(await f.request(f.member,route+'/мусор'),400,'INVALID_INPUT');
  const job = importJobSchema.parse(await response(await upload(f,f.member,route,config,content),202));
  const url = route+'/'+job.id;
  const ready = await status(f,f.member,url,['ready']);
  assert.equal(ready.report?.valid,1);
  assert.deepEqual(ready.report?.problems,[
    {row:1,field:'assignee',code:'UNKNOWN_REFERENCE'},
    {row:1,field:'sourceId',code:'DUPLICATE_REFERENCE'},
    {row:2,field:'sourceId',code:'DUPLICATE_REFERENCE'},
    {row:3,field:'parent',code:'AMBIGUOUS_REFERENCE'},
    {row:4,field:'title',code:'INVALID_FIELD'},
  ]);
  const foreign = await response(await f.request(f.admin,url),404);
  assert.deepEqual(foreign,await response(await f.request(f.admin,route+'/'+randomUUID()),404));
  const cancelled = importJobSchema.parse(await response(await f.request(f.member,url+'/cancel','POST'),200));
  assert.equal(cancelled.state,'cancelled');
  await rejected(await f.request(f.member,url+'/run','POST'),409,'IMPORT_NOT_READY');
});

test('Administrative import versions limits, creates named projects and preserves comments and worklogs without granting access',async t => {
  const f = await issueFixture(t);
  const administrator = await f.user('Администратор переноса');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[administrator.id]);
  const settings = importSettingsSchema.parse(await response(await f.request(administrator,'/imports/settings'),200));
  assert.ok(settings.maxFileBytes>=100*1024*1024);
  await rejected(await f.request(f.member,'/imports/settings'),403,'FORBIDDEN');
  const configured = {...settings,maxFileBytes:1024};
  await response(await f.request(administrator,'/imports/settings','PUT',configured),200);
  await rejected(await f.request(administrator,'/imports/settings','PUT',configured),409,'CONFLICT');
  const route = '/imports/jobs';
  const options = {format:'json',mode:'import'} as const;
  await rejected(await upload(f,administrator,route,options,'x'.repeat(1100)),413,'PAYLOAD_TOO_LARGE');
  await rejected(await upload(f,administrator,route,{...options,createUsers:true},'{"issues":[]}'),403,'FORBIDDEN');
  const content = JSON.stringify({projects:[
    {key:'MIGRA',name:'Перенос А',issues:[{title:'Проверка склада',sourceId:10,components:['Склад'],fixVersions:['Релиз'],originalEstimate:7200,
      comments:[{body:'Подтверждено',createdAt:'2025-03-01T10:00:00Z'}],
      worklogs:[{seconds:3600,startedAt:'2025-03-01T10:00:00Z'}]}]},
    {key:'MIGRB',name:'Перенос Б',issues:[{title:'Приёмка отгрузки',sourceId:20}]},
  ],links:[{from:10,to:20,type:'relates'}]});
  const submitted = importJobSchema.parse(await response(await upload(f,administrator,route,options,content),202));
  const job = await status(f,administrator,route+'/'+submitted.id,['completed']);
  assert.equal(job.created,2,JSON.stringify(job.report));
  assert.equal(job.report?.problemCount,0);
  const {rows:[saved]} = await f.db.pool.query<{id:string;projectId:string}>(
    'SELECT id,project_id AS "projectId" FROM issues WHERE title=$1',['Проверка склада'],
  );
  assert.ok(saved);
  assert.equal((await f.db.pool.query('SELECT 1 FROM issue_comments WHERE issue_id=$1 AND body=$2 AND created_at=$3',
    [saved.id,'Подтверждено','2025-03-01T10:00:00Z'])).rowCount,1);
  assert.equal((await f.db.pool.query('SELECT 1 FROM worklog_entries WHERE issue_id=$1 AND seconds=3600',[saved.id])).rowCount,1);
  assert.equal((await f.db.pool.query('SELECT 1 FROM worklog_estimates WHERE issue_id=$1 AND original_seconds=7200',[saved.id])).rowCount,1);
  assert.equal((await f.db.pool.query('SELECT 1 FROM release_issue_versions WHERE issue_id=$1',[saved.id])).rowCount,1);
  assert.equal((await f.db.pool.query('SELECT 1 FROM issue_links WHERE source_id=$1 OR target_id=$1',[saved.id])).rowCount,1);
  await rejected(await f.request(f.outsider,`/projects/${saved.projectId}`),404,'NOT_FOUND');
});

test('An attachment denied by outbound policy becomes a row error and leaves the imported issue intact',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const input = JSON.stringify({issues:[{title:'Материалы для отчёта',attachments:['http://127.0.0.1:1/private']}]});
  const job = importJobSchema.parse(await response(await upload(f,f.member,route,{format:'json',mode:'import'},input),202));
  const completed = await status(f,f.member,route+'/'+job.id,['completed']);
  assert.equal(completed.created,1);
  assert.deepEqual(completed.report?.problems,[{row:1,field:'attachments',code:'WRITE_FAILED'}]);
});

test('A local allowed attachment is stored once even when the file is replayed',async t => {
  const prior = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (prior === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = prior;
  });
  let requests = 0;
  const bytes = Buffer.alloc(2*1024*1024);
  bytes.write('Накладная № 47\nПриёмка: 12 коробок\n');
  bytes.fill(0x41,64);
  const fixture = createServer((_request,response) => {
    requests++;
    response.setHeader('Content-Type','text/plain;charset=utf-8');
    response.end(bytes);
  });
  fixture.listen(0,'127.0.0.1');
  await once(fixture,'listening');
  t.after(() => new Promise<void>((resolve,reject) =>
    fixture.close(error => error ? reject(error) : resolve())));
  const port = (fixture.address() as AddressInfo).port;
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const payload = JSON.stringify({issues:[{title:'Копия накладной',sourceId:'manifest-47',
    attachments:[{uri:`http://127.0.0.1:${port}/manifest.txt`,name:'Накладная.txt'}]}]});
  for (const expected of [1,0]) {
    const job = importJobSchema.parse(await response(await upload(f,f.member,route,{format:'json',mode:'import'},payload),202));
    const result = await status(f,f.member,route+'/'+job.id,['completed']);
    assert.equal(result.created,expected);
    assert.equal(result.report?.problemCount,0);
  }
  assert.equal(requests,1);
  const {rows} = await f.db.pool.query<{name:string;size:number}>(
    `SELECT a.name,a.size FROM issue_attachments a JOIN issues i ON i.id=a.issue_id WHERE i.project_id=$1`,[f.main.id],
  );
  assert.deepEqual(rows,[{name:'Накладная.txt',size:bytes.length}]);
});

test('Cancelling between committed batches and retrying resumes at the next external source',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const rows = 621;
  const content = JSON.stringify({issues:Array.from({length:rows},(_,i) => ({
    title:'Обработка возврата №'+(1200+i),sourceId:'return-'+(21000+i),
    labels:i%2 ? ['доставка'] : ['возврат'],dueDate:i%2 ? '2027-04-09' : null,
  }))});
  const input = {format:'json',mode:'preview'} as const;
  const accepted = importJobSchema.parse(await response(await upload(f,f.member,route,input,content),202));
  const url = route+'/'+accepted.id;
  await status(f,f.member,url,['ready']);
  await f.db.pool.query(`
    CREATE FUNCTION pause_import_after_first_batch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.next_item > 0 AND OLD.next_item = 0 THEN NEW.ready_at = 'infinity'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER pause_import_batch BEFORE UPDATE ON import_jobs FOR EACH ROW EXECUTE FUNCTION pause_import_after_first_batch()`);
  await response(await f.request(f.member,url+'/run','POST'),202);
  const until = Date.now()+30_000;
  let imported = 0;
  while (Date.now()<until) {
    imported = importJobSchema.parse(await response(await f.request(f.member,url),200)).created;
    if (imported>0) break;
    await sleep(30);
  }
  assert.ok(imported>0 && imported<rows);
  const cancelled = importJobSchema.parse(await response(await f.request(f.member,url+'/cancel','POST'),200));
  assert.equal(cancelled.state,'cancelled');
  await f.db.pool.query('DROP TRIGGER pause_import_batch ON import_jobs');
  const replacement = importJobSchema.parse(await response(await upload(f,f.member,route,{...input,mode:'import'},content),202));
  const finished = await status(f,f.member,route+'/'+replacement.id,['completed']);
  assert.deepEqual([finished.processed,finished.created,finished.skipped],[rows,rows-imported,imported]);
  assert.equal((await f.db.pool.query('SELECT id FROM issues WHERE project_id=$1',[f.main.id])).rowCount,rows);
});

test('An account disabled while a queued import waits cannot write any work items',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const client = await f.db.pool.connect();
  await client.query("SELECT pg_advisory_lock(hashtext('import.jobs'))");
  let jobId:string;
  try {
    const job = importJobSchema.parse(await response(await upload(f,f.member,route,{format:'json',mode:'import'},
      JSON.stringify({issues:[{sourceId:72,title:'Заказ требует сверки'}]})),202));
    jobId = job.id;
    await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('import.jobs'))");
    client.release();
  }
  const until = Date.now()+10_000;
  let failed = false;
  while (Date.now()<until) {
    const {rows:[job]} = await f.db.pool.query<{state:string;error_code:string|null}>(
      'SELECT state,error_code FROM import_jobs WHERE id=$1',[jobId],
    );
    if (job?.state === 'failed') {
      assert.equal(job.error_code,'UNAUTHENTICATED');
      failed = true;
      break;
    }
    await sleep(30);
  }
  assert.ok(failed);
  assert.equal((await f.db.pool.query('SELECT id FROM issues WHERE project_id=$1',[f.main.id])).rowCount,0);
});

test('External JSON can attribute an imported work item to a pending account when the administrator opts in',async t => {
  const f = await issueFixture(t);
  const admin = await f.user('Администратор каталога');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[admin.id]);
  const settings = importSettingsSchema.parse(await response(await f.request(admin,'/imports/settings'),200));
  await response(await f.request(admin,'/imports/settings','PUT',{...settings,allowUserCreation:true}),200);
  const email = 'expedition-'+randomUUID()+'@example.test';
  const content = JSON.stringify({
    users:[{email,name:'Пётр Савельев'}],
    projects:[{key:'MIGRC',name:'Диспетчерская смена','work items':[
      {externalId:'отгрузка-47',summary:'Проверить пломбу',reporter:email},
      {externalId:'отгрузка-строка-48',summary:'Сфотографировать маркировку',parent:'отгрузка-47'},
    ]}],
  });
  const path = '/imports/jobs';
  await rejected(await upload(f,admin,path,{format:'json',mode:'import',grantProjectRoles:true},content),403,'FORBIDDEN');
  const job = importJobSchema.parse(await response(await upload(f,admin,path,{format:'json',mode:'import',createUsers:true},content),202));
  const finished = await status(f,admin,path+'/'+job.id,['completed']);
  assert.equal(finished.created,2,JSON.stringify(finished.report));
  assert.equal(finished.report?.problemCount,0);
  const {rows:[saved]} = await f.db.pool.query<{id:string;parent_id:string;reporter:string;creator:string;account_status:string;memberships:number}>(
    `SELECT p.id,c.parent_id,u.email AS reporter,p.creator_id AS creator,u.status AS account_status,
       (SELECT count(*)::int FROM project_members WHERE user_id=u.id) AS memberships
     FROM issues p JOIN issues c ON c.parent_id=p.id JOIN users u ON u.id=p.author_id WHERE p.title=$1`,['Проверить пломбу'],
  );
  assert.equal(saved?.parent_id,saved?.id);
  assert.deepEqual([saved?.reporter,saved?.creator,saved?.account_status,saved?.memberships],[email,admin.id,'invited',0]);
  const current = importSettingsSchema.parse(await response(await f.request(admin,'/imports/settings'),200));
  await response(await f.request(admin,'/imports/settings','PUT',{...current,allowProjectRoleGrants:true}),200);
  const makeGrant = (role:string) => JSON.stringify({projects:[
    {key:'MIGRC',name:'Диспетчерская смена',members:[{user:email,role}]},
  ]});
  for (const role of ['viewer','admin']) {
    const grant = importJobSchema.parse(await response(await upload(f,admin,path,
      {format:'json',mode:'import',grantProjectRoles:true},makeGrant(role)),202));
    assert.equal((await status(f,admin,path+'/'+grant.id,['completed'])).report?.problemCount,0);
    const {rows:[member]} = await f.db.pool.query<{role:string}>(
      `SELECT m.role FROM project_members m JOIN projects p ON p.id=m.project_id
       JOIN users u ON u.id=m.user_id WHERE p.key='MIGRC' AND u.email=$1`,[email],
    );
    assert.equal(member?.role,'viewer');
  }
});

test('External CSV updates an explicitly keyed work item through the normal edit history',async t => {
  const f = await issueFixture(t);
  const admin = f.admin;
  const siteOnly = await f.user('Администратор без доступа к проекту');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[[admin.id,siteOnly.id]]);
  const before = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Черновой маршрут'}),201);
  const content = `Проект,Ключ,Тема,Описание\nSHIP,${before.key},Уточнённый маршрут,Склад закрывается в 18:00\n`;
  const path = '/imports/jobs';
  const input:ImportJobInput = {format:'csv',mode:'import',mapping:{version:1,delimiter:',',columns:[
    {index:0,header:'Проект',field:'projectKey'},
    {index:1,header:'Ключ',field:'issueKey'},
    {index:2,header:'Тема',field:'title'},
    {index:3,header:'Описание',field:'description'},
  ]}};
  const rejectedJob = importJobSchema.parse(await response(await upload(f,siteOnly,path,input,content),202));
  const hidden = await status(f,siteOnly,path+'/'+rejectedJob.id,['completed']);
  assert.deepEqual(hidden.report?.problems,[{row:2,field:'projectKey',code:'UNKNOWN_REFERENCE'}]);
  assert.equal(hidden.updated,0);
  for (const title of ['Уточнённый маршрут','Маршрут v2 (исправлено)']) {
    const changed = content.replace('Уточнённый маршрут',title);
    const job = importJobSchema.parse(await response(await upload(f,admin,path,input,changed),202));
    const finished = await status(f,admin,path+'/'+job.id,['completed']);
    assert.equal(finished.report?.problemCount,0,JSON.stringify(finished.report?.problems));
    assert.deepEqual([finished.created,finished.updated,finished.skipped],[0,1,0]);
  }
  const after = await response<{id:string;title:string;description:string}>(await f.request(f.member,'/issues/'+before.key),200);
  assert.deepEqual([after.id,after.title,after.description],[before.id,'Маршрут v2 (исправлено)','Склад закрывается в 18:00']);
  assert.equal((await f.db.pool.query("SELECT id FROM issue_history WHERE issue_id=$1 AND field='title'",[before.id])).rowCount,2);
});

test('Different files reuse external IDs independently and exact replays identify the existing visible issues',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const mapping:ImportJobInput['mapping'] = {version:1,delimiter:',',columns:[
    {index:0,header:'ID',field:'sourceId'},{index:1,header:'Тема',field:'title'},
  ]};
  for (const section of ['Склад','Бухгалтерия']) {
    const content = `ID,Тема\n1,${section}: акт сверки\n2,${section}: инвентаризация\n3,${section}: пересчёт`;
    const imported = importJobSchema.parse(await response(await upload(f,f.member,route,{format:'csv',mode:'import',mapping},content),202));
    const complete = await status(f,f.member,route+'/'+imported.id,['completed']);
    assert.deepEqual([complete.created,complete.skipped],[3,0]);
    const preview = importJobSchema.parse(await response(await upload(f,f.member,route,{format:'csv',mode:'preview',mapping},content),202));
    const ready = await status(f,f.member,route+'/'+preview.id,['ready']);
    const warnings = ready.sourceWarnings;
    assert.deepEqual(warnings?.map(entry => entry.row),[2,3,4]);
    assert.ok(warnings.every(entry => /^SHIP-\d+$/u.test(entry.issueKey)));
    await response(await f.request(f.member,route+'/'+preview.id+'/run','POST'),202);
    const replayed = await status(f,f.member,route+'/'+preview.id,['completed']);
    assert.deepEqual([replayed.created,replayed.skipped],[0,3]);
  }
});

test('Preview and import agree on the fields of missing sprint, component, and version references',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const mapping:ImportJobInput['mapping'] = {version:1,delimiter:',',columns:[
    {index:0,header:'Тема',field:'title'},{index:1,header:'Спринт',field:'sprint'},
    {index:2,header:'Компонент',field:'components'},{index:3,header:'Версия',field:'fixVersions'},
  ]};
  const input = 'Тема,Спринт,Компонент,Версия\nОтгрузка,Спринт 99,,\nПромежуточный склад,,Неизвестный,\nРелиз,,,v9.9\nРабочая запись,,,';
  const submitted = importJobSchema.parse(await response(await upload(f,f.member,route,{format:'csv',mode:'preview',mapping},input),202));
  const url = route+'/'+submitted.id;
  const ready = await status(f,f.member,url,['ready']);
  assert.deepEqual(ready.report?.problems,[
    {row:2,field:'sprint',code:'UNKNOWN_REFERENCE'},
    {row:3,field:'components',code:'UNKNOWN_REFERENCE'},
    {row:4,field:'fixVersions',code:'UNKNOWN_REFERENCE'},
  ]);
  assert.equal(ready.report?.valid,1);
  await response(await f.request(f.member,url+'/run','POST'),202);
  const complete = await status(f,f.member,url,['completed']);
  assert.equal(complete.created,1);
  assert.deepEqual(complete.report?.problems,ready.report?.problems);
});

test('A keyed import detects destination edits made after its preview',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const issue = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Черновик графика'}),201);
  const route = '/imports/jobs';
  const job = importJobSchema.parse(await response(await upload(f,f.admin,route,{format:'json',mode:'preview'},
    JSON.stringify({issues:[{projectKey:'SHIP',issueKey:issue.key,title:'График из файла'}]})),202));
  const url = route+'/'+job.id;
  await status(f,f.admin,url,['ready']);
  const issuePath = '/issues/'+issue.key;
  await response(await f.request(f.member,issuePath,'PATCH',{title:'График подтверждён диспетчером'}),200);
  await response(await f.request(f.admin,url+'/run','POST'),202);
  const finished = await status(f,f.admin,url,['completed']);
  assert.equal(finished.updated,0);
  assert.deepEqual(finished.report?.problems,[{row:1,code:'CONFLICT',field:'issueKey'}]);
  const current = await response<{title:string}>(await f.request(f.member,issuePath),200);
  assert.equal(current.title,'График подтверждён диспетчером');
});

test('Repeated keyed rows can update together and replay without duplicating comments',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'График № 82'}),201);
  const route = '/imports/jobs';
  const payload = JSON.stringify({issues:[
    {projectKey:'SHIP',issueKey:issue.key,title:'Уточнение 1',comments:[{body:'Проверено по журналу'}]},
    {projectKey:'SHIP',issueKey:issue.key,title:'Уточнение 2',comments:[{body:'Согласовано с диспетчером'}]},
    {projectKey:'SHIP',issueKey:'SHIP-190051',title:'Новая запись о маршруте'},
  ]});
  for (const [created,skipped] of [[1,0],[0,1]]) {
    const job = importJobSchema.parse(await response(await upload(f,f.admin,route,{format:'json',mode:'import'},payload),202));
    const finished = await status(f,f.admin,route+'/'+job.id,['completed']);
    assert.deepEqual([finished.created,finished.updated,finished.skipped],[created,2,skipped]);
    assert.equal(finished.report?.problemCount,0);
  }
  const {rows} = await f.db.pool.query<{body:string}>('SELECT body FROM issue_comments WHERE issue_id=$1 ORDER BY body',[issue.id]);
  assert.deepEqual(rows.map(row => row.body).sort(),['Проверено по журналу','Согласовано с диспетчером'].sort());
});

test('Removing a member between committed import batches stops the queued actor',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const {rows:[person]} = await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.member.id]);
  const rows = 707;
  const content = JSON.stringify({issues:Array.from({length:rows},(_,i) => ({
    title:'Отгрузка №'+(7813+i),sourceId:'отгрузка-'+i,assignee:person!.email,
  }))});
  const preview = importJobSchema.parse(await response(await upload(f,f.member,route,{format:'json',mode:'preview'},content),202));
  const url = route+'/'+preview.id;
  await status(f,f.member,url,['ready']);
  await f.db.pool.query(`CREATE FUNCTION pause_membership_import() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.next_item > 0 AND OLD.next_item = 0 THEN NEW.ready_at='infinity'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER pause_membership_import BEFORE UPDATE ON import_jobs FOR EACH ROW EXECUTE FUNCTION pause_membership_import()`);
  await response(await f.request(f.member,url+'/run','POST'),202);
  const deadline = Date.now()+30_000;
  let progress = 0;
  while (Date.now()<deadline && !progress) {
    progress = (await f.db.pool.query<{created:number}>('SELECT created FROM import_jobs WHERE id=$1',[preview.id])).rows[0]!.created;
    if (!progress) await sleep(30);
  }
  assert.ok(progress > 0 && progress < rows);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id]);
  await f.db.pool.query('DROP TRIGGER pause_membership_import ON import_jobs');
  await f.db.pool.query('UPDATE import_jobs SET ready_at=now() WHERE id=$1',[preview.id]);
  let last:{state:string;error_code:string;created:number}|undefined;
  while (Date.now()<deadline) {
    last = (await f.db.pool.query<{state:string;error_code:string;created:number}>(
      'SELECT state,error_code,created FROM import_jobs WHERE id=$1',[preview.id],
    )).rows[0];
    if (last?.state === 'failed') break;
    await sleep(30);
  }
  assert.deepEqual(last,{state:'failed',error_code:'IMPORT_ACCESS_REVOKED',created:progress});
  const hidden = await response(await f.request(f.member,url),404);
  assert.deepEqual(hidden,await response(await f.request(f.member,route+'/'+randomUUID()),404));
});

test('Multipart errors explain extra fields and mappings reject surrogate names and audit valid names',async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.member,'/profile','PATCH',{language:'en'}),200);
  const route = `/projects/${f.main.id}/imports`;
  const form = new FormData();
  form.set('file',new Blob(['Тема\nСкладской отчёт']),'склад.csv');
  form.set('config','{"format":"csv","mode":"preview"}');
  form.set('password','irrelevant');
  const problem = await response<{error:{message:string}}>(await fetch(f.base+route+'/jobs',{method:'POST',
    headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form}),400);
  assert.match(problem.error.message,/multipart|form field/iu);
  form.delete('password');
  form.append('file',new Blob(['A\nЕщё один файл']),'другой.csv');
  const repeated = await response<{error:{message:string}}>(await fetch(f.base+route+'/jobs',{method:'POST',
    headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form}),400);
  assert.match(repeated.error.message,/one file/iu);
  await rejected(await f.request(f.member,route+'/mappings','POST',{name:'Склад\ud800',mapping:excel}),400,'INVALID_INPUT');
  const {id} = await response<{id:string}>(await f.request(f.member,route+'/mappings','POST',
    {name:'Складские накладные',mapping:excel}),201);
  const {rows:[entry]} = await f.db.pool.query<{object_name:string}>('SELECT object_name FROM audit_entries WHERE object_id=$1',[id]);
  assert.equal(entry?.object_name,'Складские накладные');
});

test('Malformed encodings and external documents fail validation with a specific safe code',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  for (const [options,content,error] of [
    [{format:'csv',mode:'preview',encoding:'utf-16le'},Buffer.from([0x41]),'IMPORT_INVALID_ENCODING'],
    [{format:'trello',mode:'preview'},'{"cards":"invalid"}','IMPORT_INVALID_PROVIDER'],
    [{format:'mantis',mode:'preview'},'<!DOCTYPE items [<!ENTITY code "data">]><mantis><issue>&code;</issue></mantis>','IMPORT_INVALID_PROVIDER'],
    [{format:'json',mode:'preview'},'{"issues":[{"title":"Приёмка"},]}','IMPORT_INVALID_JSON'],
  ] as const) {
    const job = importJobSchema.parse(await response(await upload(f,f.member,route,options,content),202));
    const failed = await status(f,f.member,route+'/'+job.id,['failed']);
    assert.deepEqual([failed.errorCode,failed.report],[error,null]);
  }
});

test('JSON row numbers and duplicate references remain global across validation batches',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const issues = [
    {title:'Первая запись',sourceId:'повтор'},
    ...Array.from({length:2001},(_,index) => ({title:'Распределить поставку № '+index})),
    {title:'Повторная запись',sourceId:'повтор'},
    {title:'Родитель найден дважды',parent:'повтор'},
    {title:'\ud800'},
  ];
  const job = importJobSchema.parse(await response(await upload(f,f.member,route,{format:'json',mode:'preview'},
    JSON.stringify({workItems:issues})),202));
  const ready = await status(f,f.member,route+'/'+job.id,['ready']);
  assert.equal(ready.report?.valid,2001);
  assert.deepEqual(ready.report?.problems,[
    {row:1,field:'sourceId',code:'DUPLICATE_REFERENCE'},
    {row:2003,field:'sourceId',code:'DUPLICATE_REFERENCE'},
    {row:2004,field:'parent',code:'AMBIGUOUS_REFERENCE'},
    {row:2005,field:'title',code:'INVALID_FIELD'},
  ]);
});

test('Preview slots are shared by actor and project, while unrelated previews still run',async t => {
  const f = await issueFixture(t);
  const actorProject = await f.project('DISP',f.member);
  const unrelated = await f.project('WARE',f.outsider);
  await f.db.pool.query('UPDATE import_settings SET active_per_user=1,active_per_project=1');
  const lock = await f.db.pool.connect();
  await lock.query("SELECT pg_advisory_lock(hashtext('import.jobs'))");
  const root = (id:string) => `/projects/${id}/imports`;
  const issues = {issues:[{title:'График на декабрь'}]};
  const preview = {format:'json',content:JSON.stringify(issues)};
  try {
    const job = importJobSchema.parse(await response(await upload(f,f.member,root(f.main.id)+'/jobs',
      {format:'json',mode:'preview'},preview.content),202));
    let ownerFinished = false;
    let projectFinished = false;
    const owner = f.request(f.member,root(actorProject.id)+'/preview','POST',preview).then(result => {
      ownerFinished = true;
      return result;
    });
    const sameProject = f.request(f.admin,root(f.main.id)+'/preview','POST',preview).then(result => {
      projectFinished = true;
      return result;
    });
    await response(await f.request(f.outsider,root(unrelated.id)+'/preview','POST',preview),200);
    await sleep(250);
    try {
      assert.equal(ownerFinished,false);
      assert.equal(projectFinished,false);
    } finally {
      await response(await f.request(f.member,root(f.main.id)+'/jobs/'+job.id+'/cancel','POST'),200);
      await response(await owner,200);
      await response(await sameProject,200);
    }
  } finally {
    await lock.query("SELECT pg_advisory_unlock(hashtext('import.jobs'))");
    lock.release();
  }
});

test('A very large malformed CSV row leaves the subsequent physical rows available',async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const rows = 'Тема;Описание;Код;Срок\r\nПервая запись;"'+'А'.repeat(9*1024*1024)+
    '\r\nСледующий маршрут;Проверить накладную;рейс-47;2027-02-12';
  const job = importJobSchema.parse(await response(await upload(f,f.member,route,
    {format:'csv',mode:'preview',mapping:excel},rows),202));
  const preview = await status(f,f.member,route+'/'+job.id,['ready'],45_000);
  assert.deepEqual([preview.total,preview.report?.valid],[2,1]);
  assert.deepEqual(preview.report?.problems,[{row:2,code:'INVALID_CSV_ROW'}]);
});

test('Bulk watchers maintain exact counts after duplicate inserts, moves and removals',async t => {
  const f = await issueFixture(t);
  const first = await response<{id:string}>(await f.request(f.member,f.list,'POST',{title:'Согласовать окно приёмки'}),201);
  const second = await response<{id:string}>(await f.request(f.member,f.list,'POST',{title:'Проверить реестр рейсов'}),201);
  const counts = async () => (await f.db.pool.query<{watchers_count:number}>(
    'SELECT watchers_count FROM issues WHERE id=ANY($1::uuid[]) ORDER BY number',[[first.id,second.id]],
  )).rows.map(({watchers_count}) => watchers_count);
  assert.deepEqual(await counts(),[1,1]);
  await f.db.pool.query(
    'INSERT INTO issue_watchers(issue_id,user_id) SELECT $1,id FROM unnest($2::uuid[]) watchers(id) ON CONFLICT DO NOTHING',
    [first.id,[f.member.id,f.admin.id,f.viewer.id]],
  );
  assert.deepEqual(await counts(),[3,1]);
  await f.db.pool.query('UPDATE issue_watchers SET issue_id=$2 WHERE issue_id=$1 AND user_id=$3',
    [first.id,second.id,f.admin.id]);
  assert.deepEqual(await counts(),[2,2]);
  await f.db.pool.query('DELETE FROM issue_watchers WHERE issue_id=ANY($1::uuid[]) AND user_id=ANY($2::uuid[])',
    [[first.id,second.id],[f.admin.id,f.viewer.id]]);
  assert.deepEqual(await counts(),[1,1]);
});

test('One import batch keeps explicit and default assignees, parents, components and comment activity',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE projects SET component_default_to_lead=true WHERE id=$1',[f.main.id]);
  await f.db.pool.query("INSERT INTO project_components(project_id,name) VALUES($1,'Складские акты')",[f.main.id]);
  const {rows:[person]} = await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.member.id]);
  const path = `/projects/${f.main.id}/imports/jobs`;
  const content = JSON.stringify({issues:[
    {sourceId:'поставка-204',title:'Согласовать маршрут доставки'},
    {sourceId:'поставка-205',title:'Проверить сопроводительные документы',assignee:person!.email,
      components:['Складские акты'],parent:'поставка-204',comments:[{body:'В накладной указан терминал № 7'}]},
  ]});
  const submitted = importJobSchema.parse(await response(await upload(f,f.member,path,{format:'json',mode:'import'},content),202));
  const job = await status(f,f.member,path+'/'+submitted.id,['completed']);
  assert.deepEqual([job.created,job.report?.problemCount],[2,0],JSON.stringify(job.report?.problems));
  const {rows:[row]} = await f.db.pool.query<{
    parent:string; automatic:string; explicit:string; component:string; body:string; sameBatch:boolean;
  }>(
    `SELECT p.title AS parent,p.assignee_id AS automatic,i.assignee_id AS explicit,c.name AS component,
       a.body,(i.xmin=p.xmin AND i.xmin=a.xmin) AS "sameBatch"
     FROM issues i JOIN issues p ON p.id=i.parent_id
     JOIN issue_components m ON m.issue_id=i.id JOIN project_components c ON c.id=m.component_id
     JOIN issue_comments a ON a.issue_id=i.id
     JOIN query_comment_activity q ON q.comment_id=a.id AND q.kind='created'
     WHERE i.project_id=$1 AND i.title='Проверить сопроводительные документы'`,[f.main.id],
  );
  assert.deepEqual(row,{parent:'Согласовать маршрут доставки',automatic:f.admin.id,explicit:f.member.id,
    component:'Складские акты',body:'В накладной указан терминал № 7',sameBatch:true});
});

test('A transient batch lock failure retries the whole turn before writing any rows',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query(`
    CREATE FUNCTION fail_locked_import_batch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (SELECT count(*) FROM inserted_issues)>1 AND
         NOT pg_try_advisory_xact_lock(hashtext('test.import.batch.retry')) THEN
        RAISE EXCEPTION 'Busy import batch fixture' USING ERRCODE='55P03';
      END IF;
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER fail_locked_import_batch AFTER INSERT ON issues
      REFERENCING NEW TABLE AS inserted_issues FOR EACH STATEMENT EXECUTE FUNCTION fail_locked_import_batch()
  `);
  const blocker = await f.db.pool.connect();
  const route = `/projects/${f.main.id}/imports/jobs`;
  let url:string;
  try {
    await blocker.query("SELECT pg_advisory_lock(hashtext('test.import.batch.retry'))");
    const body = JSON.stringify({issues:[
      {sourceId:'отправка-1',title:'Принять заказ на складе'},
      {sourceId:'отправка-2',title:'Согласовать окно доставки'},
      {sourceId:'отправка-3',title:'Закрыть накладную по возврату'},
    ]});
    const job = importJobSchema.parse(await response(await upload(f,f.member,route,{format:'json',mode:'import'},body),202));
    url = route+'/'+job.id;
    const until = Date.now()+20_000;
    let progress:{processed:number;attempts:number}|undefined;
    do {
      const {rows:[current]} = await f.db.pool.query<{processed:number;attempts:number}>(
        'SELECT processed,attempts FROM import_jobs WHERE id=$1 AND report IS NOT NULL',[job.id],
      );
      progress = current;
      if (current && (current.attempts || current.processed)) break;
      await sleep(30);
    } while (Date.now()<until);
    assert.equal(progress?.processed,0,'A blocked batch must leave its checkpoint unchanged');
    assert.ok(progress?.attempts,'The transfer queue must schedule a retry');
  } finally {
    await blocker.query("SELECT pg_advisory_unlock(hashtext('test.import.batch.retry'))").finally(() => blocker.release());
  }
  const settled = await status(f,f.member,url,['completed']);
  assert.deepEqual([settled.created,settled.processed,settled.report?.problemCount],[3,3,0]);
  const {rows} = await f.db.pool.query('SELECT DISTINCT xmin::text FROM issues WHERE project_id=$1',[f.main.id]);
  assert.equal(rows.length,1,'Retried rows must be written in the same transaction');
});
