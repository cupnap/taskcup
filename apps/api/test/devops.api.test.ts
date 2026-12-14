import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { issueFixture, response } from './issues-fixture';
import { subscribe, until, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';

const path = '/devops';
const changedAt = '2025-04-18T10:51:00.000Z';
const build = {
  kind:'build', provider:'github', pipelineId:'warehouse/release', externalId:'417', sequence:7,
  displayName:'Сборка отгрузки', status:'successful', lastUpdated:changedAt,
  url:'https://git.example.test/warehouse/release/actions/runs/417',
} as const;

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Обновить модуль отгрузки'}),201);
  const {secret,id:tokenId} = await response<{secret:string;id:string}>(await f.request(f.admin,'/profile/tokens','POST',
    {name:'Конвейер отгрузки',scopes:['write']}),201);
  const read = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',
    {name:'Наблюдатель',scopes:['read']}),201);
  const projectPath = '/projects/'+f.main.id+path;
  const issuePath = '/issues/'+issue.key+path;
  function upload(records:unknown[], token=secret, endpoint=projectPath) {
    return fetch(f.base+endpoint+'/bulk',{method:'POST',headers:{
      authorization:'Bearer '+token,'content-type':'application/json',
    },body:JSON.stringify({records})});
  }
  return {...f,projectPath,issuePath,issue,upload,read,secret,tokenId};
}

test('DevOps bulk ingestion requires write credentials and returns only visible issue data', async t => {
  const f = await fixture(t);
  const record = {...build,issueKeys:[f.issue.key,'NEVER-9']};
  await response(await f.request(f.admin,f.projectPath+'/bulk','POST',{records:[record]}),403);
  await response(await f.upload([record],f.read.secret),403);
  await response(await f.upload([{...record,url:'javascript:alert(1)'}]),400);
  await response(await f.upload([{...record,issueKeys:['SHIP-2147483648']}]),400);
  await response(await f.upload([record]),202);
  const audit = await f.db.pool.query(`
    SELECT actor_id,via,credential_id,project_id,route,method FROM audit_entries WHERE action='devops.publish'
  `);
  assert.deepEqual(audit.rows,[{
    actor_id:f.admin.id,via:'token',credential_id:f.tokenId,project_id:f.main.id,
    route:'/projects/:projectId/devops/bulk',method:'POST',
  }]);
  const result = await response<{items:{displayName:string;status:string;issueKeys?:string[]}[]}>(await f.request(f.viewer,f.issuePath),200);
  assert.deepEqual(result.items.map(x=>[x.displayName,x.status,x.issueKeys]),[['Сборка отгрузки','successful',undefined]]);
  const level = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Закрытая отгрузка',ARRAY['role:admin']) RETURNING id`,[f.main.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level.rows[0]!.id,f.issue.id]);
  const missing = await response(await f.request(f.viewer,'/issues/SHIP-9999'+path),404);
  assert.deepEqual(await response(await f.request(f.viewer,f.issuePath),404),missing);
  assert.deepEqual(await response(await f.request(f.viewer,f.projectPath),200),{items:[],nextCursor:null});
  assert.deepEqual(await response(await f.request(f.viewer,'/projects/'+randomUUID()+path),404),
    await response(await f.request(f.outsider,f.projectPath),404));
});

test('DevOps revisions converge across retries, concurrent updates and deletion', async t => {
  const f = await fixture(t);
  const record = {...build,issueKeys:[f.issue.key]};
  await response(await f.upload([record]),202);
  await Promise.all([3,9,8,9].map(async sequence=>response(await f.upload([{...record,sequence,
    status:sequence===9?'failed':'in_progress'}]),202)));
  const current = await response<{items:{status:string;id:string}[]}>(await f.request(f.admin,f.issuePath),200);
  assert.equal(current.items.length,1);
  assert.equal(current.items[0]!.status,'failed');
  const {kind,provider,pipelineId,externalId} = record;
  await response(await f.upload([{kind,provider,pipelineId,externalId,sequence:10,deleted:true}]),202);
  await response(await f.upload([{...record,sequence:9}]),202);
  assert.deepEqual(await response(await f.request(f.admin,f.issuePath),200),{items:[],nextCursor:null});
  await response(await f.upload([{...record,sequence:11}]),202);
  const restored = await response<typeof current>(await f.request(f.admin,f.issuePath),200);
  assert.equal(restored.items[0]!.id,current.items[0]!.id);
  assert.equal(restored.items[0]!.status,'successful');
});

