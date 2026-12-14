import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {type AutomationStep,type Issue,type IssueOptions,type WorkflowScheme} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {IssueActivity,IssueReader,Issues,IssueTransitions,registerIssueExtension} from '../src/modules/issues';
import {QueryService} from '../src/modules/query';
import {RuleInterpreter,type RuleEvent} from '../src/modules/automation/interpreter';
import {AutomationRules} from '../src/modules/automation/rules';
import {issueFixture,response} from './issues-fixture';

async function setup(t:TestContext) {
  const f=await issueFixture(t);
  const access=f.app.get(AccessService);
  const engine=new RuleInterpreter(access,f.app.get(IssueReader),f.app.get(Issues),f.app.get(IssueActivity),
    f.app.get(IssueTransitions),f.app.get(QueryService));
  const storage=f.app.get(AutomationRules);
  const actor={id:f.admin.id,sysadmin:false,sessionId:''};
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Ночная доставка',labels:['овощи','фрукты']}),201);
  const rule=(steps:AutomationStep[])=>storage.save(actor,f.main.id,{name:'Сборка рейса',steps,trigger:{kind:'manual',inputs:[]},enabled:true,notifyOnError:true});
  const event:RuleEvent={issueId:issue.id,projectId:f.main.id,initiatorId:f.member.id,context:{inputs:{slot:'утро'}}};
  const run=async(steps:AutomationStep[],limit=100)=>{
    const r=await rule(steps);
    return f.db.transaction(tx=>engine.execute(tx,r,actor,event,limit));
  };
  const comments=async(id=issue.id)=>(await f.db.pool.query<{body:string}>('SELECT body FROM issue_comments WHERE issue_id=$1 ORDER BY created_at,id',[id])).rows.map(r=>r.body);
  return {...f,engine,rule,actor,issue,event,run,comments};
}

test('field, TQL, user and smart conditions follow edits and if/else lanes in one transaction',async t=>{
  const f=await setup(t);
  await f.run([{kind:'edit',fields:{title:'Рейс {{inputs.slot}}'}},
    {kind:'condition',condition:{kind:'field',field:'summary',operator:'equals',value:'Рейс утро'}},
    {kind:'condition',condition:{kind:'tql',query:'summary ~ "Рейс утро"'}},
    {kind:'condition',condition:{kind:'user',subject:'initiator',principal:'role:member'}},
    {kind:'if',condition:{kind:'smart',left:'{{issue.summary}}',operator:'matches',right:'^Рейс'}},
    {kind:'comment',parent:4,lane:'then',body:'{{triggerIssue.summary}} / {{issue.summary.replace("Рейс", "Маршрут")}} / {{issue.labels.join(", ")}}'},
    {kind:'comment',parent:4,lane:'else',body:'Ошибка'},
  ]);
  assert.deepEqual(await f.comments(),['Ночная доставка / Маршрут утро / овощи, фрукты']);
});

test('automation can run a hidden transition, create subtasks, branch and assign',async t=>{
  const f=await setup(t);
  const options=await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const to=options.statuses.find(s=>s.id!==f.issue.statusId)!;
  const {rows: [row]} = await f.db.pool.query<{live: WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id]);
  row!.live.workflows[0]!.transitions.find(edge => edge.to === to.id)!.conditions = [{kind: 'hidden'}];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, row!.live]);
  await f.run([{kind:'create',subtask:true,fields:{title:'Сверить {{issue.key}}'}},
    {kind:'branch',relation:'created'},{kind:'comment',parent:1,body:'В работе'},
    {kind:'branch',relation:'subtasks'},{kind:'assign',parent:3,mode:'fixed',users:[f.member.id]},
    {kind:'transition',statusId:to.id}]);
  const child=(await f.db.pool.query<{id:string;title:string;assignee_id:string}>('SELECT id,title,assignee_id FROM issues WHERE parent_id=$1',[f.issue.id])).rows[0];
  assert.ok(child);
  assert.equal(child.title,'Сверить '+f.issue.key);
  assert.equal(child.assignee_id,f.member.id);
  assert.deepEqual(await f.comments(child.id),['В работе']);
  assert.equal((await f.db.pool.query<{s:string}>('SELECT status_id AS s FROM issues WHERE id=$1',[f.issue.id])).rows[0]!.s,to.id);
});

