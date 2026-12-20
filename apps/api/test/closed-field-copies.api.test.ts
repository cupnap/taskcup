import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {
  CustomFieldDefinition,Issue,Project,ProjectTemplate,SiteProjectImportPreview,WorkflowApprovalRound,WorkflowEdge,WorkflowState,
} from '@taskcup/shared';
import {withdrawProjectFields} from '../src/modules/customfields';
import {closedFieldsFixture,publishWorkflow} from './fixtures/closed-fields';
import {response} from './issues-fixture';
import {projectImportStatus,transferPath,uploadProject,waitFor} from './site-project-transfer-fixture';

// Two bans over fields of the project and one over a field every project has.
async function fixture(t:TestContext) {
  const f=await closedFieldsFixture(t);
  const performer=await f.create<CustomFieldDefinition>(f.mainPath+'/custom-fields',{name:'Исполнитель работ',kind:'user'});
  const permit=await f.create<CustomFieldDefinition>('/custom-fields',{name:'Таможенный статус',kind:'select',options:['Выпущен','Задержан']});
  const held=permit.options[1]!.id;
  await response(await f.request(f.admin,'/issues/'+f.issue.key,'PATCH',{extensions:{customFields:{[performer.id]:f.member.id,[permit.id]:held}}}),200);
  const shift=await f.group('Смена А',[f.member.id,f.viewer.id]);
  const ban:Partial<WorkflowEdge>={requiredFields:[f.seal.id,'dueDate'],conditions:[{kind:'field-value',field:permit.id,value:held,negate:true}],
    validators:[{kind:'regex',field:f.seal.id,pattern:'^ВЫПУСК'}]};
  const ids=await publishWorkflow(f,(live,{todo,review,done})=>{for (const flow of live.workflows) {
    // The outcomes of an approval lead through transitions of their own, without required fields.
    const open=flow.transitions.filter(edge=>edge.to!==done),accept=flow.transitions.find(edge=>edge.to===done)!;
    flow.transitions=[...open,{...accept,from:review},{...accept,...ban,from:todo}];
    flow.approvals=[{statusId:review,name:'Приёмка',approvedStatusId:done,declinedStatusId:todo,approverIds:[],source:{kind:'groups',groupIds:[shift]},exclude:[performer.id],requiredApprovals:1}];
  }});
  const closed=[f.seal,performer,permit],names=closed.map(field=>field.name).sort();
  const hideAll=()=>Promise.all(closed.map(field=>f.hide(field.id)));
  return {...f,...ids,performer,permit,closed,names,hideAll};
}
type F=Awaited<ReturnType<typeof fixture>>;

// The copy has fields of its own, hidden like those of the source. A field it shares or had before stays open, and only the rules over it wait.
async function waitsForAdministrator(f:F,project:{id:string;key:string},issue?:Issue,open=['Таможенный статус']) {
  const path='/projects/'+project.id;
  const {live}=await response<WorkflowState>(await f.request(f.admin,path+'/workflow'),200);
  const flow=live.workflows[0]!,status=(category:string)=>live.statuses.find(item=>item.category===category)!.id;
  const edge=flow.transitions.find(item=>item.to===status('done') && item.validators?.length)!;
  const catalogue=async()=>(await response<{items:CustomFieldDefinition[]}>(await f.request(f.admin,path+'/custom-fields?manage=true&limit=100'),200)).items;
  const fields=(await catalogue()).filter(field=>field.sourceClosed || field.rulesUnconfirmed);
  assert.deepEqual(fields.map(field=>[field.name,field.sourceClosed,field.rulesUnconfirmed]),
    f.names.map(name=>open.includes(name)?[name,undefined,true]:[name,{canShow:true},undefined]));
  const local=(name:string)=>fields.find(field=>field.name===name)!.id;
  assert.deepEqual([edge.requiredFields,edge.conditions?.map(rule=>'field' in rule && rule.field),edge.validators?.map(rule=>'field' in rule && rule.field),flow.approvals?.[0]?.exclude],
    [[local('Номер пломбы'),'dueDate'],[local('Таможенный статус')],[local('Номер пломбы')],[local('Исполнитель работ')]]);
  const moved=issue ?? await response<Issue>(await f.request(f.admin,path+'/issues','POST',{title:'Новая поставка',dueDate:'2026-12-31'}),201);
  const refused=await f.request(f.admin,'/issues/'+moved.key,'PATCH',{statusId:status('done'),dueDate:'2026-12-31'});
  const {error}=await response<{error:{code:string;message:string}}>(refused,409);
  assert.equal(error.code,'WORKFLOW_FIELD_CLOSED');
  assert.match(error.message,/Таможенный статус/u);
  await response(await f.request(f.admin,'/issues/'+moved.key,'PATCH',{statusId:status('in_progress')}),200);
  const {items:[round]}=await response<{items:WorkflowApprovalRound[]}>(await f.request(f.admin,'/issues/'+moved.key+'/approvals'),200);
  assert.deepEqual([round!.approvals,round!.needsApprovers,round!.closedFields],[[],true,['Исполнитель работ']]);
  for (const field of fields) await response(await f.request(f.admin,path+'/custom-fields/'+field.id+(field.sourceClosed?'/show-again':'/confirm-rules'),'POST'),200);
  assert.ok((await catalogue()).every(field=>!field.sourceClosed && !field.rulesUnconfirmed));
}

