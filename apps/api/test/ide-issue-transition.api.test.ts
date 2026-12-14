import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue,IssueOptions,WorkflowScheme} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';

type Fixture=Awaited<ReturnType<typeof issueFixture>>;

async function revokeWhileIssueLocked(f:Fixture,issueId:string,tokenId:string,start:()=>Promise<Response>) {
  const locker=await f.db.pool.connect();
  let pending:Promise<Response>|undefined;
  try {
    await locker.query('BEGIN');
    await locker.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[issueId]);
    const {rows:[backend]}=await locker.query<{pid:number}>('SELECT pg_backend_pid() AS pid');
    pending=start();
    const deadline=Date.now()+5000;
    for (;;) {
      const waiting=await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
        AND $1=ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock'`,[backend!.pid]);
      if (waiting.rowCount) break;
      assert.ok(Date.now()<deadline,'The write is waiting for the issue row');
      await delay(25);
    }
    await response(await f.request(f.member,'/profile/tokens/'+tokenId,'DELETE'),204);
  } finally {
    await locker.query('ROLLBACK');
    locker.release();
  }
  return pending!;
}

test('IDE status updates compare the selected source under the issue lock',async t=>{
  const f=await issueFixture(t);
  const issue=await response<{key:string;statusId:string}>(await f.request(f.member,f.list,'POST',{
    title:'Восстановить обработку отменённых заказов',
  }),201);
  const path='/issues/'+issue.key;
  const choices=await response<{id:string}[]>(await f.request(f.member,path+'/transitions'),200);
  assert.ok(choices.length>=2);
  const [first,second]=choices;
  const update={statusId:first!.id,expectedStatusId:issue.statusId};
  await rejected(await f.request(f.member,path,'PATCH',{...update,expectedStatusId:'мусор'}),400,'INVALID_INPUT');
  await response(await f.request(f.viewer,path,'PATCH',update),403);
  const hidden=await response(await f.request(f.outsider,path,'PATCH',update),404);
  assert.deepEqual(await response(await f.request(f.outsider,'/issues/SHIP-99999','PATCH',update),404),hidden);
  const results=await Promise.all([
    f.request(f.member,path,'PATCH',update),
    f.request(f.member,path,'PATCH',{...update,statusId:second!.id}),
  ]);
  assert.deepEqual(results.map(result=>result.status).sort(),[200,409]);
  const changed=await response<{statusId:string}>(results.find(result=>result.status===200)!,200);
  const conflict=await response<{error:{code:string;message:string}}>(results.find(result=>result.status===409)!,409);
  assert.equal(conflict.error.code,'ISSUE_STATUS_STALE');
  assert.match(conflict.error.message,/загрузите задачу заново/i);
  assert.equal((await response<{statusId:string}>(await f.request(f.member,path),200)).statusId,changed.statusId);
});

test('IDE status updates recheck a token revoked while its transition waits for the issue',async t=>{
  const f=await issueFixture(t);
  const issue=await response<{id:string;key:string;statusId:string}>(await f.request(f.member,f.list,'POST',{
    title:'Проверка задержки выдачи',
  }),201);
  const path='/issues/'+issue.key;
  const [destination]=await response<{id:string}[]>(await f.request(f.member,path+'/transitions'),200);
  assert.ok(destination);
  const token=await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'IDE доставки',scopes:['read','write'],
  }),201);
  const result=await revokeWhileIssueLocked(f,issue.id,token.id,()=>fetch(f.base+path,{
    method:'PATCH',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
    body:JSON.stringify({statusId:destination.id,expectedStatusId:issue.statusId}),
  }));
  await rejected(result,401,'UNAUTHENTICATED');
  assert.equal((await response<{statusId:string}>(await f.request(f.member,path),200)).statusId,issue.statusId);
});

test('IDE comment submission rechecks token revocation after waiting for the issue row',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Расхождение на складе'}),201);
  const path='/issues/'+issue.key+'/comments';
  const token=await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Комментарий из IDE',scopes:['read','write'],
  }),201);
  const result=await revokeWhileIssueLocked(f,issue.id,token.id,()=>fetch(f.base+path,{
    method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
    body:JSON.stringify({body:'Материалы сверены'}),
  }));
  await rejected(result,401,'UNAUTHENTICATED');
  assert.deepEqual((await response<{items:unknown[]}>(await f.request(f.member,path),200)).items,[]);
});

test('IDE comment formatting follows issue access even without project browsing permission',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Расхождение на складе'}),201);
  await f.db.pool.query(`UPDATE permission_rules r SET principals=ARRAY['role:admin'] FROM projects p
    WHERE p.id=$1 AND r.scheme_id=p.permission_scheme_id AND r.action='project.view'`,[f.main.id]);
  const settings=await f.request(f.member,'/projects/'+f.main.id+'/editor-settings');
  assert.ok([403,404].includes(settings.status));
  const path='/issues/'+issue.key;
  const {renderer}=await response<{renderer:string}>(await f.request(f.member,path+'/ide/comment-renderer'),200);
  assert.ok(['plain','rich'].includes(renderer));
  await response(await f.request(f.member,path+'/comments','POST',{body:'Материалы сверены'}),201);
});

