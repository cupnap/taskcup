import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueFixture, response } from './issues-fixture';
import { uploadProject, waitForProjectImport } from './site-project-transfer-fixture';

test('type-specific option context and its selected value survive project transfer', async t => {
  const f = await issueFixture(t);
  const path = '/projects/'+f.main.id+'/custom-fields';
  const {rows:[type,another]} = await f.db.pool.query<{id:string}>(
    'SELECT id FROM issue_types WHERE project_id=$1 AND hierarchy_level=0 ORDER BY is_default DESC,position LIMIT 2',[f.main.id]);
  const field = await response<{id:string;options:{id:string}[]}>(await f.request(f.admin,path,'POST',{
    name:'Канал отгрузки',kind:'select',options:['Склад'],
  }),201);
  const context = await response<{id:string;options:{id:string}[]}>(await f.request(f.admin,path+'/'+field.id+'/contexts','POST',{
    name:'Отгрузка по договору',typeIds:[type!.id],options:['Терминал'],
  }),201);
  const alternate = await response<{id:string;options:{id:string}[]}>(await f.request(f.admin,path+'/'+field.id+'/contexts','POST',{
    name:'Поставка на склад',typeIds:[another!.id],options:['Речной порт'],
  }),201);
  await response(await f.request(f.admin,path+'/'+field.id+'/contexts/'+context.id,'PATCH',{
    defaultValue:context.options[0]!.id,
  }),200);
  const choices = [context.options[0]!.id,alternate.options[0]!.id];
  for (const [index,entry] of [type,another].entries()) {
    const choice=choices[index];
    const issue=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{
      title:index ? 'Записать поставку' : 'Передать вагон',typeId:entry!.id,extensions:{customFields:{[field.id]:choice}},
    }),201);
    const value=(await f.db.pool.query('SELECT value FROM customfield_values WHERE issue_id=$1 AND field_id=$2',[issue.id,field.id])).rows[0];
    assert.deepEqual(value,{value:choice});
  }
  const target = await f.project('CONTEXTS');
  const upload = await uploadProject(f,target.id);
  const preview = await response<{conflicts:unknown[];omissions:unknown[]}>(
    await f.request(f.admin,upload.path+'/preview','POST',upload.end),200);
  assert.deepEqual(preview.conflicts,[]);
  assert.deepEqual(preview.omissions,[]);
  const queued = await upload.start();
  await waitForProjectImport(f,target.id,queued.id,30000);
  const {rows:actual} = await f.db.pool.query(`
    SELECT i.title,c.name AS context,t.name AS type,c."default_value" AS "defaultValue",option->>'name' AS selection
    FROM issues i JOIN issue_types t ON t.id=i.type_id
    JOIN customfield_values v ON v.issue_id=i.id
    JOIN customfield_definitions f ON f.id=v.field_id AND f.owner_project_id=i.project_id
    JOIN customfield_contexts c ON c.field_id=f.id AND c.type_ids=ARRAY[i.type_id]
    CROSS JOIN LATERAL jsonb_array_elements(c.options) option
    WHERE i.project_id IN ($1,$2) AND option->>'id'=v.value#>>'{}'
    ORDER BY i.number,i.project_id`,[f.main.id,target.id]);
  assert.equal(actual.length,4);
  assert.deepEqual(actual[0],actual[1]);
  assert.deepEqual(actual[2],actual[3]);
  assert.deepEqual(actual.map(row=>row.selection),['Терминал','Терминал','Речной порт','Речной порт']);
  assert.equal(actual[0].defaultValue,choices[0]);
});

test('a same-name destination field blocks scoped import until the conflict is resolved',async t=>{
  const f = await issueFixture(t);
  const path = '/projects/'+f.main.id+'/custom-fields';
  const {rows:[type]} = await f.db.pool.query<{id:string}>(
    'SELECT id FROM issue_types WHERE project_id=$1 AND is_default',[f.main.id]);
  assert.ok(type);
  const name = 'Канал отгрузки';
  const definition = {kind:'select',name,options:['Склад']};
  const field = await response<{id:string}>(await f.request(f.admin,path,'POST',definition),201);
  await response(await f.request(f.admin,path+'/'+field.id+'/contexts','POST',{
    name:'По договору',typeIds:[type.id],options:['Терминал'],
  }),201);
  const target = await f.project('CONFLICT');
  const targetFields = '/projects/'+target.id+'/custom-fields';
  const upload = await uploadProject(f,target.id);
  const preview = () => f.request(f.admin,upload.path+'/preview','POST',upload.end)
    .then(result=>response<{conflicts:unknown[]}>(result,200));
  assert.deepEqual((await preview()).conflicts,[]);
  const existing = await response<{id:string}>(await f.request(f.admin,targetFields,'POST',definition),201);
  assert.deepEqual((await preview()).conflicts,[{code:'FIELD_CONTEXT_REFERENCE',reference:name}]);
  await response(await f.request(f.admin,upload.path+'/import','POST',upload.end),409);
  const {rows:[before]} = await f.db.pool.query('SELECT count(*)::int AS jobs FROM site_export_project_imports WHERE project_id=$1',[target.id]);
  assert.deepEqual(before,{jobs:0});
  await response(await f.request(f.admin,targetFields+'/'+existing.id,'PATCH',{name:'Канал приёмки'}),200);
  assert.deepEqual((await preview()).conflicts,[]);
  await waitForProjectImport(f,target.id,(await upload.start()).id,30000);
});