test('a template keeps the rules over hidden fields, names the fields, and a project made from it waits for its administrator',async t=>{
  const f=await fixture(t);
  await f.hideAll();
  const template=await f.create<ProjectTemplate>('/projects/templates',{name:'Приёмка',sourceProjectId:f.main.id});
  assert.deepEqual(template.closedFields,f.names);
  const listed=await response<{items:ProjectTemplate[]}>(await f.request(f.admin,'/projects/templates'),200);
  assert.ok(listed.items.every(item=>!item.closedFields));
  await waitsForAdministrator(f,await f.create<Project>('/projects',{key:'COPY',name:'Новый склад',templateId:template.id}));
});

test('a template of a project without hidden fields has nothing to warn about and its rules follow its own fields',async t=>{
  const f=await fixture(t),template=await f.create<ProjectTemplate>('/projects/templates',{name:'Приёмка',sourceProjectId:f.main.id});
  assert.equal(template.closedFields,undefined);
  const {id}=await f.create<Project>('/projects',{key:'COPY',name:'Новый склад',templateId:template.id});
  const {items}=await response<{items:CustomFieldDefinition[]}>(await f.request(f.admin,'/projects/'+id+'/custom-fields'),200);
  const {live}=await response<WorkflowState>(await f.request(f.admin,'/projects/'+id+'/workflow'),200);
  assert.deepEqual(live.workflows[0]!.approvals![0]!.exclude,[items.find(field=>field.name==='Исполнитель работ')!.id]);
});

async function archived(f:F,query:string) {
  const reply=await f.request(f.admin,f.mainPath+'/site-export/archive?'+query),text=await reply.text();
  assert.equal(reply.status,200,text);
  return {text,archive:JSON.parse(text.split('\n')[0]!) as {closedFields?:{name:string}[]}};
}

test('an archive names the hidden fields, keeps the rules over them and none of their values',async t=>{
  const f=await fixture(t),modes=['mode=project&stream=false','mode=configuration','mode=project&stream=true'];
  const state=()=>f.request(f.admin,f.mainPath+'/site-export/configuration-state').then(reply=>response<{closedFields?:string[]}>(reply,200));
  assert.equal((await state()).closedFields,undefined);
  for (const query of modes) assert.equal((await archived(f,query)).archive.closedFields,undefined);
  await f.hideAll();
  assert.deepEqual((await state()).closedFields,f.names);
  for (const query of modes) {
    const {text,archive}=await archived(f,query);
    assert.deepEqual(archive.closedFields?.map(field=>field.name).sort(),f.names,query);
    assert.ok(!text.includes('ПЛОМБА-7741'),query);
  }
});

