import assert from 'node:assert/strict';
import {createHmac, hkdfSync} from 'node:crypto';
import {createServer} from 'node:http';
import {test, type TestContext} from 'node:test';
import type {AutomationRule, Board, BoardMoveResult, Issue, IssueTransition, Page, PluginProcessCatalogEntry, WorkflowState} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';
import {until, withWebhookEnv} from './fixtures/webhooks';

type Call = {path:string; payload:Record<string,unknown>; signature:string; raw:string};

async function fixture(t:TestContext) {
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const calls:Call[]=[];
  const outcomes=new Map<string,boolean>();
  let sharedSecret='';
  let pendingPath='';
  let released: (()=>void)|undefined;
  const remote=createServer(async (req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw=Buffer.concat(chunks).toString();
    const payload=JSON.parse(raw) as Record<string,unknown>;
    const path=req.url!;
    if (path==='/lifecycle/installed') sharedSecret=String(payload.sharedSecret);
    if (path.startsWith('/lifecycle/')) {res.writeHead(204).end();return;}
    calls.push({path,payload,raw,signature:String(req.headers['x-taskcup-signature'])});
    if (path===pendingPath) await new Promise<void>(resolve=>{released=resolve;});
    if (outcomes.has(path)) res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({allowed:outcomes.get(path)}));
    else res.writeHead(503).end();
  });
  await new Promise<void>(resolve=>remote.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{released?.(); remote.closeAllConnections(); await new Promise<void>(resolve=>remote.close(()=>resolve()));});
  const addr=remote.address();
  assert.ok(addr && typeof addr==='object');
  const pluginKey='dispatch-rules';
  const manifest={
    schemaVersion:1, kind:'remote', baseUrl:'http://127.0.0.1:'+addr.port, key:pluginKey, name:'Правила диспетчерской',
    author:'Диспетчерская', description:'Сверка маршрутов и журнал подтверждения', version:'1.3.0', modules:[], events:[], scopes:['read'],
    process:{
      conditions:[{key:'dispatch-open',path:'/condition'}],
      validators:[{key:'verify-route',path:'/validate',proposedFields:['labels']}],
      postFunctions:[{key:'log-route',path:'/post'}],
      automationActions:[{key:'report-route',path:'/action'}],
    },
  };
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  async function install(expectedVersion?:string) {
    const release=expectedVersion?{...manifest,version:'1.3.1'}:manifest;
    const operation=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{
      manifest:release,projectId:f.main.id,consent:true,expectedVersion,
    }),202);
    const installed=await until(async ()=>{
      const job=await response<{status:string;errorCode:string|null}>(await f.request(f.admin,'/admin/plugins/operations/'+operation.id),200);
      return job.status==='pending'?undefined:job;
    },'Plugin is installed');
    assert.equal(installed.status,'done',installed.errorCode??'Plugin activation failed');
  }
  await install();
  const verify=(call:Call)=>{
    const [stamp,signature]=call.signature.split(',');
    assert.match(stamp??'',/^t=\d+$/);
    const key=Buffer.from(hkdfSync('sha256',sharedSecret,'','taskcup/plugins/v1/workflow',32));
    assert.equal(signature,'v1='+createHmac('sha256',key).update(stamp!.slice(2)+'.'+call.raw).digest('hex'));
  };
  return {f,calls,outcomes,pluginKey,install,verify,hold(path:string){pendingPath=path;},release(){pendingPath='';released?.();}};
}

