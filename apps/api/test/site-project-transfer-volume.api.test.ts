import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { requestLimits, siteProjectArchiveSchema, siteProjectImportJobSchema } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';
import { projectImportStatus, transferPath, uploadProject, waitFor, waitForProjectImport } from './site-project-transfer-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function legacyInput(f:Fixture,projectId:string,count:number) {
  const config = siteProjectArchiveSchema.parse(await response(
    await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=configuration'),200));
  const workflow = config.workflow.workflows.find(flow=>flow.typeIds.length===0)!;
  const {revision} = await response<{revision:string}>(
    await f.request(f.admin,transferPath(projectId)+'/configuration-state'),200);
  const issues = Array.from({length:count},(_,index)=>({
    number:index+1,
    title:'Проверить пломбы · '+(index+1),
    description:index%11===0 ? 'Штабель у ворот, реестр сверить с журналом.' : '',
    typeId:config.types.find(type=>type.level===0)!.id,
    statusId:workflow.initialStatusId,
    priorityId:config.priorities[0]!.id,
    parentNumber:null,
    labels:index%13===0 ? ['приёмка'] : [],
    dueDate:index%17===0 ? '2026-12-05' : null,
  }));
  return {revision,archive:{...config,mode:'project' as const,issues}};
}

for (const count of [2000,4000]) test('legacy JSON project import completes and preserves '+count+' issues',
{timeout:180000},async t=>{
  const f = await issueFixture(t);
  const target = await f.project('BULK');
  const path = transferPath(target.id);
  const input = await legacyInput(f,target.id,count);
  const bytes = Buffer.byteLength(JSON.stringify(input));
  if (count===2000) assert.ok(bytes<requestLimits.jsonBytes,'The 2000-issue case must reach the original worker');
  else assert.ok(bytes>requestLimits.jsonBytes,'The 4000-issue case must exercise the archive route limit');
  const preview = await response<{issueCount:number;conflicts:unknown[]}>(
    await f.request(f.admin,path+'/preview','POST',input),200);
  assert.equal(preview.issueCount,count);
  assert.deepEqual(preview.conflicts,[]);
  const queued = siteProjectImportJobSchema.parse(await response(await f.request(f.admin,path+'/import','POST',input),202));
  const job = await waitForProjectImport(f,target.id,queued.id,120000);
  assert.deepEqual([job.processed,job.total],[count,count]);
  const {rows:[result]} = await f.db.pool.query<{count:number;first:string;last:string;described:number}>(`
    SELECT count(*)::int AS count,min(title) FILTER (WHERE number=1) AS first,
      min(title) FILTER (WHERE number=$2) AS last,count(*) FILTER (WHERE description<>'')::int AS described
    FROM issues WHERE project_id=$1`,[target.id,count]);
  assert.deepEqual(result,{count,first:input.archive.issues[0]!.title,last:input.archive.issues[count-1]!.title,
    described:Math.ceil(count/11)});
});

test('a terminated project import batch exhausts its retries and can resume from its committed cursor',
{timeout:150000},async t=>{
  const previous = process.env.SITE_PROJECT_IMPORT_TRANSACTION_TIMEOUT_MS;
  process.env.SITE_PROJECT_IMPORT_TRANSACTION_TIMEOUT_MS='1500';
  t.after(()=>{
    if (previous===undefined) delete process.env.SITE_PROJECT_IMPORT_TRANSACTION_TIMEOUT_MS;
    else process.env.SITE_PROJECT_IMPORT_TRANSACTION_TIMEOUT_MS=previous;
  });
  const f = await issueFixture(t);
  const target = await f.project('RETRY');
  const path = transferPath(target.id);
  const input = await legacyInput(f,target.id,900);
  const control = await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Сверить накладную'}),201);
  const search = async (q:string) => {
    const count = await response<{count:number}>(await f.request(f.admin,'/query/count?'+new URLSearchParams({q})),200);
    const page = await response<{count:number;items:{key:string}[]}>(await f.request(f.admin,
      '/query/search?'+new URLSearchParams({q,limit:'5'})),200);
    assert.equal(page.count,count.count);
    return {count:count.count,keys:page.items.map(issue=>issue.key)};
  };
  const narrow = 'project = '+target.key+' ORDER BY created DESC';
  const wide = 'project IN ('+target.key+', '+f.main.key+') ORDER BY created DESC';
  await f.db.pool.query(`
    CREATE TABLE test_project_import_timeout(project_id uuid PRIMARY KEY,title text,slow boolean);
    CREATE FUNCTION test_pause_project_import() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE timed boolean;
    BEGIN
      SELECT slow INTO timed FROM test_project_import_timeout WHERE project_id=NEW.project_id AND title=NEW.title;
      IF FOUND THEN
        IF timed THEN PERFORM pg_sleep(3); END IF;
        RAISE EXCEPTION 'Injected project import interruption';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_pause_project_import BEFORE INSERT ON issues
      FOR EACH ROW EXECUTE FUNCTION test_pause_project_import()`);
  await f.db.pool.query('INSERT INTO test_project_import_timeout VALUES($1,$2,true)',[target.id,input.archive.issues[759]!.title]);
  const job = siteProjectImportJobSchema.parse(await response(await f.request(f.admin,path+'/import','POST',input),202));
  const attempt = (number:number) => waitFor('persisted attempt '+number,25000,async ()=>{
    const {rows:[current]} = await f.db.pool.query<{cursor:string|null;processed:number;attempts:number;error_code:string|null}>(`
      SELECT cursor,processed,attempts,error_code FROM site_export_project_imports WHERE id=$1`,[job.id]);
    return current && current.attempts>=number ? current : undefined;
  },30);
  const interrupted = await attempt(1);
  assert.equal(interrupted.attempts,1);
  assert.equal(interrupted.error_code,'SITE_PROJECT_IMPORT_BATCH_FAILED');
  assert.ok(interrupted.processed>0,'Expected a committed batch before the injected fault');
  assert.ok(interrupted.cursor,'The last committed batch cursor must survive a disconnected session');
  await f.db.pool.query('UPDATE test_project_import_timeout SET slow=false');
  for (let number=2;number<=8;number++) {
    // The test controls the wait between attempts so it can observe each committed failure.
    await f.db.pool.query('UPDATE site_export_project_imports SET ready_at=clock_timestamp() WHERE id=$1',[job.id]);
    const next = await attempt(number);
    assert.deepEqual([next.cursor,next.processed],[interrupted.cursor,interrupted.processed]);
  }
  const failed = await projectImportStatus(f,target.id,job.id);
  assert.deepEqual([failed.state,failed.errorCode],['failed','SITE_PROJECT_IMPORT_BATCH_FAILED']);
  const pendingIssue = await response(await f.request(f.admin,'/issues/'+target.key+'-1'),404);
  assert.deepEqual(pendingIssue,await response(await f.request(f.admin,'/issues/'+target.key+'-99999'),404));
  assert.deepEqual(await search(narrow),{count:0,keys:[]});
  assert.deepEqual(await search(wide),{count:1,keys:[control.key]});
  await f.db.pool.query('DELETE FROM test_project_import_timeout');
  const retry = path+'/imports/'+job.id+'/retry';
  await response(await f.request(f.outsider,retry,'POST',{}),404);
  const resumed = siteProjectImportJobSchema.parse(await response(await f.request(f.admin,retry,'POST',{}),202));
  assert.deepEqual([resumed.id,resumed.processed],[job.id,interrupted.processed]);
  const completed = await waitForProjectImport(f,target.id,job.id,45000);
  assert.equal(completed.processed,900);
  assert.equal(completed.errorCode,null);
  const {rows:[actual]} = await f.db.pool.query<{issues:number;unique_titles:number}>(`
    SELECT count(*)::int AS issues,count(DISTINCT title)::int AS unique_titles FROM issues WHERE project_id=$1`,[target.id]);
  assert.deepEqual(actual,{issues:900,unique_titles:900});
  const published = await search(narrow);
  assert.equal(published.count,900);
  assert.equal(published.keys.length,5);
  assert.ok(published.keys.every(key=>key.startsWith(target.key+'-')));
  assert.equal((await search(wide)).count,901);
});

test('a streamed project import preserves all forty 2.5 MiB attachments and their contents',
{timeout:360000},async t=>{
  const f = await issueFixture(t);
  const size = 5*1024*1024/2;
  const checksums = new Map<string,string>();
  const headers = {cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'};
  for (let number=1;number<=40;number++) {
    const issue = await response<{key:string}>(await f.request(f.admin,f.list,'POST',{
      title:'Подписанный акт приёмки № '+number,
    }),201);
    const name = 'Скан накладной '+number+'.bin';
    const content = randomBytes(size);
    checksums.set(name,createHash('sha256').update(content).digest('hex'));
    const form = new FormData();
    form.append('file',new Blob([new Uint8Array(content)],{type:'application/octet-stream'}),name);
    await response(await fetch(f.base+'/issues/'+issue.key+'/attachments',{method:'POST',body:form,headers}),201);
  }
  const target = await f.project('ENCLOSURE');
  const upload = await uploadProject(f,target.id);
  const preview = await response<{issueCount:number;conflicts:unknown[]}>(
    await f.request(f.admin,upload.path+'/preview','POST',upload.end),200);
  assert.equal(preview.issueCount,40);
  assert.deepEqual(preview.conflicts,[]);
  const queued = await upload.start();
  await waitForProjectImport(f,target.id,queued.id,150000);
  const {rows:attachments} = await f.db.pool.query<{id:string;number:number;name:string;size:number;author_id:string}>(`
    SELECT a.id,i.number,a.name,a.size,a.author_id FROM issue_attachments a JOIN issues i ON i.id=a.issue_id
    WHERE i.project_id=$1 ORDER BY i.number`,[target.id]);
  assert.equal(attachments.length,checksums.size);
  assert.equal(new Set(attachments.map(({name})=>name)).size,checksums.size);
  for (const {id,number,name,size:copiedSize,author_id} of attachments) {
    assert.equal(copiedSize,size);
    assert.equal(author_id,f.admin.id);
    const file = await f.request(f.admin,'/issues/'+target.key+'-'+number+'/attachments/'+id);
    assert.equal(file.status,200,file.ok ? undefined : await file.text());
    const checksum = createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex');
    assert.equal(checksum,checksums.get(name),name);
  }
});