for (const own of [false,true]) test('a project restored from an archive waits for its administrator over the fields hidden in the source'+(own?', also where it has such a field':''),async t=>{
  const f=await fixture(t),target=await f.project('RESTORE');
  await f.hideAll();
  if (own) await f.create('/projects/'+target.id+'/custom-fields',{name:'Номер пломбы',kind:'text'});
  const archive=await uploadProject(f,target.id),job=await archive.start();
  await finished(f,target.id,job.id,'completed');
  await waitsForAdministrator(f,{id:target.id,key:'RESTORE'},await response<Issue>(await f.request(f.admin,'/issues/RESTORE-1'),200),
    ['Таможенный статус',...own?['Номер пломбы']:[]]);
});

for (const way of ['archive','template'] as const) test('a copy with a rule over a closed field leaves the shared field as it is, and the rule counts once it is confirmed: '+way,async t=>{
  const f=await closedFieldsFixture(t);
  const customs=await f.create<CustomFieldDefinition>('/custom-fields',{name:'Таможенный статус',kind:'text'}),field=customs.id;
  await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows) for (const edge of flow.transitions)
    if (edge.to===ids.done) Object.assign(edge,{requiredFields:[field],validators:[{kind:'regex',field,pattern:'^ВЫПУЩЕН'}],postFunctions:[{kind:'copy-field',field:'title',source:field}]});});
  await f.hide(field);
  const target=way==='archive'?await f.project('RESTORE'):await f.create<Project>('/projects',{key:'COPY',name:'Новый склад',
    templateId:(await f.create<ProjectTemplate>('/projects/templates',{name:'Приёмка',sourceProjectId:f.main.id})).id});
  if (way==='archive') await finished(f,target.id,(await (await uploadProject(f,target.id)).start()).id,'completed');
  const path='/projects/'+target.id,{live}=await response<WorkflowState>(await f.request(f.admin,path+'/workflow'),200),done=live.statuses.find(item=>item.category==='done')!.id;
  const issue=await f.create<Issue>(path+'/issues',{title:'Новая поставка',extensions:{customFields:{[field]:'ВЫПУЩЕН-12'}}});
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[target.id,f.member.id]);
  const move=()=>f.request(f.member,'/issues/'+issue.key,'PATCH',{statusId:done,extensions:{customFields:{[field]:'ВЫПУЩЕН-13'}}});
  const held=await response<{error:{code:string;message:string}}>(await move(),422);
  assert.deepEqual([held.error.code,held.error.message.includes('Таможенный')],['WORKFLOW_FIELD_CLOSED',false]);
  const confirm=path+'/custom-fields/'+field+'/confirm-rules';
  await response(await f.request(f.member,confirm,'POST'),403);
  await response(await f.request(f.admin,confirm,'POST'),200);
  await response(await f.request(f.admin,confirm,'POST'),404);
  assert.equal((await response<Issue>(await move(),200)).title,'ВЫПУЩЕН-13');
});

test('a workflow published without rules over the field leaves nothing to confirm',async t=>{
  const f=await fixture(t);
  await f.hideAll();
  const template=await f.create<ProjectTemplate>('/projects/templates',{name:'Приёмка',sourceProjectId:f.main.id});
  const copy=await f.create<Project>('/projects',{key:'COPY',name:'Новый склад',templateId:template.id}),mainPath='/projects/'+copy.id;
  const unconfirmed=async()=>(await response<{items:CustomFieldDefinition[]}>(await f.request(f.admin,mainPath+'/custom-fields?manage=true&limit=100'),200)).items
    .filter(field=>field.rulesUnconfirmed).map(field=>field.name);
  assert.deepEqual(await unconfirmed(),['Таможенный статус']);
  await publishWorkflow({...f,mainPath},live=>{for (const flow of live.workflows) for (const edge of flow.transitions) delete edge.conditions;});
  assert.deepEqual(await unconfirmed(),[]);
});