test('plugin workflow rules enforce transition access, validate writes and queue follow-up actions after commit',async t=>{
  const {f,calls,outcomes,pluginKey,verify,hold,release,install}=await fixture(t);
  const route='/projects/'+f.main.id+'/workflow';
  const moduleRoute=route+'/plugin-modules';
  await response(await f.request(f.member,moduleRoute),403);
  const options=await response<Page<PluginProcessCatalogEntry>>(await f.request(f.admin,moduleRoute),200);
  assert.deepEqual(options.items.map(item=>item.moduleKey).sort(),['dispatch-open','log-route','verify-route']);
  assert.ok(options.items.every(item=>item.pluginKey===pluginKey));
  const state=await response<WorkflowState>(await f.request(f.admin,route),200);
  const initial=state.live.workflows[0]!.initialStatusId;
  const edge=state.live.workflows[0]!.transitions.find(rule=>rule.to!==initial && (rule.from===initial || rule.from===null))!;
  Object.assign(edge,{
    pluginConditions:[{pluginKey,moduleKey:'dispatch-open'}],
    pluginValidators:[{pluginKey,moduleKey:'verify-route',config:{region:'Севилья'}}],
    pluginPostFunctions:[{pluginKey,moduleKey:'log-route'}],
  });
  await response(await f.request(f.member,route+'/draft','PUT',{version:state.version,scheme:state.live}),403);
  const save=await response<WorkflowState>(await f.request(f.admin,route+'/draft','PUT',{version:state.version,scheme:state.live}),200);
  const stored=save.draft?.workflows[0]?.transitions.find(item=>item.to===edge.to);
  assert.match(stored?.pluginValidators?.[0]?.installationId??'',/^[\da-f-]{36}$/i);
  await response(await f.request(f.admin,route+'/publish','POST',{version:save.version}),200);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать накладную №178 — склад Севилья'}),201);
  assert.equal(issue.statusId,initial);
  const path='/issues/'+issue.key;
  const transitions=async ()=>(await response<IssueTransition[]>(await f.request(f.member,path+'/transitions'),200)).map(item=>item.id);
  const transition=(actor:typeof f.member, statusId:string)=>f.request(actor,path,'PATCH',{statusId,labels:['маршрут согласован']});
  outcomes.set('/condition',false);
  assert.ok(!(await transitions()).includes(edge.to));
  await rejected(await transition(f.member,edge.to),409,'ISSUE_TRANSITION_UNAVAILABLE');
  await rejected(await transition(f.member,'not-an-id'),400,'INVALID_INPUT');
  const before=calls.length;
  await response(await transition(f.outsider,edge.to),404);
  assert.equal(calls.length,before);

  outcomes.set('/condition',true);
  assert.ok((await transitions()).includes(edge.to));
  outcomes.set('/validate',false);
  await rejected(await transition(f.member,edge.to),422,'WORKFLOW_PLUGIN_VALIDATION');
  outcomes.delete('/validate');
  await rejected(await transition(f.member,edge.to),409,'WORKFLOW_PLUGIN_UNAVAILABLE');
  outcomes.set('/validate',true);
  hold('/validate');
  await rejected(await transition(f.member,edge.to),409,'WORKFLOW_PLUGIN_UNAVAILABLE');
  release();
  assert.equal((await response<Issue>(await f.request(f.member,path),200)).statusId,initial);
  assert.ok(calls.every(call=>call.path!=='/post'));

  assert.equal((await response<Issue>(await transition(f.member,edge.to),200)).statusId,edge.to);
  const post=await until(()=>calls.find(call=>call.path==='/post'),'Post function hit the unavailable provider');
  assert.deepEqual(post.payload.payload,{config:{},transition:{sourceStatusId:initial,destinationStatusId:edge.to}});
  await install('1.3.0');
  outcomes.set('/post',true);
  await until(()=>calls.find(call=>call.path==='/post' && call.payload.id===post.payload.id &&
    call.payload.version==='1.3.1'),'Committed post function retries on the new version');
  for (const call of calls.filter(item=>item.path==='/condition'||item.path==='/validate')) verify(call);
  assert.deepEqual(calls.find(item=>item.path==='/validate')?.payload.proposal,{labels:['маршрут согласован']});
  for (const call of calls) {
    assert.equal(call.payload.issueId,issue.id);
    assert.ok(!call.raw.includes(issue.title));
    assert.ok(!call.raw.includes(sharedSecretPlaceholder));
  }
  const recorded=await f.db.pool.query('SELECT FROM issue_history WHERE issue_id=$1 AND field=\'statusId\'',[issue.id]);
  assert.equal(recorded.rowCount,1);
});

const sharedSecretPlaceholder = '"sharedSecret"';

test('disabling during validation rejects the stale decision and reinstalling a trusted app restores the rule',async t=>{
  const {f,calls,outcomes,pluginKey,hold,release,install}=await fixture(t);
  const route='/projects/'+f.main.id+'/workflow';
  const {live,version}=await response<WorkflowState>(await f.request(f.admin,route),200);
  const initial=live.workflows[0]!.initialStatusId;
  const edge=live.workflows[0]!.transitions.find(rule=>rule.to!==initial && (rule.from===initial || rule.from===null))!;
  Object.assign(edge,{pluginValidators:[{pluginKey,moduleKey:'verify-route'}]});
  const save=await response<WorkflowState>(await f.request(f.admin,route+'/draft','PUT',{version,scheme:live}),200);
  await response(await f.request(f.admin,route+'/publish','POST',{version:save.version}),200);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Переход при отключении сервиса'}),201);
  const path='/issues/'+issue.key;
  outcomes.set('/validate',true);
  hold('/validate');
  const moving=f.request(f.member,path,'PATCH',{statusId:edge.to});
  await until(()=>calls.find(call=>call.path==='/validate'),'Validation is running');
  await response(await f.request(f.admin,'/admin/plugins/'+pluginKey,'PATCH',{enabled:false}),202);
  release();
  await rejected(await moving,409,'WORKFLOW_PLUGIN_UNAVAILABLE');
  assert.equal((await response<Issue>(await f.request(f.member,path),200)).statusId,issue.statusId);
  const usage='/admin/plugins/'+pluginKey+'/workflow-usage';
  await response(await f.request(f.viewer,usage),403);
  const {items}=await response<{items:{projectId:string;workflowName:string;draft:boolean}[]}>(
    await f.request(f.admin,usage),200);
  assert.ok(items.some(item=>item.projectId===f.main.id && item.workflowName===live.workflows[0]!.name && !item.draft));
  const missing=await response(await f.request(f.admin,'/admin/plugins/unknown-app/workflow-usage'),404);
  const projectAdmin=await f.user('Администратор соседнего проекта');
  await f.project('OTHER',projectAdmin);
  assert.deepEqual(await response(await f.request(projectAdmin,usage),404),missing);
  await response(await f.request(f.admin,'/admin/plugins/'+pluginKey,'DELETE',{confirm:true}),202);
  await install();
  const prior=calls.length;
  assert.equal((await response<Issue>(await f.request(f.member,path,'PATCH',{statusId:edge.to}),200)).statusId,edge.to);
  assert.equal(calls.length,prior+1);
});