test('Security triage creates one linked task and protects existing hidden findings', async t => {
  const f = await fixture(t);
  const finding = {...build,kind:'vulnerability',provider:'snyk',severity:'critical',status:'open',
    displayName:'Обновление библиотеки обработки вложений',issueKeys:[]};
  await response(await f.upload([finding]),202);
  const security = f.projectPath+'?kind=vulnerability';
  assert.deepEqual(await response(await f.request(f.viewer,security),200),{items:[],nextCursor:null});
  const {items:[item]} = await response<{items:{id:string;issueKeys:string[]}[]}>(await f.request(f.admin,security),200);
  assert.deepEqual(item!.issueKeys,[]);
  const triage = f.projectPath+'/vulnerabilities/'+item!.id+'/issues';
  const body = {title:'Обновить библиотеку обработки вложений'};
  await response(await f.request(f.viewer,triage,'POST',body),403);
  await response(await f.request(f.admin,triage,'POST',{title:''}),400);
  const created = await Promise.all([1,2].map(async ()=>response<{key:string}>(await f.request(f.admin,triage,'POST',body),200)));
  assert.equal(created[0]!.key,created[1]!.key);
  const {items} = await response<{items:{id:string}[]}>(await f.request(f.admin,'/issues/'+created[0]!.key+path),200);
  assert.deepEqual(items.map(x=>x.id),[item!.id]);
  await response(await f.upload([{...finding,sequence:8,status:'resolved'}]),202);
  const refined = await response<{items:{issueKeys:string[]}[]}>(await f.request(f.admin,security),200);
  assert.deepEqual(refined.items[0]!.issueKeys,[created[0]!.key]);
  const history = '/issues/'+created[0]!.key+'/history';
  const adminHistory = await response(await f.request(f.admin,history),200);
  const viewerHistory = await response(await f.request(f.viewer,history),200);
  assert.ok(JSON.stringify(adminHistory).includes(finding.displayName));
  assert.ok(!JSON.stringify(viewerHistory).includes('devopsVulnerability'));
});

test('TQL searches and sorts development counts without exposing hidden issues', async t => {
  const f = await fixture(t);
  const issue2 = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Сверить пустой конвейер'}),201);
  await response(await f.upload([{...build,issueKeys:[f.issue.key]}]),202);
  async function search(q:string) {
    const found = await response<{items:{key:string}[]}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),200);
    return found.items.map(x=>x.key);
  }
  assert.deepEqual(await search('development[builds].all > 0'),[f.issue.key]);
  assert.deepEqual(await search('NOT development[builds].all > 0'),[issue2.key]);
  assert.deepEqual(await search('project = SHIP ORDER BY development[builds].all ASC'),[issue2.key,f.issue.key]);
  await response(await f.upload([{...build,kind:'vulnerability',status:'open',severity:'high',issueKeys:[f.issue.key]}]),202);
  assert.deepEqual(await search('development[vulnerabilities].open > 0'),[]);
  assert.deepEqual(await search('NOT development[vulnerabilities].open > 0'),[]);
});

test('CI signals run automation once per linked issue and never run from an older revision', async t=>{
  const f = await fixture(t);
  const other = await response<{key:string;id:string}>(await f.request(f.member,f.list,'POST',{title:'Проверить фасовку'}),201);
  const rule = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',{
    name:'Журнал неудачных запусков',enabled:true,notifyOnError:false,
    trigger:{kind:'events',events:['devops.build.failed']},
    steps:[{kind:'comment',body:'Сборка завершилась с ошибкой.'}],
  }),201);
  const input = {...build,status:'failed',issueKeys:[f.issue.key,other.key]};
  await response(await f.upload([input]),202);
  await response(await f.upload([input]),202);
  await response(await f.upload([{...input,sequence:6,status:'in_progress'}]),202);
  await response(await f.upload([{...input,sequence:8,displayName:'Новые метаданные без новой ошибки'}]),202);
  const {rows:[last]} = await f.db.pool.query<{position:string}>(`
    SELECT max(position) AS position FROM outbox_events WHERE type='devops.changed' AND payload->>'projectId'=$1
  `,[f.main.id]);
  const deadline = Date.now()+12000;
  for (;;) {
    const {rows} = await f.db.pool.query<{issue_id:string;status:string}>(
      'SELECT issue_id,status FROM automation_runs WHERE rule_id=$1',[rule.id]);
    const ready = await f.db.pool.query("SELECT FROM outbox_consumers WHERE consumer='automation.triggers' AND position >= $1",[last!.position]);
    if (ready.rowCount && rows.length===2 && rows.every(row=>row.status==='success')) {
      assert.deepEqual(new Set(rows.map(row=>row.issue_id)),new Set([f.issue.id,other.id]));
      break;
    }
    assert.ok(Date.now()<deadline, JSON.stringify(rows));
    await new Promise(resolve=>setTimeout(resolve,50));
  }
});