test('round robin persists across runs; least busy assignment uses only active assignable candidates',async t=>{
  const f=await setup(t);
  const users=[f.admin.id,f.member.id];
  const r=await f.rule([{kind:'assign',mode:'roundRobin',users}]);
  const observed=[];
  for (let i=0;i<3;i++) {
    await f.db.transaction(tx=>f.engine.execute(tx,r,f.actor,f.event,20));
    observed.push((await f.db.pool.query<{id:string}>('SELECT assignee_id AS id FROM issues WHERE id=$1',[f.issue.id])).rows[0]!.id);
  }
  assert.deepEqual(observed,[users[0],users[1],users[0]]);
  await response(await f.request(f.admin,f.list,'POST',{title:'Дополнительная доставка',assigneeId:f.admin.id}),201);
  await f.run([{kind:'assign',mode:'balanced',users:[f.viewer.id,...users]}]);
  assert.equal((await f.db.pool.query<{id:string}>('SELECT assignee_id AS id FROM issues WHERE id=$1',[f.issue.id])).rows[0]!.id,f.member.id);
});

test('step limit and invalid expressions roll back preceding actions; actors cannot write hidden or out-of-scope issues',async t=>{
  const f=await setup(t);
  const steps:AutomationStep[]=[{kind:'comment',body:'Первый'},{kind:'comment',body:'Второй'}];
  await assert.rejects(f.run(steps,1));
  await assert.rejects(f.run([steps[0]!,{kind:'comment',body:'{{issue.constructor.name}}'}]));
  const r=await f.rule(steps);
  await assert.rejects(f.db.transaction(tx=>f.engine.execute(tx,r,{...f.actor,id:f.outsider.id},f.event,5)));
  const other=await f.project('OTHER');
  const o=await response<Issue>(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',{title:'Соседняя задача'}),201);
  await assert.rejects(f.db.transaction(tx=>f.engine.execute(tx,r,f.actor,{...f.event,issueId:o.id},5)));
  assert.deepEqual(await f.comments(),[]);
  assert.deepEqual(await f.comments(o.id),[]);
});

test('template expressions use typed manual inputs, JSON, list projection, arithmetic and UTC date operations',async t=>{
  const f=await setup(t);
  const input={date:'2024-02-28',count:3,json:'[{"n":2},{"n":5},{"n":2}]'};
  const r=await f.rule([{kind:'comment',body:'{{inputs.date.plusDays(1).format("dd/MM/yyyy")}} '+
    '{{inputs.date.plusDays(1).isoDate}} {{inputs.date.plusDays(1).jiraDate}} '+
    '{{inputs.date.diff(inputs.date.plusDays(3)).days}} {{inputs.json.jsonStringToObject.n.distinct.sum}} '+
    '{{#=}} ({{inputs.count}} + 2) * 4 / 2 {{/}} {{issue.summary.substring(0,6)}}'}]);
  await f.db.transaction(tx=>f.engine.execute(tx,r,f.actor,{...f.event,context:{inputs:input}},20));
  assert.deepEqual(await f.comments(),['29/02/2024 2024-02-29 2024-02-29 3 7 10 Ночная']);
});

test('linked, TQL, epic and parent branches respect issue visibility and project boundaries',async t=>{
  const f=await setup(t);
  const options=await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const epic=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Перевозки',typeId:options.types.find(v=>v.epic)!.id}),201);
  await response(await f.request(f.admin,'/issues/'+f.issue.key,'PATCH',{parentId:epic.id}),200);
  const other=await f.project('REMOTE');
  const create=(project:string,title:string)=>f.request(f.admin,'/projects/'+project+'/issues','POST',{title})
    .then(res=>response<Issue>(res,201));
  const hidden=await create(f.main.id,'Закрытая'),target=await create(f.main.id,'Открытая'),outside=await create(other.id,'Соседняя');
  const level=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Служебное',principals:['role:admin']}),201);
  await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId:level.id}),204);
  for (const id of [hidden.id,target.id,outside.id])
    await f.db.pool.query("INSERT INTO issue_links(source_id,target_id,kind) VALUES($1,$2,'blocks')",[f.issue.id,id]);
  const r=await f.rule([{kind:'branch',relation:'linked'},{kind:'comment',parent:0,body:'Связь'},
    {kind:'branch',relation:'parent'},{kind:'comment',parent:2,body:'Родитель'},
    {kind:'branch',relation:'epic'},{kind:'branch',parent:4,relation:'stories'},{kind:'comment',parent:5,body:'История'},
    {kind:'branch',relation:'tql',query:'summary ~ "Открытая"'},{kind:'comment',parent:7,body:'Поиск'}]);
  await f.db.transaction(tx=>f.engine.execute(tx,r,{...f.actor,id:f.member.id},f.event,30));
  assert.deepEqual(await f.comments(target.id),['Связь','Поиск']);
  assert.deepEqual(await f.comments(hidden.id),[]);
  assert.deepEqual(await f.comments(outside.id),[]);
  assert.deepEqual(await f.comments(epic.id),['Родитель']);
  assert.deepEqual(await f.comments(),['История']);
});