test('a configured skip permits an unavailable validator, audits it once and still enforces a real rejection',async t=>{
  const {f,outcomes,pluginKey}=await fixture(t);
  const route='/projects/'+f.main.id+'/workflow';
  const {live,version}=await response<WorkflowState>(await f.request(f.admin,route),200);
  const initial=live.workflows[0]!.initialStatusId;
  const edge=live.workflows[0]!.transitions.find(rule=>rule.to!==initial && (rule.from===initial || rule.from===null))!;
  edge.pluginValidators=[{pluginKey,moduleKey:'verify-route',onUnavailable:'skip'}];
  const draft=await response<WorkflowState>(await f.request(f.admin,route+'/draft','PUT',{version,scheme:live}),200);
  await response(await f.request(f.admin,route+'/publish','POST',{version:draft.version}),200);
  const first=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать поставку при сбое связи'}),201);
  const second=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать поставку с нарушением маршрута'}),201);
  const transitioned=await response<Issue>(await f.request(f.member,'/issues/'+first.key,'PATCH',{statusId:edge.to}),200);
  assert.equal(transitioned.statusId,edge.to);
  outcomes.set('/validate',false);
  await rejected(await f.request(f.member,'/issues/'+second.key,'PATCH',{statusId:edge.to}),422,'WORKFLOW_PLUGIN_VALIDATION');
  const {rows}=await f.db.pool.query(`
    SELECT object_id,project_id,plugin_key FROM audit_entries WHERE action='plugins.workflow.skip'`);
  assert.deepEqual(rows,[{object_id:first.id,project_id:f.main.id,plugin_key:pluginKey}]);
});

test('a single card drag excludes unavailable plugin conditions before offering a destination',async t=>{
  const {f,calls,outcomes,pluginKey}=await fixture(t);
  const project='/projects/'+f.main.id;
  const board=await response<Board>(await f.request(f.admin,project+'/boards','POST',{name:'Очередь рейсов',kind:'kanban'}),201);
  const [todo,working,done]=board.columns;
  const path='/boards/'+board.id;
  const configured=await response<Board>(await f.request(f.admin,path,'PATCH',{
    name:board.name,version:board.version,swimlanes:'none',
    columns:[todo,{...working,statusIds:[...working!.statusIds,...done!.statusIds]},{...done,statusIds:[]}],
  }),200);
  const workflow=project+'/workflow';
  const {live,version}=await response<WorkflowState>(await f.request(f.admin,workflow),200);
  const gated=live.workflows[0]!.transitions.find(edge=>edge.to===done!.statusIds[0])!;
  gated.pluginConditions=[{pluginKey,moduleKey:'dispatch-open'}];
  const saved=await response<WorkflowState>(await f.request(f.admin,workflow+'/draft','PUT',{version,scheme:live}),200);
  await response(await f.request(f.admin,workflow+'/publish','POST',{version:saved.version}),200);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Перенести накладную в обработку'}),201);
  outcomes.set('/condition',false);
  const choice=await response<BoardMoveResult>(await f.request(f.member,path+'/move','POST',{
    version:configured.version,issueIds:[issue.id],columnId:working!.id,
  }),200);
  assert.equal(choice.kind,'moved');
  assert.equal(choice.kind==='moved' && choice.items[0]?.statusId,working!.statusIds[0]);
  assert.equal(calls.filter(call=>call.path==='/condition').length,1);
});

test('plugin automation actions queue authorized work and reject unknown modules',async t=>{
  const {f,calls,outcomes,pluginKey}=await fixture(t);
  const route='/projects/'+f.main.id+'/automation/rules';
  const action={kind:'pluginAction',pluginKey,moduleKey:'report-route',config:{department:'Склад'}};
  const rule={name:'Проверка маршрута',trigger:{kind:'manual'},steps:[action]};
  await response(await f.request(f.member,route,'POST',rule),403);
  await response(await f.request(f.admin,route,'POST',{...rule,steps:[{...action,moduleKey:'missing'}]}),400);
  const saved=await response<AutomationRule>(await f.request(f.admin,route,'POST',rule),201);
  const step=saved.steps[0];
  assert.ok(step?.kind==='pluginAction' && step.installationId);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Перенос заявки на следующий рейс'}),201);
  outcomes.set('/action',true);
  await response(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+saved.id+'/run','POST',{}),202);
  const call=await until(()=>calls.find(entry=>entry.path==='/action'),'Automation action is delivered');
  assert.equal(call.payload.issueId,issue.id);
  assert.deepEqual(call.payload.payload,{department:'Склад'});
});