test('a configuration archive keeps the rules over hidden fields as well',async t=>{
  const f=await fixture(t),target=await f.project('RESTORE'),path=transferPath(target.id);
  await f.hideAll();
  const {archive}=await archived(f,'mode=configuration');
  const {revision}=await response<{revision:string}>(await f.request(f.admin,path+'/configuration-state'),200);
  const preview=await response<SiteProjectImportPreview>(await f.request(f.admin,path+'/preview','POST',{revision,archive}),200);
  assert.deepEqual(preview.conflicts,[]);
  const job=await response<{id:string}>(await f.request(f.admin,path+'/import','POST',{revision,archive}),202);
  await finished(f,target.id,job.id,'completed');
  await waitsForAdministrator(f,{id:target.id,key:'RESTORE'});
});

const finished=(f:Pick<F,keyof Awaited<ReturnType<typeof closedFieldsFixture>>>,projectId:string,id:string,expected:'completed'|'failed')=>waitFor('the import',30_000,async()=>{
  const job=await projectImportStatus(f,projectId,id);
  if (job.state!=='completed' && job.state!=='failed') return;
  assert.equal(job.state,expected,job.errorCode ?? '');
  return job;
});

test('an import that is undone leaves nothing to confirm',async t=>{
  const f=await fixture(t),target=await f.project('RESTORE');
  await f.hideAll();
  const archive=await uploadProject(f,target.id),{pool}=f.db;
  const held=async()=>(await pool.query('SELECT FROM customfield_unconfirmed_rules WHERE project_id=$1 UNION ALL SELECT FROM customfield_withdrawals WHERE project_id=$1',[target.id])).rowCount;
  // Whoever started the import loses the account once its first issue is in.
  await pool.query(`CREATE TABLE seen_rules(total bigint);
    CREATE FUNCTION lose_account() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO seen_rules SELECT count(*) FROM customfield_unconfirmed_rules WHERE project_id=NEW.project_id;
      UPDATE users SET active=false WHERE id='${f.admin.id}';
      RETURN NULL;
    END $$;
    CREATE TRIGGER lose_account AFTER INSERT ON issues FOR EACH ROW WHEN (NEW.project_id='${target.id}') EXECUTE FUNCTION lose_account()`);
  const job=await archive.start();
  await waitFor('the import',30_000,async()=>(await pool.query("SELECT FROM site_export_project_imports WHERE id=$1 AND state='failed'",[job.id])).rowCount || undefined);
  assert.deepEqual([(await pool.query<{total:string}>('SELECT total FROM seen_rules LIMIT 1')).rows[0]?.total,await held()],['1',0]);
});

async function oldArchive(t:TestContext) {
  const f=await closedFieldsFixture(t),target=await f.project('RESTORE');
  const own=await f.create<CustomFieldDefinition>('/projects/'+target.id+'/custom-fields',{name:'Номер пломбы',kind:'text'});
  const archive=await uploadProject(f,target.id);
  return {f,target,archive,hide:(hidden:boolean|null)=>f.db.transaction(tx=>withdrawProjectFields(tx,target.id,[{id:own.id,hidden}])),
    values:async()=>(await f.db.pool.query('SELECT FROM customfield_values WHERE field_id=$1',[own.id])).rowCount};
}

test('an archive with values of a field the project hides is refused and names the field',async t=>{
  const {f,target,archive,hide,values}=await oldArchive(t);
  await hide(true);
  const preview=await response<SiteProjectImportPreview>(await f.request(f.admin,archive.path+'/preview','POST',archive.end),200);
  assert.deepEqual(preview.conflicts,[{code:'FIELD_CLOSED',reference:'Номер пломбы'}]);
  await response(await f.request(f.admin,archive.path+'/import','POST',archive.end),409);
  await hide(null);
  await finished(f,target.id,(await archive.start()).id,'completed');
  assert.equal(await values(),1);
});

test('a queued import stops when the project hides a field the archive has values for',async t=>{
  const {f,target,archive,hide,values}=await oldArchive(t);
  await f.db.pool.query("ALTER TABLE site_export_project_imports ALTER COLUMN ready_at SET DEFAULT 'infinity'");
  const job=await archive.start();
  await hide(true);
  await f.db.pool.query('UPDATE site_export_project_imports SET ready_at=clock_timestamp()');
  assert.equal((await finished(f,target.id,job.id,'failed')).errorCode,'SITE_PROJECT_IMPORT_FIELD_CLOSED');
  assert.equal(await values(),0);
});