test('a related TQL branch retains the requested ORDER BY and extension actions see its current issue',async t=>{
  const f=await setup(t);
  const issues=[f.issue];
  for (const title of ['Ранний рейс','Поздний рейс'])
    issues.push(await response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201));
  const ascending=[...issues].sort((a,b)=>a.id.localeCompare(b.id));
  for (const [index,issue] of ascending.entries()) await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{dueDate:'2025-01-0'+(index+1)}),200);
  const {registerAutomationAction}=await import('../src/modules/automation/registry');
  const seen:string[]=[];
  const stop=registerAutomationAction('test.collect',async({issue},config)=>{
    assert.equal(config.key,issue?.key);
    seen.push(issue!.id);
  });
  t.after(stop);
  await f.run([{kind:'branch',relation:'tql',query:'due IS NOT EMPTY ORDER BY due DESC'},
    {kind:'extension',name:'test.collect',config:{key:'{{issue.key}}'},parent:0}]);
  assert.deepEqual(seen,ascending.reverse().map(i=>i.id));
});

test('template expressions and field conditions read registered presenters under both execution identities',async t=>{
  const f=await setup(t);
  const unregister=registerIssueExtension({key:'routeManifest',present:async (issues,person)=>
    new Map(issues.map(issue=>[issue.id,{lane:'Севилья',door:person.id===f.admin.id?'Только диспетчеру':'Закрыто'}]))});
  t.after(unregister);
  const actor={id:f.member.id,sysadmin:false,sessionId:''};
  const rule=await f.rule([
    {kind:'condition',condition:{kind:'field',field:'routeManifest.lane',operator:'equals',value:'Севилья'}},
    {kind:'comment',body:'Маршрут {{issue.routeManifest.lane}}, ворота {{issue.routeManifest.door}}.'},
  ]);
  await f.db.transaction(tx=>f.engine.execute(tx,rule,actor,f.event,10));
  assert.deepEqual(await f.comments(),['Маршрут Севилья, ворота .']);
});