test('IDE discovers the missing typed transition fields and commits them with the current issue version',async t=>{
  const f=await issueFixture(t);
  const {id:reason}=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/custom-fields',
    'POST',{kind:'select',name:'Основание решения',options:['Заказ доставлен','Отказ получателя']}),201);
  const {statuses}=await response<IssueOptions>(await f.request(f.member,f.options),200);
  const done=statuses.find(status=>status.category==='done')!;
  const {rows:[scheme]}=await f.db.pool.query<{live:WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1',[f.main.id]);
  const edge=scheme!.live.workflows[0]!.transitions.find(transition=>transition.to===done.id)!;
  edge.requiredFields=[reason,'dueDate','title'];
  edge.screenFields=[reason,'dueDate','title'];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1',[f.main.id,scheme!.live]);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать дату поставки'}),201);
  await f.db.pool.query(`UPDATE issues SET updated_at='2026-03-19T13:01:02.321001Z' WHERE id=$1`,[issue.id]);
  const path='/issues/'+issue.key+'/ide';
  const token=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Токен IDE',scopes:['read','write'],
  }),201);
  const send=(route:string,method='GET',body?:unknown)=>fetch(f.base+route,{method,
    headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body)});
  await response(await send(path+'/transition-fields?statusId=мусор'),400);
  await response(await send('/issues/invalid/ide/transition-fields?statusId='+done.id),400);
  await rejected(await f.request(f.viewer,path+'/transition-fields?statusId='+done.id),403,'FORBIDDEN');
  const hidden=await response(await f.request(f.outsider,path+'/transition-fields?statusId='+done.id),404);
  assert.deepEqual(await response(await f.request(f.outsider,'/issues/SHIP-99999/ide/transition-fields?statusId='+done.id),404),hidden);
  const prepared=await response<{expectedStatusId:string;expectedUpdatedAt:string;
    fields:{id:string;name:string|null;kind:string;options:{id:string;name:string}[]}[]}>(await send(path+'/transition-fields?statusId='+done.id),200);
  assert.equal(prepared.expectedStatusId,issue.statusId);
  assert.deepEqual(prepared.fields.map(({id,name,kind})=>({id,name,kind})),[
    {id:reason,name:'Основание решения',kind:'select'},{id:'dueDate',name:null,kind:'date'},
  ]);
  const received=prepared.fields[0]!.options.find(option=>option.name==='Заказ доставлен')!.id;
  const update={statusId:done.id,expectedStatusId:prepared.expectedStatusId,expectedUpdatedAt:prepared.expectedUpdatedAt};
  await rejected(await send(path+'/transition','PATCH',{...update,expectedUpdatedAt:'2026-03-19T13:01:02.321001+91:19',fields:{}}),
    400,'INVALID_INPUT');
  await rejected(await send(path+'/transition','PATCH',{...update,fields:{dueDate:'2026-02-30'}}),400,'INVALID_INPUT');
  await rejected(await send(path+'/transition','PATCH',{...update,fields:{dueDate:'2026-12-01'}}),422,'WORKFLOW_REQUIRED_FIELD');
  await f.db.pool.query(`UPDATE issues SET updated_at='2026-03-19T13:01:02.321002Z' WHERE id=$1`,[issue.id]);
  const fields={dueDate:'2026-12-01',extensions:{customFields:{[reason]:received}}};
  await rejected(await send(path+'/transition','PATCH',{...update,fields}),409,'IDE_ISSUE_STALE');
  assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+issue.key),200)).statusId,issue.statusId);
  const refreshed=await response<typeof prepared>(await send(path+'/transition-fields?statusId='+done.id),200);
  const changed=await response<Issue>(await send(path+'/transition','PATCH',{...update,expectedUpdatedAt:refreshed.expectedUpdatedAt,fields}),200);
  assert.equal(changed.statusId,done.id);
  assert.equal(changed.dueDate,'2026-12-01');
  assert.deepEqual(changed.extensions?.customFields,{[reason]:received});
});

test('IDE assigns an eligible colleague and refuses a stale assignee without losing comments',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверить повреждённую упаковку'}),201);
  const path='/issues/'+issue.key;
  const assignment=path+'/ide/assignee';
  const choices=await response<{items:{id:string;name:string}[];allowUnassigned:boolean}>(
    await f.request(f.member,path+'/ide/assignees?limit=50'),200);
  assert.ok(choices.items.some(person=>person.id===f.member.id));
  assert.ok(!choices.items.some(person=>person.id===f.viewer.id || person.id===f.outsider.id));
  assert.equal(choices.allowUnassigned,true);
  await response(await f.request(f.viewer,assignment,'PATCH',{expectedAssigneeId:issue.assigneeId,assigneeId:f.member.id}),403);
  await response(await f.request(f.member,assignment,'PATCH',{expectedAssigneeId:issue.assigneeId,assigneeId:'не идентификатор'}),400);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'IDE только чтение',scopes:['read'],
  }),201);
  await response(await fetch(f.base+assignment,{method:'PATCH',
    headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:JSON.stringify({expectedAssigneeId:issue.assigneeId,assigneeId:f.member.id}),
  }),403);
  const recipient=issue.assigneeId===f.member.id?f.admin.id:f.member.id;
  const changed=await response<Issue>(await f.request(f.member,assignment,'PATCH',{expectedAssigneeId:issue.assigneeId,assigneeId:recipient}),200);
  assert.equal(changed.assigneeId,recipient);
  await rejected(await f.request(f.member,assignment,'PATCH',{expectedAssigneeId:issue.assigneeId,assigneeId:null}),409,'IDE_ISSUE_STALE');
  await response(await f.request(f.member,path+'/comments','POST',{body:'Склад заменил упаковку и поставил новую пломбу'}),201);
  const {items}=await response<{items:{body:string}[]}>(await f.request(f.viewer,path+'/comments'),200);
  assert.equal(items[0]!.body,'Склад заменил упаковку и поставил новую пломбу');
});