test('Development workflow rules use optimistic versions and apply authorized transitions through the issue service', async t=>{
  const f = await fixture(t);
  const endpoint = f.projectPath+'/workflow-triggers';
  const {statusId:fromStatusId} = await response<{statusId:string}>(await f.request(f.admin,'/issues/'+f.issue.key),200);
  const choices = await response<{id:string}[]|{items:{id:string}[]}>(await f.request(f.admin,'/issues/'+f.issue.key+'/transitions'),200);
  const toStatusId = (Array.isArray(choices)?choices:choices.items).find(row=>row.id!==fromStatusId)!.id;
  const rule = {event:'devops.build.successful',fromStatusId,toStatusId};
  await response(await f.request(f.viewer,endpoint),403);
  await response(await f.request(f.admin,endpoint,'PUT',{version:0,rules:[{...rule,toStatusId:randomUUID()}]}),400);
  assert.deepEqual(await response(await f.request(f.admin,endpoint),200),{version:0,rules:[]});
  assert.deepEqual(await response(await f.request(f.admin,endpoint,'PUT',{version:0,rules:[rule]}),200),{version:1,rules:[rule]});
  await response(await f.request(f.admin,endpoint,'PUT',{version:0,rules:[]}),409);
  await response(await f.upload([{...build,issueKeys:[f.issue.key]}]),202);
  const deadline = Date.now()+12000;
  for (;;) {
    const issue = await response<{statusId:string}>(await f.request(f.viewer,'/issues/'+f.issue.key),200);
    if (issue.statusId===toStatusId) break;
    assert.ok(Date.now()<deadline, issue.statusId);
    await new Promise(resolve=>setTimeout(resolve,50));
  }
});

test('Project build intake validates the build number and strips private URL parameters', async t=>{
  const f = await fixture(t);
  const endpoint = f.base+f.projectPath+'/builds/bulk?provider=jenkins';
  const run = {
    schemaVersion:'1.0',pipelineId:'river-level-simulator',buildNumber:47,updateSequenceNumber:62831,
    displayName:'River level simulator 47',description:'Calibration tests failed',label:'calibration-47',
    url:'https://ci.example.test/rivers/simulator/runs/47?auth=private',state:'failed',lastUpdated:'2024-06-08T17:14:39.000Z',
    issueKeys:[f.issue.key],
    associations:[{associationType:'issueIdOrKeys',values:[f.issue.key,'MISSING-47']}],
    testInfo:{totalNumber:79,numberPassed:63,numberFailed:12,numberSkipped:4},
  };
  const post = (input:unknown)=>fetch(endpoint,{method:'POST',headers:{
    'content-type':'application/json',authorization:'Bearer '+f.secret,
  },body:JSON.stringify(input)});
  await response(await post({builds:[{...run,buildNumber:'47'}]}),400);
  await response(await post({builds:[run],providerMetadata:{product:'Jenkins'}}),202);
  const {items:[item]} = await response<{items:{externalId:string;pipelineId:string;provider:string;url:string;status:string}[]}>(
    await f.request(f.viewer,f.issuePath),200);
  assert.deepEqual([item!.externalId,item!.pipelineId,item!.provider,item!.url,item!.status],
    ['47','river-level-simulator','jenkins','https://ci.example.test/rivers/simulator/runs/47','failed']);
});