test('default security levels hide the created issue from automation when either reader is excluded',async t=>{
  const f=await setup(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const level={id:randomUUID(),name:'Только диспетчер',principals:['role:admin']};
  const scheme=await response<{id:string}>(await f.request(f.admin,'/admin/issue-security-schemes','POST',
    {name:'Разбор повреждений',description:'',levels:[level],defaultLevelId:level.id}),201);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels/scheme','PUT',{schemeId:scheme.id}),200);
  const manager={...f.actor,sysadmin:true};
  const rules=f.app.get(AutomationRules);
  for(const [i,[actor,owner,visible]] of ([
    [f.member,f.admin,false],[f.admin,f.member,false],[f.admin,f.admin,true],
  ] as const).entries()){
    const title='Повреждённая упаковка '+i;
    const rule=await rules.save(manager,f.main.id,{name:'Перенаправить '+i,actorId:actor.id,ownerId:owner.id,
      enabled:true,notifyOnError:false,trigger:{kind:'manual',inputs:[]},steps:[
        {kind:'create',subtask:false,fields:{title}},{kind:'branch',relation:'created'},{kind:'comment',parent:1,body:'Внутренний осмотр'},
        {kind:'comment',body:'Оформлено ({{createdIssue.key}})'},
      ]});
    const result=await f.db.transaction(tx=>f.engine.execute(tx,rule,{...f.actor,id:actor.id,sysadmin:actor===f.admin},f.event,10));
    const {rows:[created]}=await f.db.pool.query<{id:string;key:string}>(
      "SELECT id,'SHIP-' || number AS key FROM issues WHERE title=$1",[title]);
    assert.ok(created);
    assert.equal(result.trace[0]?.issueId,visible?created.id:null);
    assert.deepEqual(await f.comments(created.id),visible?['Внутренний осмотр']:[]);
    assert.equal((await f.comments()).at(-1),'Оформлено ('+(visible?created.key:'')+')');
  }
});

test('smart issue descriptions render rich text, current mention names and attached filenames', async t => {
  const f = await setup(t);
  const {rows: [file]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    VALUES(gen_random_uuid(),$1,$2,'Накладная №7.pdf','application/pdf',12,false) RETURNING id`, [f.issue.id,f.admin.id]);
  const description = {type:'doc', version:1, content:[
    {type:'heading', attrs:{level:2}, content:[{type:'text', text:'Разгрузка'}]},
    {type:'paragraph', content:[
      {type:'text', text:'Согласовать с ', marks:[{type:'strong'}]},
      {type:'mention', attrs:{id:f.member.id}},
    ]},
    {type:'taskList', content:[{type:'taskItem',attrs:{localId:'seal',state:'TODO'},
      content:[{type:'text',text:'Проверить пломбу'}]}]},
    {type:'mediaSingle',content:[{type:'media',attrs:{type:'file',id:file!.id}}]},
  ]};
  await response(await f.request(f.admin,'/issues/'+f.issue.key,'PATCH',
    {description,descriptionVersion:f.issue.descriptionVersion}),200);
  await f.db.pool.query("UPDATE users SET name='Новый диспетчер' WHERE id=$1",[f.member.id]);
  await f.run([{kind:'comment',body:'{{issue.description}}'}]);
  assert.deepEqual(await f.comments(), ['Разгрузка\nСогласовать с @Новый диспетчер\n☐ Проверить пломбу\nНакладная №7.pdf']);
  await f.db.pool.query('DELETE FROM issue_attachments WHERE id=$1',[file!.id]);
  await f.run([{kind:'comment',body:'{{issue.description}}'}]);
  assert.equal((await f.comments()).at(-1),'Разгрузка\nСогласовать с @Новый диспетчер\n☐ Проверить пломбу');
});

test('smart descriptions check each mention for the actor and rule owner in current, parent and deleted issues', async t => {
  const f = await setup(t);
  const descriptions:string[] = [];
  const {registerAutomationAction} = await import('../src/modules/automation/registry');
  t.after(registerAutomationAction('test.snapshot', async (_context,config) => { descriptions.push(config.value!); }));
  const document = {type:'doc',version:1,content:[{type:'paragraph',content:[
    {type:'mention',attrs:{id:f.viewer.id}},{type:'text',text:' / '},{type:'mention',attrs:{id:f.member.id}},
  ]}]};
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const parent = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Заявка терминала', typeId:options.types.find(type => type.epic)!.id, description:document,
  }),201);
  await response(await f.request(f.admin,'/issues/'+f.issue.key,'PATCH',{
    parentId:parent.id, description:document, descriptionVersion:f.issue.descriptionVersion,
  }),200);
  const rule = await f.app.get(AutomationRules).save(f.actor,f.main.id,{
    name:'Проверка видимости адресатов', ownerId:f.member.id, enabled:true, notifyOnError:true,
    trigger:{kind:'manual',inputs:[]}, steps:[{kind:'extension',name:'test.snapshot',config:{
      value:'{{issue.description}} | {{issue.parent.description}}',
    }}],
  });
  const execute = (deleted=false) => f.db.transaction(tx => f.engine.execute(tx,rule,f.actor,{
    ...f.event,context:deleted ? {event:'issue.deleted'} : {},
  },10));
  await execute();
  assert.equal(descriptions.pop(),'@Единый Переплётчик / @Ведущий Карандашей | @Единый Переплётчик / @Ведущий Карандашей');
  const other = await f.project('NORTH',f.outsider);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES ($1,$2),($3,$4)',
    [f.member.id,f.main.id,f.viewer.id,other.id]);
  await execute();
  assert.equal(descriptions.pop(),'@… / @Ведущий Карандашей | @… / @Ведущий Карандашей');
  await response(await f.request(f.admin,'/issues/'+f.issue.key,'DELETE'),204);
  await execute(true);
  assert.equal(descriptions.pop(),'@… / @Ведущий Карандашей | @… / @Ведущий Карандашей');
});
