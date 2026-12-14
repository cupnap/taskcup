import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { siteProjectImportJobSchema, siteProjectImportPreviewSchema, siteProjectStreamEndSchema, siteProjectStreamHeaderSchema,
  siteProjectStreamRecordSchema, siteProjectUploadSchema } from '@taskcup/shared';
import type {ProjectNotificationScheme} from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';
import { uploadProject, waitForProjectImport } from './site-project-transfer-fixture';

async function records(res:Response) {
  assert.equal(res.status,200);
  assert.match(res.headers.get('content-type') ?? '',/application\/x-ndjson/);
  const lines = (await res.text()).trimEnd().split('\n');
  const header = siteProjectStreamHeaderSchema.parse(JSON.parse(lines.shift()!));
  const end = siteProjectStreamEndSchema.parse(JSON.parse(lines.pop()!));
  assert.equal(end.records,lines.length);
  return {header,items:lines.map(line=>siteProjectStreamRecordSchema.parse(JSON.parse(line)))};
}

test('default project API export includes related data and labels legacy JSON as issue fields only',async t=>{
  const f = await issueFixture(t);
  const project = '/projects/'+f.main.id;
  const path = project+'/site-export/archive?mode=project';
  const issue = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Проверить пломбы на грузе',assigneeId:f.member.id,
  }),201);
  const issuePath = '/issues/'+issue.key;
  await response(await f.request(f.member,issuePath+'/comments','POST',{body:'Пломбы сверены с накладной.'}),201);
  await response(await f.request(f.member,issuePath+'/watchers','PUT',{}),200);
  await response(await f.request(f.member,issuePath+'/votes','PUT',{}),200);
  const {rows:[resolution]} = await f.db.pool.query<{id:string;name:string}>(
    'SELECT id,name FROM issue_resolutions WHERE retired_at IS NULL ORDER BY position LIMIT 1',
  );
  assert.ok(resolution);
  await f.db.pool.query('UPDATE issues SET resolution_id=$2,resolved_at=now() WHERE id=$1',[issue.id,resolution.id]);
  const {header,items} = await records(await f.request(f.admin,path));
  assert.equal(header.mode,'project');
  assert.equal(items.find(({kind})=>kind==='issue')?.data.resolution_id,resolution.id);
  assert.deepEqual(items.find(({kind})=>kind==='resolution')?.data,resolution);
  assert.equal(items.find(({kind})=>kind==='comment')?.data.body,'Пломбы сверены с накладной.');
  assert.ok(items.some(({kind,data})=>kind==='watcher' && data.user===f.member.id));
  assert.ok(items.some(({kind,data})=>kind==='vote' && data.user===f.member.id));
  const legacy = await f.request(f.admin,path+'&stream=false');
  assert.equal(legacy.headers.get('x-taskcup-archive-contents'),'issue-fields-only');
  assert.match(legacy.headers.get('link') ?? '',/stream=true/);
  assert.equal((await response<{version:number}>(legacy,200)).version,1);
  await response(await f.request(f.admin,path+'&stream=нет'),400);
});

test('project archives omit unreadable comments and preserve the audience of exported comments',async t=>{
  const f = await issueFixture(t);
  const source = '/projects/'+f.main.id;
  await f.db.pool.query(`
    UPDATE permission_rules r SET principals=array_append(r.principals,'role:viewer')
    FROM projects p WHERE p.id=$1 AND p.permission_scheme_id=r.scheme_id
      AND r.action='workflow.manage'`,[f.main.id]);
  await f.db.pool.query(`
    UPDATE permission_extension_rules r SET principals=array_append(r.principals,'role:viewer')
    FROM projects p WHERE p.id=$1 AND p.permission_scheme_id=r.scheme_id
      AND r.action='site-export.project.view'`,[f.main.id]);
  const issue = await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Расхождение на складе'}),201);
  const thread = '/issues/'+issue.key+'/comments';
  const publicBody = 'Накладная проверена, требуется повторная сверка.';
  const privateBody = 'Внутренний комментарий по проверке оплаты.';
  const adminBody = 'Решение руководителя по закрытию поставки.';
  await response(await f.request(f.admin,thread,'POST',{body:publicBody}),201);
  await response(await f.request(f.admin,thread,'POST',{body:privateBody,visibility:{type:'internal'}}),201);
  await response(await f.request(f.admin,thread,'POST',{body:adminBody,visibility:{type:'role',id:'admin'}}),201);
  const archive = source+'/site-export/archive?mode=project&stream=true';
  const visible = await records(await f.request(f.viewer,archive));
  assert.deepEqual(visible.items.filter(row=>row.kind==='comment').map(({data})=>data.body),[publicBody]);
  const full = await records(await f.request(f.admin,archive));
  const comments = new Map(full.items.filter(row=>row.kind==='comment').map(({data})=>[data.body,data.visibility]));
  assert.deepEqual(comments.get(privateBody),{type:'internal'});
  assert.deepEqual(comments.get(adminBody),{type:'role',id:'admin'});

  const target = await f.project('AUDIENCE');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[target.id,f.viewer.id]);
  const upload = await uploadProject(f,target.id);
  const queued = await upload.start();
  await waitForProjectImport(f,target.id,queued.id,20_000);
  const imported = '/issues/AUDIENCE-'+issue.key.split('-').at(-1)+'/comments';
  const readable = await response<{items:{body:string}[]}>(await f.request(f.viewer,imported),200);
  assert.deepEqual(readable.items.map(({body})=>body),[publicBody]);
  const admin = await response<{items:{body:string}[]}>(await f.request(f.admin,imported),200);
  assert.deepEqual(new Set(admin.items.map(({body})=>body)),new Set([publicBody,privateBody,adminBody]));
});