test('Project deployment intake resolves issue keys and numeric IDs across environments', async t=>{
  const f = await fixture(t);
  const endpoint = f.base+f.projectPath+'/deployments/bulk?provider=octopus';
  const deployment = {
    deploymentSequenceNumber:318,updateSequenceNumber:8,
    associations:[{associationType:'issueIdOrKeys',values:[f.issue.key]}],
    displayName:'Hydrology feed refresh 318',url:'https://ci.example.test/rivers/feed/rollouts/318',
    description:'Refreshing sensor feed adapters',lastUpdated:'2024-06-08T17:14:39.000Z',duration:93,state:'in_progress',
    pipeline:{id:'hydrology-feed',displayName:'Hydrology feed',url:'https://ci.example.test/rivers/feed'},
    environment:{id:'estuary-live',displayName:'Estuary live',type:'production'},schemaVersion:'1.0',
  };
  const post = (input:unknown)=>fetch(endpoint,{method:'POST',headers:{
    'content-type':'application/json',authorization:'Bearer '+f.secret,
  },body:JSON.stringify(input)});
  const {id} = await response<{id:string}>(await f.request(f.admin,f.issuePath+'/jira-id'),200);
  await response(await post({deployments:[
    {...deployment,associations:[{associationType:'issueKeys',values:[f.issue.key]}]},
    {...deployment,environment:{id:'field-test',displayName:'Field test',type:'staging'},
      associations:[{associationType:'issueIdOrKeys',values:[Number(id)]}]},
  ]}),202);
  const {items} = await response<{items:{provider:string;environment:{type:string};status:string}[]}>(
    await f.request(f.viewer,f.issuePath+'?kind=deployment'),200);
  assert.deepEqual(items.map(item=>item.environment.type).sort(),['production','staging']);
  assert.ok(items.every(item=>item.provider==='octopus' && item.status==='in_progress'));
});

test('DevOps webhooks filter issue associations and expose only public evidence metadata', async t=>{
  withWebhookEnv(t);
  const f = await fixture(t);
  const hidden = await response<{key:string;id:string}>(await f.request(f.member,f.list,'POST',{title:'Закрытая закупка'}),201);
  const {rows:[level]} = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Закрытая отгрузка',ARRAY['role:admin']) RETURNING id`,[f.main.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level!.id,hidden.id]);
  const endpoint = await webhookReceiver(t,event=>event.reply.writeHead(204).end());
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Приёмщик сборок'}),201);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members','POST',{userId:bot.id,role:'viewer'}),201);
  await subscribe(f,endpoint.url+'/devops',{events:['devops.changed'],actorId:bot.id});
  await response(await f.upload([{...build,issueKeys:[f.issue.key,hidden.key]}]),202);
  const event = await until(()=>endpoint.requests[0]?.body,'Expected a public DevOps webhook',10000);
  assert.equal(event.event,'devops.changed');
  assert.equal(event.objects.length,1);
  const [object] = event.objects;
  assert.equal(object?.kind,'issue');
  if (object?.kind==='issue') {
    assert.equal(object.key,f.issue.key);
    assert.equal(object.development?.[0]?.status,'successful');
    assert.equal(object.development?.[0]?.kind,'build');
    assert.equal(object.fields,undefined);
  }
  assert.ok(!JSON.stringify(event).includes(hidden.id));
  assert.ok(!JSON.stringify(event).includes(build.url));
});

test('Project flag intake exposes overall and environment-specific rollout percentages', async t=>{
  const f = await fixture(t);
  const goesLive = {
    schemaVersion:'1.0',id:'watershed-overlay-518',key:'watershed-overlay',updateSequenceId:63902,
    displayName:'Show watershed outlines',associations:[{associationType:'issueIdOrKeys',values:[f.issue.key]}],
    summary:{url:'https://flags.example.test/maps/overlays/basins',
      status:{enabled:true,defaultValue:'Hidden',rollout:{percentage:62}},lastUpdated:'2024-06-08T17:14:39.000Z'},
    details:[{url:'https://flags.example.test/maps/overlays/basins/estuary',lastUpdated:'2024-06-08T17:14:39.000Z',
      environment:{name:'estuary-live',type:'production'},status:{enabled:true,defaultValue:'Hidden',rollout:{percentage:27}}}],
  };
  const res = await fetch(f.base+f.projectPath+'/feature-flags/bulk?provider=launchdarkly',{method:'POST',headers:{
    'content-type':'application/json',authorization:'Bearer '+f.secret,
  },body:JSON.stringify({flags:[goesLive]})});
  await response(res,202);
  const {items} = await response<{items:{enabled:boolean;rollout:number;environments:unknown[]}[]}>(
    await f.request(f.viewer,f.issuePath+'?kind=flag'),200);
  assert.deepEqual([items[0]!.enabled,items[0]!.rollout,items[0]!.environments],[true,62,[{
    environment:{id:'estuary-live',name:'estuary-live',type:'production'},enabled:true,rollout:27,
  }]]);
});
