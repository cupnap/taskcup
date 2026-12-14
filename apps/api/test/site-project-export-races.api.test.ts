import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { siteProjectStreamEndSchema, siteProjectStreamErrorSchema, siteProjectStreamRecordSchema,
  type SiteProjectStreamRecord } from '@taskcup/shared';
import { ApiError } from '../src/core';
import { IssueAttachments } from '../src/modules/issues';
import { issueFixture, response } from './issues-fixture';
import { archiveLines, transferPath, waitFor } from './site-project-transfer-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function seedArchive(f:Fixture) {
  await f.db.pool.query(`INSERT INTO issues(project_id,number,title,description,author_id,type_id,status_id,priority_id)
    SELECT $1,n,'Сверить накладную № '||n,repeat('Журнал приёмки. ',1+n%9),$2,t.id,s.id,p.id
    FROM generate_series(1,6000) n
    JOIN issue_types t ON t.project_id=$1 AND t.is_default
    JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
    JOIN project_issue_priorities p ON p.project_id=$1 AND p.is_default`,[f.main.id,f.admin.id]);
  await f.db.pool.query('UPDATE issue_counters SET last_number=6000 WHERE project_id=$1',[f.main.id]);
}

function create(f:Fixture,title:string,typeId?:string,parentId?:string) {
  return f.request(f.admin,f.list,'POST',{title,typeId,parentId}).then(result=>response<{id:string;key:string}>(result,201));
}

async function downloadDuringEdit(t:TestContext,f:Fixture,edit:()=>Promise<void>) {
  const {pool} = f.db;
  const query = pool.query.bind(pool);
  let pages = 0;
  let edited = false;
  // The second issue page starts after the catalogue and high-water mark have been read.
  const hook = t.mock.method(pool,'query',(...args:unknown[])=>{
    if (typeof args[0]==='string' && args[0].includes(' AS exportable') && ++pages===2) {
      return edit().then(()=>{ edited = true; return Reflect.apply(query,pool,args); });
    }
    return Reflect.apply(query,pool,args);
  });
  const records:SiteProjectStreamRecord[] = [];
  let terminal:unknown;
  try {
    const result = await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=project');
    assert.equal(result.status,200);
    for await (const value of archiveLines(result.body!)) {
      assert.equal(terminal,undefined,'Unexpected data after the terminal record');
      const record = siteProjectStreamRecordSchema.safeParse(value);
      if (record.success) records.push(record.data);
      else if (value && typeof value==='object' && ('end' in value || 'error' in value)) terminal = value;
    }
  } finally {
    hook.mock.restore();
  }
  assert.ok(edited);
  if (!siteProjectStreamEndSchema.safeParse(terminal).success) {
    assert.fail('Expected a complete archive, got '+JSON.stringify(terminal));
  }
  assert.equal(siteProjectStreamEndSchema.parse(terminal).records,records.length);
  return records;
}

for (const kind of ['subtask','epic'] as const) test(`project download stays importable while a new ${kind==='epic' ? 'epic' : 'subtask parent'} is assigned`,async t=>{
  const f = await issueFixture(t);
  await seedArchive(f);
  const {rows:[type]} = await f.db.pool.query<{id:string}>(`SELECT id FROM issue_types WHERE project_id=$1 AND ${kind}`,[f.main.id]);
  assert.ok(type);
  const parentType = kind==='epic' ? type.id : undefined;
  const parent = await create(f,'Старая поставка',parentType);
  const child = await create(f,'Проверить пломбу',kind==='subtask' ? type.id : undefined,parent.id);
  let replacementNumber = 0;
  const records = await downloadDuringEdit(t,f,async ()=>{
    const replacement = await create(f,'Новая поставка',parentType);
    replacementNumber = Number(replacement.key.split('-').at(-1));
    await response(await f.request(f.admin,'/issues/'+child.key,'PATCH',{parentId:replacement.id}),200);
  });
  const issues = records.filter(record=>record.kind==='issue');
  const number = issues.find(record=>record.data.title==='Проверить пломбу')?.data.parentNumber;
  assert.equal(number,replacementNumber);
  assert.equal(issues.filter(record=>record.data.number===number).length,1,'Expected the new parent exactly once');
});