test('project archives round-trip notification lifecycle and custom event rules',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const custom = await response<{id:string}>(await f.request(f.admin,'/notifications/custom-events','POST',{
    name:'Накладная проверена',
  }),201);
  const scheme = '/projects/'+f.main.id+'/notification-scheme';
  const current = await response<ProjectNotificationScheme>(await f.request(f.admin,scheme),200);
  const customRule = 'custom:'+custom.id as `custom:${string}`;
  const rules = {deleted:['projectLead'],[customRule]:['componentLead','watchers']};
  await response(await f.request(f.admin,scheme,'PATCH',{
    schemeId:current.scheme.id,version:current.scheme.version,projectVersion:current.projectVersion,rules,
  }),200);
  const target = await f.project('NOTICE');
  const upload = await uploadProject(f,target.id);
  const queued = await upload.start();
  await waitForProjectImport(f,target.id,queued.id,20_000);
  const copied = await response<ProjectNotificationScheme>(
    await f.request(f.admin,'/projects/'+target.id+'/notification-scheme'),200);
  assert.deepEqual(copied.scheme.rules.deleted,rules.deleted);
  assert.deepEqual(copied.scheme.rules[customRule],rules[customRule]);
});

test('project export applies directory email policy to authors, assignees and user principals',async t=>{
  const f = await issueFixture(t);
  const project = '/projects/'+f.main.id;
  const path = project+'/site-export/archive?mode=project';
  const issue = await response<{key:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Проверить срок доставки',assigneeId:f.member.id,
  }),201);
  await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:'Приёмка в пятницу.'}),201);
  await response(await f.request(f.admin,project+'/permission-levels','POST',{
    name:'Контроль поставки',principals:['role:admin','user:'+f.member.id],
  }),201);
  const {rows:[member]} = await f.db.pool.query<{email:string;name:string}>('SELECT email,name FROM users WHERE id=$1',[f.member.id]);
  assert.ok(member);
  await f.db.pool.query("UPDATE users SET email_visibility='hidden' WHERE id=$1",[f.member.id]);
  const personPath = project+'/people/'+f.member.id;
  const profile = await response<{email?:string}>(await f.request(f.admin,personPath),200);
  assert.equal(profile.email,undefined);
  const hidden = await records(await f.request(f.admin,path+'&stream=true'));
  assert.ok(!JSON.stringify(hidden).includes(member.email));
  assert.deepEqual(hidden.items.find(({kind,data})=>kind==='user' && data.id===f.member.id)?.data,{
    id:f.member.id,name:member.name,email:null,
  });
  assert.equal(hidden.items.find(({kind})=>kind==='issue')?.data.assignee,f.member.id);
  assert.equal(hidden.items.find(({kind})=>kind==='comment')?.data.author,f.member.id);
  assert.equal(hidden.items.find(({kind,data})=>kind==='principal' && data.token==='user:'+f.member.id)?.data.name,member.name);

  await f.db.pool.query("UPDATE users SET email_visibility='visible' WHERE id=$1",[f.member.id]);
  const publicProfile = await response<{email?:string}>(await f.request(f.admin,personPath),200);
  assert.equal(publicProfile.email,member.email);
  const visible = await records(await f.request(f.admin,path));
  assert.equal(visible.items.find(({kind,data})=>kind==='user' && data.id===f.member.id)?.data.email,member.email);
  await response(await f.request(f.outsider,path),404);
});

