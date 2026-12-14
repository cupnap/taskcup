import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Actor,FormTemplate,Issue,IssueForm} from '@taskcup/shared';
import {WebhookProjection} from '../src/modules/webhooks';
import {issueFixture,response} from './issues-fixture';

test('form search and webhook projections honor issue visibility and emit only form references',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Приёмка на терминале'}),201);
  const template=await response<FormTemplate>(await f.request(f.admin,'/projects/'+f.main.id+'/forms','POST',{
    name:'Диагностика',typeId:issue.typeId,fields:[{id:randomUUID(),label:'Тема',kind:'text',mapping:'title',required:true}],
  }),201);
  const attached=await response<IssueForm>(await f.request(f.member,'/issues/'+issue.key+'/forms','POST',{
    templateId:template.id,version:template.version,
  }),201);

  async function search(q:string) {
    return response<{count:number;items:{key:string}[]}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),200);
  }
  const formSearch=await search('project = SHIP AND formCount > 0 ORDER BY formCount DESC');
  assert.deepEqual(formSearch.items.map(item=>item.key),[issue.key]);
  const projected=f.app.get(WebhookProjection);
  await f.db.transaction(async ({client})=>{
    const {rows} = await client.query<{id:string;type:string}>(`SELECT id,type FROM outbox_events
      WHERE type IN ('forms.template.changed','forms.attached') ORDER BY position`);
    const refs = [];
    for (const row of rows) refs.push(await projected.reference(client,row.id,f.main.id));
    assert.equal(refs.length,2);
    const actor=(id:string):Actor=>({id,sysadmin:false,sessionId:''});
    const [configuration,attachment]=refs;
    assert.deepEqual(await projected.visibleObjects(client,actor(f.viewer.id),configuration!),[]);
    assert.deepEqual(await projected.visibleObjects(client,actor(f.admin.id),configuration!),[
      {kind:'form-template',id:template.id,projectId:f.main.id,operation:'created'},
    ]);
    assert.deepEqual(await projected.visibleObjects(client,actor(f.viewer.id),attachment!),[
      {kind:'issue-form',id:attached.id,projectId:f.main.id,issueId:issue.id,templateId:template.id,status:'open'},
    ]);
    assert.deepEqual(await projected.visibleObjects(client,actor(f.outsider.id),attachment!),[]);
    const {rows:[level]}=await client.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
      VALUES ($1,'Доступ диспетчеров',ARRAY['role:admin']) RETURNING id`,[f.main.id]);
    await client.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level!.id,issue.id]);
    assert.deepEqual(await projected.visibleObjects(client,actor(f.viewer.id),attachment!),[]);
    assert.deepEqual(await projected.visibleObjects(client,actor(f.admin.id),attachment!),[
      {kind:'issue-form',id:attached.id,projectId:f.main.id,issueId:issue.id,templateId:template.id,status:'open'},
    ]);
  });
  assert.deepEqual((await search('project = SHIP AND formCount > 0 ORDER BY formCount DESC')).items,[]);
  const hidden=await response(await f.request(f.viewer,'/issues/'+issue.key+'/forms'),404);
  assert.deepEqual(hidden,await response(await f.request(f.viewer,'/issues/SHIP-99999/forms'),404));
});

test('form count predicates, ordering and columns use the issue-specific reporter grant',async t=>{
  const f=await issueFixture(t);
  const authored=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверка груза от участника'}),201);
  const other=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверка груза от диспетчера'}),201);
  const template=await response<FormTemplate>(await f.request(f.admin,'/projects/'+f.main.id+'/forms','POST',{
    name:'Акт проверки',typeId:authored.typeId,
    fields:[{id:randomUUID(),label:'Тема',kind:'text',mapping:'title',required:true}],
  }),201);
  for (const issue of [authored,other]) await response(await f.request(f.admin,'/issues/'+issue.key+'/forms','POST',{
    templateId:template.id,version:template.version,
  }),201);
  await f.db.pool.query("UPDATE permission_extension_rules SET principals=ARRAY['author','role:admin','sysadmin'] WHERE action='forms.read'");
  const search=(q:string)=>f.request(f.member,'/query/search?'+new URLSearchParams({q,columns:'formCount'}))
    .then(r=>response<{items:{key:string;values:{formCount:number|null}}[]}>(r,200));
  assert.deepEqual((await search('project = SHIP AND formCount = 1 ORDER BY formCount')).items.map(row=>row.key),[authored.key]);
  assert.deepEqual((await search('project = SHIP AND NOT formCount = 2 ORDER BY formCount DESC NULLS LAST')).items
    .map(row=>[row.key,row.values.formCount]),[[authored.key,1]]);
  assert.deepEqual((await search('project = SHIP AND (formCount IS EMPTY OR formCount = 2) ORDER BY formCount')).items
    .map(row=>[row.key,row.values.formCount]),[[other.key,null]]);
  const all=await search('project = SHIP ORDER BY formCount DESC NULLS LAST');
  assert.deepEqual(all.items.map(row=>[row.key,row.values.formCount]),[[authored.key,1],[other.key,null]]);
});