for (const catalogue of ['component','version','link'] as const) test(`project download contains no dangling ${catalogue} references after a concurrent edit`,async t=>{
  const f = await issueFixture(t);
  await seedArchive(f);
  const issue = await create(f,'Проверить пломбу');
  let versionField:{id:string}|undefined;
  if (catalogue==='version') {
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
    versionField = await response(await f.request(f.admin,'/custom-fields','POST',{kind:'versions',name:'Сопутствующие поставки'}),201);
  }
  let customVersion:string|undefined;
  let lateParent = 0;
  const records = await downloadDuringEdit(t,f,async ()=>{
    if (catalogue==='link') {
      const {rows:[epic]} = await f.db.pool.query<{id:string}>('SELECT id FROM issue_types WHERE project_id=$1 AND epic',[f.main.id]);
      assert.ok(epic);
      const parent = await create(f,'Партия, на которую ссылается акт',epic.id);
      lateParent = Number(parent.key.split('-').at(-1));
      const peer = await create(f,'Сверить акт приёмки',undefined,parent.id);
      await response(await f.request(f.admin,'/issues/'+issue.key+'/links','POST',{targetKey:peer.key,type:'blocks'}),201);
    } else {
      const path = '/projects/'+f.main.id+'/'+(catalogue==='component' ? 'components' : 'versions');
      const entry = await response<{id:string}>(await f.request(f.admin,path,'POST',{name:'Зимняя поставка'}),201);
      const field = catalogue==='component' ? 'components' : 'fixVersions';
      const extensions:Record<string,unknown> = {[field]:[entry.id]};
      if (versionField) {
        const related = await response<{id:string}>(await f.request(f.admin,path,'POST',{name:'Осенняя поставка'}),201);
        customVersion = related.id;
        extensions.customFields = {[versionField.id]:[related.id]};
      }
      await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{extensions}),200);
    }
  });
  const links = records.filter(record=>record.kind===(catalogue==='link' ? 'link' : catalogue+'Link'));
  assert.equal(links.length,1);
  const ids = new Set(records.filter(record=>record.kind===(catalogue==='link' ? 'issue' : catalogue))
    .map(({data})=>catalogue==='link' ? data.number : data.id));
  for (const {data} of links) assert.ok(ids.has(data[catalogue==='link' ? 'target' : catalogue]),'Archive refers to a record it does not contain');
  if (catalogue==='link') {
    const target = records.find(record=>record.kind==='issue' && record.data.number===links[0]?.data.target);
    assert.equal(target?.data.parentNumber,lateParent);
    assert.ok(ids.has(lateParent),'Archive did not follow the link target’s parent');
  }
  if (versionField) {
    const value = records.find(record=>record.kind==='fieldValue' && record.data.field===versionField?.id);
    assert.ok(customVersion && ids.has(customVersion),'Archive is missing the version from the custom field');
    assert.deepEqual(value?.data.value,[customVersion]);
  }
});

test('project download reports failure if an attachment disappears after its metadata was read',async t=>{
  const f = await issueFixture(t);
  const issue = await create(f,'Проверить пломбу');
  const files = '/issues/'+issue.key+'/attachments';
  const form = new FormData();
  form.append('file',new Blob(['Журнал приёмки. '.repeat(4000)],{type:'text/plain'}),'Акт сверки.txt');
  const attachment = await response<{id:string}>(await fetch(f.base+files,{
    method:'POST',body:form,headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},
  }),201);
  const service = f.app.get(IssueAttachments);
  const open = service.openFile.bind(service);
  let removed = false;
  t.mock.method(service,'openFile',async (id:string,signal?:AbortSignal,snapshot?:boolean)=>{
    if (snapshot && id===attachment.id && !removed) {
      await response(await f.request(f.admin,files+'/'+attachment.id,'DELETE'),204);
      await waitFor('attachment blob removed by the cleanup worker',15000,async ()=>{
        try { const file = await open(id); await file.close(); }
        catch (error) {
          if (error instanceof ApiError && error.getStatus()===404) return true;
          throw error;
        }
      });
      removed = true;
    }
    return open(id,signal,snapshot);
  });
  const result = await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=project');
  assert.equal(result.status,200);
  const lines = (await result.text()).trimEnd().split('\n').map(line=>JSON.parse(line) as unknown);
  assert.ok(removed);
  assert.ok(lines.some(value=>siteProjectStreamRecordSchema.safeParse(value).data?.kind==='attachment'));
  assert.ok(lines.every(value=>!siteProjectStreamEndSchema.safeParse(value).success));
  assert.equal(siteProjectStreamErrorSchema.parse(lines.at(-1)).error.code,'SITE_PROJECT_EXPORT_INTERRUPTED');
});

test('project download omits the completion marker if a referenced new issue is deleted',async t=>{
  const f = await issueFixture(t);
  await seedArchive(f);
  const owner = await create(f,'Проверить пломбу');
  const ownerNumber = Number(owner.key.split('-').at(-1));
  const {pool} = f.db;
  const query = pool.query.bind(pool);
  let peer:{key:string}|undefined;
  let deleted = false;
  const hook = t.mock.method(pool,'query',async (...args:unknown[])=>{
    if (typeof args[0]==='string' && args[0].includes(' AS exportable') && Array.isArray(args[1])) {
      const after = args[1].at(-2);
      if (after===500) {
        peer = await create(f,'Временный акт приёмки');
        await response(await f.request(f.admin,'/issues/'+owner.key+'/links','POST',{targetKey:peer.key,type:'blocks'}),201);
      }
      if (after===ownerNumber && peer) {
        await response(await f.request(f.admin,'/issues/'+peer.key,'DELETE'),204);
        deleted = true;
      }
    }
    return Reflect.apply(query,pool,args);
  });
  let terminal:unknown;
  let linked = false;
  try {
    const result = await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=project');
    assert.equal(result.status,200);
    for await (const value of archiveLines(result.body!)) {
      const record = siteProjectStreamRecordSchema.safeParse(value);
      if (record.success && record.data.kind==='link') linked = record.data.data.issue===ownerNumber;
      terminal = value;
      assert.equal(siteProjectStreamEndSchema.safeParse(value).success,false);
    }
  } finally {
    hook.mock.restore();
  }
  assert.ok(linked && deleted);
  assert.equal(siteProjectStreamErrorSchema.parse(terminal).error.code,'SITE_PROJECT_EXPORT_CHANGED');
});