test('project export preserves custom field history and redacts hidden project references from legacy values',async t=>{
  const f = await issueFixture(t);
  const hidden = await f.project('PRIVATE',f.outsider);
  const source = '/projects/'+f.main.id;
  const field = await response<{id:string}>(await f.request(f.admin,source+'/custom-fields','POST',{
    kind:'project',name:'Проект координации поставки',
  }),201);
  const issue = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Согласовать график отгрузки'}),201);
  const snapshot = (id:string,name:string)=>JSON.stringify([{id:field.id,kind:'project',name:'Проект координации поставки',value:id,displayValue:name}]);
  await f.db.pool.query(`
    INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
    VALUES ($1,$2,$3,to_jsonb($4::text),to_jsonb($5::text)),($1,$2,$3,to_jsonb($6::text),to_jsonb($5::text))
  `,[issue.id,f.admin.id,'customFields.'+field.id,hidden.id,snapshot(f.main.id,'График доставки'),
    snapshot(hidden.id,'Закрытый проект')]);
  const archive = await records(await f.request(f.admin,source+'/site-export/archive?mode=project&stream=true'));
  const history = archive.items.filter(({kind,data})=>kind==='history' && data.field==='customFields.'+field.id);
  assert.equal(history.length,2);
  assert.ok(history.every(({data})=>data.before==='[]'));
  assert.ok(history.every(({data})=>String(data.after).includes(f.main.id)));
  assert.ok(!JSON.stringify(archive).includes(hidden.id));
  assert.ok(!JSON.stringify(archive).includes('Закрытый проект'));
});

test('project round trip remaps versions, users, groups and choices and preserves participation and authorship',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const source = '/projects/'+f.main.id;
  const version = await response<{id:string}>(await f.request(f.admin,source+'/versions','POST',{name:'Зимняя поставка'}),201);
  const component = await response<{id:string}>(await f.request(f.admin,source+'/components','POST',{name:'Складская приёмка'}),201);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_groups(name) VALUES('Бригада ночной смены') RETURNING id",
  );
  assert.ok(group);
  async function field(kind:string,name:string,options?:string[]) {
    return response<{id:string;options:{id:string;name:string}[]}>(
      await f.request(f.admin,'/custom-fields','POST',{kind,name,...(options && {options})}),201,
    );
  }
  const versions = await field('versions','Применимые поставки');
  const users = await field('users','Принимающие сотрудники');
  const groups = await field('groups','Бригады');
  const optionName = 'Сборная машина';
  const choice = await field('select','Тип поставки',[optionName]);
  const option = choice.options[0]!;
  const issue = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Сверить накладную по упаковкам'}),201);
  const issuePath = '/issues/'+issue.key;
  await response(await f.request(f.admin,issuePath,'PATCH',{
    assigneeId:f.member.id,extensions:{components:[component.id],customFields:{
      [versions.id]:[version.id],[users.id]:[f.member.id],[groups.id]:[group.id],[choice.id]:option.id,
    }},
  }),200);
  await response(await f.request(f.member,issuePath+'/comments','POST',{body:'Подтверждаю количество упаковок.'}),201);
  await response(await f.request(f.member,issuePath+'/worklogs','POST',{
    seconds:'25m',startedAt:'2026-11-24T07:00:00Z',comment:'Ручная проверка пломб',
  }),201);
  await response(await f.request(f.member,issuePath+'/votes','PUT',{}),200);
  await response(await f.request(f.member,issuePath+'/watchers','PUT',{}),200);
  const attachment = new FormData();
  attachment.append('file',new Blob(['Сверено по упаковкам.'],{type:'text/plain'}),'Акт сверки.txt');
  await response(await fetch(f.base+issuePath+'/attachments',{
    method:'POST',body:attachment,headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},
  }),201);
  const {rows:[resolved]} = await f.db.pool.query<{id:string}>('SELECT id FROM issue_resolutions ORDER BY position LIMIT 1');
  assert.ok(resolved);
  await f.db.pool.query('UPDATE issues SET resolution_id=$2,resolved_at=now() WHERE id=$1',[issue.id,resolved.id]);

  const archive = await records(await f.request(f.admin,source+'/site-export/archive?mode=project&stream=true'));
  const {rows:[hiddenAccount]} = await f.db.pool.query<{email:string}>(
    "UPDATE users SET email_visibility='hidden' WHERE id=$1 RETURNING email",[f.outsider.id],
  );
  assert.ok(hiddenAccount);
  const former = {id:randomUUID(),name:'Дежурный экспедитор',email:hiddenAccount.email};
  const foreignOption = randomUUID();
  const foreignGroup = randomUUID();
  const missingGroup = randomUUID();
  const foreignResolution = randomUUID();
  for (const {kind,data} of archive.items) {
    if (['comment','worklog','attachment'].includes(kind)) data.author=former.id;
    if (kind==='resolution') data.id=foreignResolution;
    if (kind==='issue') data.resolution_id=foreignResolution;
    if (kind==='principal' && data.token==='group:'+group.id) data.token='group:'+foreignGroup;
    if (kind==='fieldDefinition' && data.id===choice.id) data.options=[{id:foreignOption,name:optionName}];
    if (kind==='fieldValue' && data.field===choice.id) data.value=data.text_value=foreignOption;
    if (kind==='fieldValue' && data.field===groups.id) data.value=data.list_value=[foreignGroup,missingGroup];
  }
  archive.items.push({kind:'user',data:former},
    {kind:'principal',data:{token:'group:'+missingGroup,name:'Бригада исходной площадки'}});
  const target = await f.project('FIDELITY');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[target.id,f.member.id]);
  const path = '/projects/'+target.id+'/site-export';
  const {revision} = await response<{revision:string}>(await f.request(f.admin,path+'/configuration-state'),200);
  const {id:uploadId} = siteProjectUploadSchema.parse(await response(
    await f.request(f.admin,path+'/uploads','POST',{revision,header:archive.header}),201,
  ));
  const upload = path+'/uploads/'+uploadId;
  await response(await f.request(f.admin,upload,'PUT',{offset:0,records:archive.items}),200);
  const end = {end:true,records:archive.items.length};
  const preview = siteProjectImportPreviewSchema.parse(await response(
    await f.request(f.admin,upload+'/preview','POST',end),200,
  ));
  assert.deepEqual(preview.conflicts,[]);
  assert.ok(preview.people?.some(person=>person.sourceId===former.id && person.name===former.name && person.suggestedUserId===null));
  assert.ok(preview.omissions?.some(omission=>omission.code==='UNMATCHED_GROUP' && omission.count===1));
  await response(await f.request(f.admin,upload+'/import','POST',{
    ...end,userMappings:[{sourceId:former.id,choice:'existing'}],
  }),400);
  await response(await f.request(f.admin,upload+'/import','POST',{
    ...end,userMappings:[{sourceId:former.id,choice:'existing',userId:randomUUID()}],
  }),400);
  const queued = siteProjectImportJobSchema.parse(await response(await f.request(f.admin,upload+'/import','POST',{
    ...end,userMappings:[{sourceId:former.id,choice:'inactive'}],
  }),202));
  for (let attempt=0;;attempt++) {
    const job = siteProjectImportJobSchema.parse(await response(await f.request(f.admin,path+'/imports/'+queued.id),200));
    if (job.state==='completed') break;
    assert.notEqual(job.state,'failed',job.errorCode ?? '');
    assert.ok(attempt<150,'Import exceeded the test deadline');
    await delay(100);
  }
  const {rows:[installed]} = await f.db.pool.query<{
    id:string;assignee_id:string;resolution_id:string;history:string[];authors:string[];watching:boolean;voted:boolean;
  }>(`
    SELECT i.id,i.assignee_id,i.resolution_id,
      (SELECT array_agg(DISTINCT field) FROM issue_history WHERE issue_id=i.id) AS history,
      (SELECT array_agg(author_id) FROM (
        SELECT author_id FROM issue_comments WHERE issue_id=i.id
        UNION ALL SELECT author_id FROM worklog_entries WHERE issue_id=i.id
        UNION ALL SELECT author_id FROM issue_attachments WHERE issue_id=i.id
      ) records) AS authors,
      EXISTS (SELECT FROM issue_watchers WHERE issue_id=i.id AND user_id=$2) AS watching,
      EXISTS (SELECT FROM issue_votes WHERE issue_id=i.id AND user_id=$2) AS voted
    FROM issues i WHERE i.project_id=$1`,[target.id,f.member.id]);
  assert.ok(installed);
  assert.deepEqual([installed.resolution_id,installed.assignee_id,installed.watching,installed.voted],[resolved.id,f.member.id,true,true]);
  for (const name of ['assigneeId','components','customFields.'+choice.id]) assert.ok(installed.history.includes(name),name);
  assert.equal(installed.authors.length,3);
  assert.equal(new Set(installed.authors).size,1);
  assert.notEqual(installed.authors[0],f.admin.id);
  assert.notEqual(installed.authors[0],f.outsider.id);
  const {rows:[author]} = await f.db.pool.query('SELECT name,active FROM users WHERE id=$1',[installed.authors[0]]);
  assert.deepEqual(author,{name:former.name,active:false});
  const {rows:fields} = await f.db.pool.query<{field_id:string;value:unknown}>('SELECT field_id,value FROM customfield_values WHERE issue_id=$1',[installed.id]);
  const restored = Object.fromEntries(fields.map(({field_id,value})=>[field_id,value]));
  const {rows:[copiedVersion]} = await f.db.pool.query<{id:string}>('SELECT id FROM release_versions WHERE project_id=$1 AND name=$2',
    [target.id,'Зимняя поставка']);
  assert.ok(copiedVersion);
  assert.notEqual(copiedVersion.id,version.id);
  assert.deepEqual(restored[versions.id],[copiedVersion.id]);
  assert.deepEqual(restored[users.id],[f.member.id]);
  assert.deepEqual(restored[groups.id],[group.id]);
  assert.equal(restored[choice.id],option.id);
});
