import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CustomFieldDefinition,Issue,IssueComment,IssueRemoteLink,Worklog} from '@taskcup/shared';
import {EcosystemJobs} from '../src/modules/ecosystem-jobs';
import {Issues} from '../src/modules/issues';
import {JiraOAuth} from '../src/modules/peer-sync/jira-oauth';
import {PeerRemote} from '../src/modules/peer-sync/remote';
import {SecretStore} from '../src/modules/secrets';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';

const fixtureOrigin='https://peer-fixture:9443';
const taskcupProject='097a8a65-a256-41ed-993a-3e9897ec0810';
const token='peer-review-secret';
type Fixture=Awaited<ReturnType<typeof issueFixture>>;
type Binding={id:string;version:number;state:string;lastSyncedAt:string|null};
type Provider='taskcup'|'jira-cloud'|'jira-data-center';

async function setup(f:Fixture,provider:Provider) {
  const sites='/projects/'+f.main.id+'/peer-sites';
  const {rows:[account]}=await f.db.pool.query<{id:string}>(
    "INSERT INTO users(name,email,service_account) VALUES('Связь площадок',$1,true) RETURNING id",[randomUUID()+'@example.test'],
  );
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,account!.id]);
  const options=await response<{types:{id:string;hierarchyLevel:number}[];statuses:{id:string;category:string}[]}>(
    await f.request(f.admin,f.options),200,
  );
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{
    typeId:options.types.find(type=>type.hierarchyLevel===0)!.id,title:'Проверить вес посылки на складе',
    description:'Заявка с площадки отгрузки',
  }),201);
  let site:object;
  let peerId:string|undefined;
  if(provider==='taskcup') {
    const {rows:[peer]}=await f.db.pool.query<{id:string}>(
      "INSERT INTO oauth_peers(name,origin,client_id,scopes) VALUES('Площадка',$1,$2,ARRAY['read','write']) RETURNING id",
      [fixtureOrigin,randomUUID()],
    );
    peerId=peer!.id;
    site={provider,name:'Склад Taskcup',oauthPeerId:peerId};
  } else site={provider,name:'Склад Jira',baseUrl:fixtureOrigin};
  const {id}=await response<{id:string}>(await f.request(f.admin,sites,'POST',site),201);
  return {
    path:sites+'/'+id+'/sync',issue,account:account!.id,peerId,
    config:{actorId:account!.id,version:0,enabled:true,syncComments:true,syncAttachments:true,
      remoteProjects:[provider==='taskcup'?taskcupProject:'OPS'],
      credential:{kind:'token',token,...provider==='jira-cloud'&&{email:'robot@example.test'}},
      statuses:options.statuses.map(status=>({
        localId:status.id,remoteId:provider==='taskcup'
          ? ({todo:'2f3ac000-c331-4f09-93c3-2a6389061f20',in_progress:'2f3ac000-c331-4f09-93c3-2a6389061f21',done:'2f3ac000-c331-4f09-93c3-2a6389061f22'} as Record<string,string>)[status.category]
          : ({todo:'10000',in_progress:'10001',done:'10002'} as Record<string,string>)[status.category],
      })),
    },
  };
}

test('a remote link shows the paired issue title and status until the peer stops sharing it',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-data-center');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false}),200);
  const title='Уточнить маршрут для машины на складе';
  await fixture('reset','PUT',{provider:'jira-data-center',remoteKey,title});
  const local='/issues/'+s.issue.key;
  const link=await response<IssueRemoteLink>(await f.request(f.member,local+'/peer-site-links','POST',{
    siteId:s.path.split('/').at(-2),remoteKey,
  }),201);
  const details=()=>f.request(f.member,local+'/remote-links/'+link.id).then(result=>response<IssueRemoteLink>(result,200));
  assert.equal((await details()).peer,undefined);
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'remote',
  }),201);
  const readBinding=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(result=>response<Binding>(result,200));
  await until(async()=> (await readBinding()).state==='synced'||undefined,'the remote link counterpart did not synchronize');
  assert.deepEqual((await details()).peer,{key:remoteKey,title,status:'In Progress'});
  const page=await response<{items:IssueRemoteLink[]}>(await f.request(f.member,local+'/remote-links'),200);
  assert.deepEqual(page.items[0]?.peer,{key:remoteKey,title,status:'In Progress'});
  await fixture('revoke','PUT',{revoked:true});
  await wake(f,binding.id);
  await until(async()=> (await readBinding()).state==='authorization-required'||undefined,'the revoked link remained synchronized');
  assert.equal((await details()).peer,undefined);
});

test('disabling a Taskcup application hides its reporter snapshot while the binding remains visible',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'taskcup');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false}),200);
  const reporterName='Диспетчер внешнего склада';
  await fixture('reset','PUT',{provider:'taskcup',remoteKey,title:s.issue.title,reporterName});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'remote',
  }),201);
  const path='/issues/'+s.issue.key+'/peer-site-sync/bindings';
  const report=()=>f.request(f.member,path).then(result=>response<{items:{id:string;remoteReporter?:string}[]}>(result,200));
  await until(async()=> (await report()).items[0]?.remoteReporter===reporterName||undefined,'the active peer reporter is missing');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/oauth/peers/'+s.peerId,'PATCH',{enabled:false}),200);
  const {items:[visible]}=await report();
  assert.equal(visible?.id,binding.id);
  assert.equal(visible?.remoteReporter,undefined);
});

const remoteKey='OPS-541';

test('2,000 pairs on an unavailable peer leave Zoom dispatch within one second in the same project',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-data-center');
  await response(await f.request(f.admin,s.path,'PUT',s.config),200);
  await fixture('reset','PUT',{provider:'jira-data-center',remoteKey,title:s.issue.title});
  await fixture('fail','PUT',{kinds:['slow-read']});
  const siteId=s.path.split('/').at(-2)!;
  await f.db.pool.query(`
    WITH cloned AS (
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,author_id,title)
      SELECT project_id,10000+n,type_id,status_id,priority_id,author_id,'Проверить отправление '||n
      FROM issues CROSS JOIN generate_series(1,1999) n WHERE id=$1
      RETURNING id,number
    )
    INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,initial)
    SELECT $2,id,'OPS-'||number,'taskcup' FROM cloned`,[s.issue.id,siteId]);
  // On upgraded deployments old permanently scheduled jobs must no longer take admission slots.
  await f.db.pool.query('INSERT INTO ecosystem_job_owners(project_id) VALUES($1) ON CONFLICT DO NOTHING',[f.main.id]);
  await f.db.pool.query(`
    INSERT INTO ecosystem_jobs(project_id,kind,subject_id,request_id,ready_at)
    SELECT $1,'peer-sync.reconcile',b.id,gen_random_uuid(),now()+interval '10 minutes'
    FROM peer_sync_bindings b WHERE b.site_id=$2`,[f.main.id,siteId]);
  // Only the active pair is scheduled to use the unavailable peer.
  const {rows:[binding]}=await f.db.pool.query<{id:string}>(`INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,initial,sync_ready_at)
    VALUES($1,$2,$3,'taskcup',now()) RETURNING id`,[siteId,s.issue.id,remoteKey]);
  assert.ok(binding!.id);
  await until(async()=>(await fixture('state')).waiting||undefined,'the peer read is not in flight');
  await f.db.pool.query(`UPDATE peer_sync_bindings SET sync_ready_at=now() WHERE site_id=$1 AND id<>$2`,[siteId,binding!.id]);
  const jobs=f.app.get(EcosystemJobs);
  let dispatchTime=0;
  jobs.register('incidents.zoom.probe',async()=>{dispatchTime=performance.now();});
  const started=performance.now();
  await f.db.transaction(tx=>jobs.enqueue(tx,f.main.id,'incidents.zoom.probe',randomUUID(),randomUUID()));
  await until(async()=>dispatchTime||undefined,'Zoom dispatch stuck behind the peer',1000);
  assert.ok(dispatchTime-started<1000,`Zoom was dispatched after ${dispatchTime-started} ms`);
});

async function fixture(path:string,method='GET',data?:unknown) {
  return response<{title:string;comments:string[];attachments:string[];status:string;writes:number;refresh:boolean;
    waiting:boolean;refreshWaiting:boolean;commentReads:number;attachmentReads:number;fields:Record<string,unknown>;
    changeReads:number;
    worklogs:{timeSpentSeconds:number;properties?:{key:string;value:{author?:{name:string}}}[]}[];
    links:{id:string;outwardIssue?:{id:string;key:string}}[]}>(await fetch(
    fixtureOrigin+'/fixture/'+path,
    {method,headers:{'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)},
  ),200);
}

test('Jira issue links mirror only configured directions between visible bound issues (https://developer.atlassian.com/cloud/jira/platform/issue-linking-model/)',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-cloud');
  const other=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Собрать комплект документов'}),201);
  const [local,peer]=[s.issue,other].sort((a,b)=>a.id.localeCompare(b.id)) as [Issue,Issue];
  const siteId=s.path.split('/').at(-2);
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false,
    linkMappings:[{localType:'blocks',remoteType:'14267',inward:false}],
  }),200);
  await f.db.pool.query(`
    INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,remote_id,state,initial,sync_ready_at)
    VALUES($1,$2,'OPS-46','14938','synced','latest',now()+interval '1 day')`,[siteId,peer.id]);
  await fixture('reset','PUT',{provider:'jira-cloud',remoteKey,title:local.title,
    neighbors:[{id:'14938',key:'OPS-46',title:peer.title,description:peer.description}],
  });
  const type={id:'14267',name:'Article review',outward:'requires review by',inward:'reviews'};
  await fixture('edit','PUT',{issuelinks:[
    {id:'16307',type,outwardIssue:{id:'14938',key:'OPS-46'}},
    {id:'16318',type,outwardIssue:{id:'14953',key:'HIDDEN-33'}},
  ]});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:local.key,remoteKey,initial:'remote',
  }),201);
  const localLinks='/issues/'+local.key+'/links';
  const read=()=>f.request(f.member,localLinks).then(result=>response<{items:{type:string;issue:{key:string}}[]}>(result,200));
  const imported=await until(async()=>{
    const result=await read();
    return result.items.length?result.items:undefined;
  },'the configured Jira relation did not import');
  assert.deepEqual(imported.map(link=>[link.type,link.issue.key]),[['blocks',peer.key]]);
  await fixture('edit','PUT',{issuelinks:[]});
  await wake(f,binding.id);
  await until(async()=> !(await read()).items.length||undefined,'the deleted Jira relation remained locally',15_000);
  await response(await f.request(f.member,localLinks,'POST',{type:'blocks',targetKey:peer.key}),201);
  await wake(f,binding.id);
  const mirrored=await until(async()=> (await fixture('state')).links.find(link=>link.outwardIssue?.key==='OPS-46'),
    'the new Taskcup relation did not export',15_000);
  assert.equal(mirrored.outwardIssue?.id,'14938');
});

test('one connection cursor discovers a remote comment before the pair safety check is due',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'taskcup');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncAttachments:false}),200);
  await fixture('reset','PUT',{provider:'taskcup',remoteKey,title:s.issue.title});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'remote',
  }),201);
  const {rows:[result]}=await f.db.pool.query<{site_id:string}>('SELECT site_id FROM peer_sync_bindings WHERE id=$1',[binding.id]);
  await until(async()=> (await f.db.pool.query(`
    SELECT FROM peer_sync_bindings b JOIN peer_sites s ON s.id=b.site_id
    WHERE b.id=$1 AND s.sync_lease_id IS NULL AND b.sync_ready_at>statement_timestamp()+interval '5 hours'`,[binding.id])).rowCount||undefined,
  'the pair was still scheduled for routine polling');
  const comment='Машина прошла контроль у ворот';
  await fixture('edit','PUT',{comment});
  await f.db.pool.query('UPDATE peer_sites SET sync_poll_at=statement_timestamp() WHERE id=$1',[result!.site_id]);
  await until(async()=>{
    const responsePage=await response<{items:IssueComment[]}>(await f.request(f.member,'/issues/'+s.issue.key+'/comments'),200);
    return responsePage.items[0]?.body===comment||undefined;
  },'the connection cursor did not discover the new item');
  assert.equal((await fixture('state')).changeReads,1);
});

test('Taskcup change feed advances once across visible and hidden activity and rejects forged cursors',async t=>{
  const f=await issueFixture(t);
  const hidden=await f.project('FINANCE',f.outsider);
  const visibleIssue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверить поставку'}),201);
  const hiddenIssue=await response<Issue>(await f.request(f.outsider,'/projects/'+hidden.id+'/issues','POST',{title:'Закрыть бюджет'}),201);
  await response(await f.request(f.member,'/issues/'+visibleIssue.key+'/comments','POST',{body:'Подготовили накладную'}),201);
  await response(await f.request(f.outsider,'/issues/'+hiddenIssue.key+'/comments','POST',{body:'Бюджет директора'}),201);
  const endpoint='/peer-sync/changes';
  const page=await until(async()=>{
    const result=await response<{items:{id:string;key:string}[];cursor:string}>(await f.request(f.member,endpoint),200);
    return result.items.length?result:undefined;
  },'the visible change did not cross the outbox horizon');
  assert.deepEqual(page.items,[{id:visibleIssue.id,key:visibleIssue.key}]);
  await response(await f.request(f.member,endpoint+'?cursor=forged'),400);
  const done=await response<{items:unknown[];cursor:string;more:boolean}>(await f.request(f.member,endpoint+'?cursor='+page.cursor),200);
  assert.deepEqual({items:done.items,more:done.more},{items:[],more:false});
  assert.notEqual(done.cursor,page.cursor,'an unchanged position must not be recognizable from the sealed cursor');
  await f.db.pool.query(`
    INSERT INTO outbox_events(type,payload) SELECT 'issue.commented',jsonb_build_object('issueId',$1::uuid,
      'projectId',$2::uuid,'actorId',$3::uuid,'commentId',gen_random_uuid()) FROM generate_series(1,80)`,
  [hiddenIssue.id,hidden.id,f.outsider.id]);
  await f.db.pool.query(`
    INSERT INTO outbox_events(type,payload) VALUES('issue.link.added',jsonb_build_object('issueId',$1::uuid,
      'projectId',$2::uuid,'actorId',$3::uuid,'relatedIssueIds',ARRAY[$4::uuid]))`,
  [visibleIssue.id,f.main.id,f.outsider.id,hiddenIssue.id]);
  const hiddenChanges=await response<{items:unknown[];cursor:string;more:boolean}>(
    await f.request(f.member,endpoint+'?cursor='+done.cursor),200,
  );
  assert.deepEqual({items:hiddenChanges.items,more:hiddenChanges.more},{items:[],more:false});
});

test('Taskcup item revisions and change feed reveal no restricted worklog activity',async t=>{
  const f=await issueFixture(t);
  const {issue}=await setup(f,'taskcup');
  await f.db.pool.query('UPDATE worklog_settings SET enabled=true WHERE singleton');
  const path='/issues/'+issue.key;
  const read=()=>f.request(f.viewer,path+'/peer-site-sync/data').then(result=>response<{itemVersions:{worklog:string}}>(result,200));
  const before=await read();
  await response(await f.request(f.member,path+'/worklogs','POST',{
    seconds:1200,startedAt:'2026-11-20T15:00:00.000Z',comment:'Закрытый разбор',visibility:{kind:'role',id:'member'},
  }),201);
  assert.equal((await read()).itemVersions.worklog,before.itemVersions.worklog);
  const viewerFeed=await response<{items:unknown[];more:boolean}>(await f.request(f.viewer,'/peer-sync/changes'),200);
  assert.deepEqual({items:viewerFeed.items,more:viewerFeed.more},{items:[],more:false});
  await response(await f.request(f.member,path+'/worklogs','POST',{
    seconds:1200,startedAt:'2026-11-20T15:00:00.000Z',comment:'Открытая проверка',
  }),201);
  assert.notEqual((await read()).itemVersions.worklog,before.itemVersions.worklog);
});

test('Jira comment and worklog authors map by email, retain unknown display names and omit restricted worklogs',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-cloud');
  await f.db.pool.query('UPDATE worklog_settings SET enabled=true WHERE singleton');
  const {rows:[account]}=await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.member.id]);
  const jiraAuthor={accountId:'712020:a317fde8-7bfc-4dc5-a68e-8716b7b963a1',displayName:'Логист Примера',
    emailAddress:account!.email.toUpperCase(),active:true};
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncAttachments:false,syncWorklogs:true}),200);
  await fixture('reset','PUT',{provider:'jira-cloud',remoteKey,title:s.issue.title});
  await fixture('edit','PUT',{
    reporter:{displayName:'Координатор смены',accountId:'712020:8945ba9c-9f4e-4e16-bd40-096991648db7'},
    comment:'Разгрузка завершена, документы у мастера',commentAuthor:jiraAuthor,worklogs:[
      {author:{accountId:'712020:30d1e810-0abf-4efb-984e-1c1180e2b115',displayName:'Тамара из терминала',active:true},
        comment:'Пересчитать палеты',started:'2026-11-20T08:00:00.000+0000',timeSpentSeconds:5400},
      {author:jiraAuthor,comment:'Закрытая финансовая операция',started:'2026-11-20T10:00:00.000+0000',timeSpentSeconds:3600,
        visibility:{type:'group',value:'Finance',identifier:'Finance'}},
    ],
  });
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'remote',
  }),201);
  await until(async()=>{
    const result=await response<Binding>(await f.request(f.admin,s.path+'/issues/'+binding.id),200);
    return result.state==='synced'||undefined;
  },'the authored activity was not imported');
  const path='/issues/'+s.issue.key;
  const card=await response<{items:{remoteReporter?:string}[]}>(await f.request(f.member,path+'/peer-site-sync/bindings'),200);
  assert.equal(card.items[0]?.remoteReporter,'Координатор смены');
  assert.equal((await response<Issue>(await f.request(f.member,path),200)).authorId,s.issue.authorId);
  const comments=await response<{items:IssueComment[]}>(await f.request(f.member,path+'/comments'),200);
  assert.deepEqual(comments.items[0]?.externalAuthor,{name:jiraAuthor.displayName,userId:f.member.id});
  assert.equal(comments.items[0]?.authorId,s.account);
  assert.ok(!JSON.stringify(comments).toLowerCase().includes(account!.email.toLowerCase()));
  const localWorklogs=await response<{items:Worklog[]}>(await f.request(f.member,path+'/worklogs'),200);
  assert.equal(localWorklogs.items.length,1);
  assert.equal(localWorklogs.items[0]?.seconds,5400);
  assert.deepEqual(localWorklogs.items[0]?.externalAuthor,{name:'Тамара из терминала'});
  assert.equal(localWorklogs.items[0]?.author.id,s.account);
  await response(await f.request(f.member,path+'/worklogs','POST',{
    seconds:2700,startedAt:'2026-11-20T15:00:00.000Z',comment:'Передать акт в бухгалтерию',
  }),201);
  await wake(f,binding.id);
  const exported=await until(async()=> (await fixture('state')).worklogs.find(entry=>entry.timeSpentSeconds===2700),
    'the Taskcup worklog was not exported');
  assert.equal(exported.properties?.[0]?.value.author?.name,'Ведущий Карандашей');
});

test('Jira component arrays and custom select IDs map bidirectionally with rename-safe local IDs',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-cloud');
  const componentPath='/projects/'+f.main.id+'/components';
  const receiving=await response<{id:string}>(await f.request(f.admin,componentPath,'POST',{name:'Приёмка'}),201);
  const dispatch=await response<{id:string}>(await f.request(f.admin,componentPath,'POST',{name:'Отгрузка'}),201);
  const field=await response<CustomFieldDefinition>(await f.request(f.admin,'/projects/'+f.main.id+'/custom-fields','POST',{
    name:'Проверка допуска',kind:'select',options:['Нужна','Выполнена'],
  }),201);
  const [pending,complete]=field.options;
  const settings={...s.config,syncComments:false,syncAttachments:false,fieldMappings:[
    {localField:'components',remoteField:'components',format:'ids',values:[
      {localId:receiving.id,remoteId:'10071'},{localId:dispatch.id,remoteId:'10072'},
    ]},
    {localField:'customFields.'+field.id,remoteField:'customfield_10089',format:'id',values:[
      {localId:pending!.id,remoteId:'10210'},{localId:complete!.id,remoteId:'10211'},
    ]},
  ]};
  await response(await f.request(f.admin,s.path,'PUT',{...settings,fieldMappings:[
    {...settings.fieldMappings[0],remoteField:'security'},
  ]}),400);
  await response(await f.request(f.admin,s.path,'PUT',settings),200);
  await fixture('reset','PUT',{provider:'jira-cloud',remoteKey,title:s.issue.title});
  await fixture('edit','PUT',{components:[{id:'10071',name:'Receiving'}],
    customfield_10089:{id:'10210',value:'Required'}});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'remote',
  }),201);
  const readBinding=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(result=>response<Binding>(result,200));
  const initial=await until(async()=>{
    const result=await readBinding();
    return result.state==='synced'?result:undefined;
  },'the mapped field synchronization did not finish');
  const local='/issues/'+s.issue.key;
  const imported=await response<Issue>(await f.request(f.member,local),200);
  assert.deepEqual((imported.extensions?.components as {id:string}[]).map(({id})=>id),[receiving.id]);
  assert.deepEqual(imported.extensions?.customFields,{[field.id]:pending!.id});
  await response(await f.request(f.member,local,'PATCH',{extensions:{
    components:[dispatch.id],customFields:{[field.id]:complete!.id},
  }}),200);
  await wake(f,binding.id);
  const remote=await until(async()=> {
    const fields=(await fixture('state')).fields;
    const updated=Array.isArray(fields.components) && fields.components.some(component=>component?.id==='10072');
    return updated && (await readBinding()).lastSyncedAt!==initial.lastSyncedAt
      ? fields : undefined;
  },'the mapped values were not exported');
  assert.deepEqual(remote.components,[{id:'10072'}]);
  assert.deepEqual(remote.customfield_10089,{id:'10211'});
});

test('Jira subtask parents resolve to paired issues and assignees to a matching project user',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-cloud');
  const options=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const siblingParent=await response<Issue>(await f.request(f.member,f.list,'POST',{
    typeId:s.issue.typeId,title:'Передать поставку другому терминалу',
  }),201);
  const child=await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Передать водителю маршрут',typeId:options.types.find(type=>type.subtask)!.id,parentId:s.issue.id,
  }),201);
  const siteId=s.path.split('/').at(-2);
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false,fieldMappings:[
    {localField:'parentId',remoteField:'parent',format:'id'},
    {localField:'assigneeId',remoteField:'assignee',format:'user'},
  ]}),200);
  const {rows:[account]}=await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.member.id]);
  await fixture('reset','PUT',{provider:'jira-cloud',remoteKey,title:child.title,neighbors:[
    {id:'10012',key:'OPS-12',title:s.issue.title,description:s.issue.description},
    {id:'10025',key:'OPS-25',title:siblingParent.title,description:siblingParent.description},
  ]});
  await fixture('edit','PUT',{
    parent:{id:'10025',key:'OPS-25'},assignee:{accountId:'712020:439d9998-692f-4efe-a795-65552b931eb7',
      displayName:'Водитель Примера',emailAddress:account!.email},
  });
  const {rows:parentPairs}=await f.db.pool.query<{id:string;issue_id:string}>(`
    INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,remote_id,state,initial,sync_ready_at)
    VALUES($1,$2,'OPS-12','10012','synced','latest',now()+interval '1 day'),
      ($1,$3,'OPS-25','10025','synced','latest',now()+interval '1 day')
    RETURNING id,issue_id`,[siteId,s.issue.id,siblingParent.id]);
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:child.key,remoteKey,initial:'remote',
  }),201);
  const readBinding=(id=binding.id)=>f.request(f.admin,s.path+'/issues/'+id).then(result=>response<Binding>(result,200));
  await until(async()=>{
    const result=await readBinding();
    return result.state==='synced'?result:undefined;
  },'the paired parent and matched assignee were not synchronized');
  const path='/issues/'+child.key;
  const imported=await response<Issue>(await f.request(f.member,path),200);
  assert.equal(imported.parentId,siblingParent.id);
  assert.equal(imported.assigneeId,f.member.id);
  const originalParent=parentPairs.find(pair=>pair.issue_id===s.issue.id)!;
  await wake(f,originalParent.id);
  await until(async()=>{
    const parent=await readBinding(originalParent.id);
    return parent.state==='synced' && parent.lastSyncedAt||undefined;
  },'the destination parent pair became unavailable during reconciliation');
  const beforeEdit=await readBinding();
  await response(await f.request(f.member,path,'PATCH',{parentId:s.issue.id}),200);
  await wake(f,binding.id);
  await until(async()=>{
    const current=await readBinding();
    const fields=(await fixture('state')).fields;
    return current.state==='synced' && current.lastSyncedAt!==beforeEdit.lastSyncedAt &&
      isDeepStrictEqual(fields.parent,{id:'10012'})||undefined;
  },'the new parent was not exported');
  assert.deepEqual((await fixture('state')).fields.parent,{id:'10012'});
});

test('unchanged pair heartbeats leave comment and attachment collections unread',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'taskcup');
  await response(await f.request(f.admin,s.path,'PUT',s.config),200);
  await fixture('reset','PUT',{provider:'taskcup',remoteKey,title:s.issue.title});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'remote',
  }),201);
  const readBinding=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(result=>response<Binding>(result,200));
  const initial=await until(async()=>{
    const result=await readBinding();
    return result.state==='synced'?result:undefined;
  },'the item cursors were not established');
  const counts=await fixture('state');
  await wake(f,binding.id);
  await until(async()=> (await readBinding()).lastSyncedAt!==initial.lastSyncedAt||undefined,'the next reconciliation did not run');
  const unchanged=await fixture('state');
  assert.equal(unchanged.commentReads,counts.commentReads);
  assert.equal(unchanged.attachmentReads,counts.attachmentReads);
  await fixture('edit','PUT',{comment:'Проверить пломбу перед разгрузкой'});
  await wake(f,binding.id);
  await until(async()=>{
    const responsePage=await response<{items:{body:string}[]}>(await f.request(f.member,'/issues/'+s.issue.key+'/comments'),200);
    return responsePage.items[0]?.body==='Проверить пломбу перед разгрузкой'||undefined;
  },'changed comment cursor did not import the new comment');
  assert.equal((await fixture('state')).attachmentReads,counts.attachmentReads);
});

test('a project can select its own service account and cannot use or discover a foreign account',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'taskcup');
  const other=await f.project('SUPPORT');
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Робот поддержки',$1,true) RETURNING id`,
    [randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[other.id,account!.id]);
  const endpoint=s.path+'/service-accounts';
  const choices=await response<{items:{id:string;name:string}[]}>(await f.request(f.admin,endpoint),200);
  assert.deepEqual(choices.items,[{id:s.account,name:'Связь площадок'}]);
  await response(await f.request(f.member,endpoint),403);
  await response(await f.request(f.admin,endpoint.replace(s.path.split('/').at(-2)!,randomUUID())),404);
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,actorId:account!.id,enabled:false}),404);
  await response(await f.request(f.admin,s.path,'PUT',s.config),200);
});

test('an editor can create a Taskcup peer from the issue while a viewer cannot',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'taskcup');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,creation:{
    project:'097a8a65-a256-41ed-993a-3e9897ec0810',type:'3f8129fb-cdbb-42da-9c02-58c2f59a4c02',
  }}),200);
  await fixture('reset','PUT',{provider:'taskcup',remoteKey,title:'Новая заявка ещё не создана'});
  const endpoint=s.path+'/issues';
  const card='/issues/'+s.issue.key+'/peer-site-sync/bindings';
  const request={siteId:s.path.split('/').at(-2),createRemote:true};
  await response(await f.request(f.viewer,card,'POST',request),403);
  const hidden=await response(await f.request(f.outsider,card,'POST',request),404);
  assert.deepEqual(await response(await f.request(f.outsider,'/issues/SHIP-79906/peer-site-sync/bindings','POST',request),404),hidden);
  await response(await f.request(f.member,card,'POST',{...request,remoteKey}),400);
  const binding=await response<Binding & {remoteKey:string|null}>(await f.request(f.member,card,'POST',request),201);
  assert.equal(binding.remoteKey,null);
  await response(await f.request(f.member,card,'POST',request),409);
  await until(async()=>{
    const pair=await response<Binding & {remoteKey:string}>(await f.request(f.admin,endpoint+'/'+binding.id),200);
    return pair.state==='synced' && pair.remoteKey===remoteKey||undefined;
  },'the created Taskcup counterpart did not join the pair');
  assert.equal((await fixture('state')).title,s.issue.title);
});

test('a project and TQL filter create a Jira counterpart once for a newly matching issue',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-cloud');
  const creation={project:'OPS',type:'10012',tql:'labels = "сверка"'};
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,creation:{...creation,tql:'labels = ('}}),400);
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,creation}),200);
  await fixture('reset','PUT',{provider:'jira-cloud',remoteKey,title:'Ожидает правила создания'});
  const endpoint=s.path+'/issues';
  const local='/issues/'+s.issue.key;
  const pairs=async()=>(await response<{items:Binding[]}>(await f.request(f.admin,endpoint),200)).items;
  await response(await f.request(f.member,local,'PATCH',{labels:['проверка']}),200);
  assert.deepEqual(await pairs(),[]);
  await response(await f.request(f.member,local,'PATCH',{labels:['сверка']}),200);
  await until(async()=> (await pairs())[0]?.state==='synced'||undefined,'the TQL rule did not create its Jira counterpart');
  await response(await f.request(f.member,local,'PATCH',{labels:['сверка','повторная']}),200);
  assert.equal((await pairs()).length,1);
  assert.equal((await fixture('state')).title,s.issue.title);
});

test('Taskcup create receipts recover a replay with exactly one issue and hide foreign projects',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/peer-site-sync/created-issues/';
  const id=randomUUID();
  const request={title:'Проверить накладную перед разгрузкой'};
  await response(await f.request(f.viewer,path+id,'PUT',request),403);
  const hidden=await response(await f.request(f.outsider,path+id,'PUT',request),404);
  assert.deepEqual(await response(await f.request(f.outsider,path.replace(f.main.id,randomUUID())+id,'PUT',request),404),hidden);
  await response(await f.request(f.member,path+'мусор','PUT',request),400);
  const sent=await Promise.all([f.request(f.member,path+id,'PUT',request),f.request(f.member,path+id,'PUT',request)]);
  const [first,second]=await Promise.all(sent.map(result=>response<{id:string;key:string}>(result,200)));
  assert.deepEqual(first,second);
  const {rows:[row]}=await f.db.pool.query<{count:number}>(
    'SELECT count(*)::int AS count FROM issues WHERE project_id=$1 AND title=$2',[f.main.id,request.title],
  );
  assert.equal(row?.count,1);
});

test('Jira issue security can be omitted for an unrestricted project and a configured level prevents import',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-cloud');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false}),200);
  const title='Проверить накладную по возврату';
  await fixture('reset','PUT',{provider:'jira-cloud',remoteKey,title,omitSecurity:true});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'remote',
  }),201);
  const readBinding=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(result=>response<Binding>(result,200));
  await until(async()=> (await readBinding()).state==='synced'||undefined,'the issue without a security scheme was treated as restricted');
  const issue=()=>f.request(f.member,'/issues/'+s.issue.key).then(result=>response<Issue>(result,200));
  assert.equal((await issue()).title,title);
  await fixture('edit','PUT',{title:'Закрытая финансовая претензия',security:{id:'10060',name:'Finance only'}});
  await wake(f,binding.id);
  await until(async()=> (await readBinding()).state==='remote-unavailable'||undefined,'the security level did not stop synchronization');
  assert.equal((await issue()).title,title);
  await until(async()=> (await f.db.pool.query(`SELECT FROM peer_sync_bindings
    WHERE id=$1 AND sync_ready_at>statement_timestamp()+interval '50 minutes'`,[binding.id])).rowCount||undefined,
  'a restricted pair is rechecked immediately instead of later');
});

test('Jira changelog settles title conflicts by title revision despite a newer unrelated Taskcup edit',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-cloud');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false}),200);
  await fixture('reset','PUT',{provider:'jira-cloud',remoteKey,title:s.issue.title});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'taskcup',
  }),201);
  const readBinding=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(result=>response<Binding>(result,200));
  await until(async()=> (await readBinding()).state==='synced'||undefined,'the title baseline was not established');
  const title='Уточнённый адрес разгрузки от Jira';
  const local='/issues/'+s.issue.key;
  await f.db.pool.query('UPDATE peer_sites SET sync_backoff_until=now()+interval \'20 seconds\' WHERE id=$1',
    [s.path.split('/').at(-2)]);
  await response(await f.request(f.member,local,'PATCH',{title:'Предварительный адрес от Taskcup'}),200);
  const middle=await f.db.pool.query<{at:Date}>('SELECT clock_timestamp() AS at');
  const at=middle.rows[0]!.at;
  await new Promise(resolve=>setTimeout(resolve,30));
  await response(await f.request(f.member,local,'PATCH',{labels:['груз','хрупкий']}),200);
  await fixture('edit','PUT',{title,updated:at.toISOString(),changelog:[{
    id:'10020',created:at.toISOString().replace(/Z$/,'+0000'),items:[{field:'summary',fieldtype:'jira',fieldId:'summary',
      from:null,fromString:s.issue.title,to:null,toString:title}],
  }]});
  const initial=await readBinding();
  await f.db.pool.query('UPDATE peer_sites SET sync_backoff_until=NULL WHERE id=$1',[s.path.split('/').at(-2)]);
  await wake(f,binding.id);
  await until(async()=>{
    const state=await readBinding();
    return state.state==='synced' && state.lastSyncedAt!==initial.lastSyncedAt||undefined;
  },'the concurrent field edits were not reconciled');
  const issue=await response<Issue>(await f.request(f.member,local),200);
  assert.equal(issue.title,title);
  assert.deepEqual(issue.labels,['груз','хрупкий']);
  const history=await response<{items:{field:string;before:unknown;after:unknown}[]}>(await f.request(f.member,local+'/history'),200);
  assert.ok(history.items.some(item=>item.field==='peerSync.conflict' && item.before==='title' && item.after==='remote'));
});

async function wake(f:Fixture,bindingId:string) {
  await until(async()=>{
    const result=await f.db.pool.query(`UPDATE peer_sync_bindings b SET sync_ready_at=now(),sync_revision=sync_revision+1
      FROM peer_sites s WHERE b.id=$1 AND s.id=b.site_id AND s.sync_lease_id IS NULL`,[bindingId]);
    return Boolean(result.rowCount)||undefined;
  },'reconciliation lease was not released',5000);
}

for(const provider of ['taskcup','jira-cloud','jira-data-center'] as const) {
  test(`${provider} synchronizes fields, workflows, comments and attachments with string or integer Jira IDs (https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/)`,async t=>{
    withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
    const f=await issueFixture(t);
    const s=await setup(f,provider);
    await response(await f.request(f.viewer,s.path,'PUT',s.config),403);
    const hidden=await response(await f.request(f.outsider,s.path,'PUT',s.config),404);
    assert.deepEqual(await response(await f.request(f.outsider,s.path.replace(f.main.id,randomUUID()),'PUT',s.config),404),hidden);
    assert.deepEqual(await response(await f.request(f.admin,s.path),200),{
      configuration:null,redirectUri:provider==='taskcup'?null:'http://taskcup.test/api/peer-sync/oauth/callback',
    });
    const created=await response<{version:number}>(await f.request(f.admin,s.path,'PUT',s.config),200);
    assert.equal(created.version,1);
    assert.ok(!JSON.stringify(created).includes(token));
    await response(await f.request(f.admin,s.path,'PUT',s.config),409);
    await response(await f.request(f.admin,s.path,'PUT',{...s.config,version:1,actorId:'мусор'}),400);
    await fixture('reset','PUT',{provider,remoteKey,title:'Удалённая заявка до синхронизации'});
    await fixture('fail','PUT',{kinds:['comment-response','attachment-response']});
    const local='/issues/'+s.issue.key;
    await response(await f.request(f.member,local+'/comments','POST',{body:'Местный комментарий перед синхронизацией'}),201);
    const file=new FormData();
    file.set('file',new Blob(['локальное содержимое']),'warehouse.txt');
    await response(await fetch(f.base+local+'/attachments',{
      method:'POST',headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:file,
    }),201);
    await response(await f.request(f.admin,s.path+'/issues','POST',{issueKey:s.issue.key,remoteKey:'../secrets'}),400);
    const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
      issueKey:s.issue.key,remoteKey,initial:'taskcup',
    }),201);
    const first=await until(async()=>{
      const bindingStatus=await response<Binding>(await f.request(f.admin,s.path+'/issues/'+binding.id),200);
      return bindingStatus.state==='synced' ? bindingStatus : undefined;
    },'initial sync was not delivered',15_000);
    assert.ok(first.lastSyncedAt);
    const remote=await fixture('state');
    assert.equal(remote.title,s.issue.title);
    assert.deepEqual(remote.comments,['Местный комментарий перед синхронизацией']);
    assert.deepEqual(remote.attachments,['warehouse.txt']);
    const closed=provider==='taskcup'?'2f3ac000-c331-4f09-93c3-2a6389061f22':'10002';
    await response(await f.request(f.member,local,'PATCH',{title:'Проверка нового веса сотрудником склада'}),200);
    await fixture('edit','PUT',{title:'Решённая заявка удалённого склада',status:closed,
      comment:'Закрыто инженером удалённой площадки',attachment:'result.txt',content:'результат проверки',
      ...provider==='jira-cloud'&&{description:{type:'doc',version:1,content:[{type:'paragraph',content:[
        {type:'text',text:'Подтверждено руководителем смены',marks:[{type:'strong'}]},
      ]}]}},
      ...provider!=='taskcup'&&{restrictedComment:'Служебный комментарий Jira'}});
    await wake(f,binding.id);
    const updated=await until(async()=>{
      const current=await response<Issue>(await f.request(f.member,local),200);
      return current.title==='Решённая заявка удалённого склада' && current.status.category==='done' ? current:undefined;
    },'remote update was not applied',10_000);
    assert.equal(updated.statusId,s.config.statuses.find(mapping=>mapping.remoteId===closed)?.localId);
    if (provider==='jira-cloud') assert.match(updated.description,/\*\*Подтверждено руководителем смены\*\*/u);
    await until(async()=>{
      const comments=await response<{items:{body:string}[]}>(await f.request(f.member,local+'/comments'),200);
      const attachments=await response<{items:{name:string}[]}>(await f.request(f.member,local+'/attachments'),200);
      return comments.items.some(comment=>comment.body==='Закрыто инженером удалённой площадки') &&
        attachments.items.some(attachment=>attachment.name==='result.txt') || undefined;
    },'remote comment and attachment were not imported',10_000);
    const status=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(res=>response<Binding>(res,200));
    const settled=await status();
    await wake(f,binding.id);
    await until(async()=> (await status()).lastSyncedAt!==settled.lastSyncedAt || undefined,'repeat verification',10_000);
    const after=await fixture('state');
    assert.equal(after.comments.length,2);
    assert.equal(after.attachments.length,2);
    assert.equal(after.writes,remote.writes);
    const history=await response<{items:{field:string;after:unknown}[]}>(await f.request(f.member,local+'/history'),200);
    assert.ok(history.items.some(change=>change.field==='peerSync.conflict'&&change.after==='remote'));
    const comments=await response<{items:{body:string}[]}>(await f.request(f.member,local+'/comments'),200);
    assert.equal(comments.items.length,2);
    await fixture('revoke','PUT',{revoked:true});
    await wake(f,binding.id);
    await until(async()=> (await status()).state==='authorization-required'||undefined,'remote revocation was not detected',10_000);
    const configuration=await response<{configuration:{authorization:string}}>(await f.request(f.admin,s.path),200);
    assert.equal(configuration.configuration.authorization,'required');
    await fixture('revoke','PUT',{revoked:false});
    await fixture('remove','PUT',{});
    await response(await f.request(f.admin,s.path,'PUT',{...s.config,version:1}),200);
    await wake(f,binding.id);
    await until(async()=> (await status()).state==='remote-unavailable'||undefined,'remote deletion was not detected',10_000);
    assert.equal((await response<Issue>(await f.request(f.member,local),200)).id,s.issue.id);
  });
}

test('Jira retries an unsent status after a successful field edit changes the peer version',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-cloud');
  await response(await f.request(f.admin,s.path,'PUT',s.config),200);
  await fixture('reset','PUT',{provider:'jira-cloud',remoteKey,title:s.issue.title});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'latest',
  }),201);
  const status=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(res=>response<Binding>(res,200));
  const synced=await until(async()=>{
    const value=await status();
    return value.state==='synced'?value:undefined;
  },'the peer pair did not establish a baseline',15_000);
  const local='/issues/'+s.issue.key;
  const done=s.config.statuses.find(mapping=>mapping.remoteId==='10002')!.localId;
  const title='Отгрузка завершена после проверки упаковки';
  await fixture('edit','PUT',{status:'10001'});
  await response(await f.request(f.member,local,'PATCH',{title,statusId:done}),200);
  await fixture('fail','PUT',{kinds:['transition']});
  await wake(f,binding.id);
  await until(async()=> (await status()).lastSyncedAt!==synced.lastSyncedAt || undefined,'transition retry did not settle',15_000);
  const remote=await fixture('state');
  assert.equal(remote.title,title);
  assert.equal(remote.status,'10002');
  assert.equal((await response<Issue>(await f.request(f.member,local),200)).statusId,done);
});

for(const provider of ['jira-cloud','jira-data-center'] as const) {
  const docs=provider==='jira-cloud'
    ?'https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/'
    :'https://confluence.atlassian.com/adminjiraserver/jira-oauth-2-0-provider-api-1115659070.html';
  test(`${provider} authorization code, session-bound state and refresh (${docs})`,async t=>{
    withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
    const f=await issueFixture(t);
    t.mock.method(f.app.get(JiraOAuth),'cloudOrigin',()=>fixtureOrigin);
    const s=await setup(f,provider);
    const settings={...s.config,credential:{kind:'jira-oauth',clientId:'fixture-oauth-app',clientSecret:'fixture-application-secret'}};
    const initial=await response<{version:number;redirectUri:string;authorization:string}>(
      await f.request(f.admin,s.path,'PUT',settings),200,
    );
    assert.equal(initial.authorization,'required');
    assert.ok(!JSON.stringify(initial).includes(settings.credential.clientSecret));
    await fixture('reset','PUT',{provider,remoteKey,title:'OAuth для регионального склада'});
    const authorization=await response<{url:string}>(await f.request(f.admin,s.path+'/authorize','POST',{version:initial.version}),201);
    const authorize=new URL(authorization.url);
    assert.equal(authorize.origin,fixtureOrigin);
    assert.equal(authorize.pathname,provider==='jira-cloud'?'/authorize':'/rest/oauth2/latest/authorize');
    const redirectUri=authorize.searchParams.get('redirect_uri');
    assert.equal(redirectUri,initial.redirectUri);
    assert.equal(authorize.searchParams.get('scope'),provider==='jira-cloud'?'read:jira-work read:project:jira read:board-scope:jira-software read:board-scope.admin:jira-software read:sprint:jira-software write:jira-work offline_access':'WRITE');
    await fixture('authorize','PUT',{redirectUri,challenge:authorize.searchParams.get('code_challenge'),holdRefresh:true});
    t.after(async()=>{await fixture('release-refresh','PUT',{});});
    const callback=(cookie:string,state:string)=>fetch(f.base+'/peer-sync/oauth/callback?'+new URLSearchParams({
      state,code:'fixture-authorization-code',
    }),{redirect:'manual',headers:{cookie}});
    const state=authorize.searchParams.get('state')!;
    await response(await callback(f.member.cookie,state),404);
    await response(await callback(f.admin.cookie,'wrong'),400);
    const accepted=await callback(f.admin.cookie,state);
    assert.equal(accepted.status,303);
    assert.equal(accepted.headers.get('location'),'/projects/'+f.main.id+'/settings/peer-sites');
    await response(await callback(f.admin.cookie,state),404);
    await until(async()=>{
      const config=await response<{configuration:{authorization:string}}>(await f.request(f.admin,s.path),200);
      return config.configuration.authorization==='configured'||undefined;
    },'asynchronous OAuth exchange failed',15_000);
    // Linking would read the remote issue through the same held refresh; store the pair so the reconciliation starts it.
    const {rows:[binding]}=await f.db.pool.query<{id:string}>(`INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,initial,sync_ready_at)
      VALUES($1,$2,$3,'taskcup',now()) RETURNING id`,[s.path.split('/').at(-2),s.issue.id,remoteKey]);
    await until(async()=>(await fixture('state')).refreshWaiting||undefined,'the OAuth refresh did not start');
    const {credential:_credential,...retained}=settings;
    await response(await f.request(f.admin,s.path,'PUT',{...retained,version:initial.version,syncComments:false}),200);
    await fixture('release-refresh','PUT',{});
    await until(async()=>{
      const config=await response<Binding>(await f.request(f.admin,s.path+'/issues/'+binding!.id),200);
      return config.state==='synced'||undefined;
    },'OAuth refresh and resource synchronization failed',15_000);
    const result=await fixture('state');
    assert.equal(result.refresh,true);
    assert.equal(result.title,s.issue.title);
    const credential=await f.app.get(SecretStore).read(f.db.pool,{
      namespace:'peer-sync.credentials',reference:s.path.split('/').at(-2)!,
    });
    assert.equal(JSON.parse(credential!).grant.refresh,'fixture-rotated-token');
  });
}

test('Taskcup peer comment receipts are atomic, replay-safe and scoped to a visible issue',async t=>{
  const f=await issueFixture(t);
  const {issue}=await setup(f,'taskcup');
  const base='/issues/'+issue.key+'/peer-site-sync';
  const requestId=randomUUID();
  const path=base+'/import-comments/'+requestId;
  const sourceId=randomUUID();
  const input={body:'Это замечание уже зарегистрировано в соседнем Taskcup'};
  await response(await f.request(f.viewer,path,'PUT',input),403);
  const hidden=await response(await f.request(f.outsider,path,'PUT',input),404);
  assert.deepEqual(await response(await f.request(f.outsider,path.replace(issue.key,'SHIP-90213'),'PUT',input),404),hidden);
  await response(await f.request(f.member,base+'/import-comments/мусор','PUT',input),400);
  const incoming={...input,sourceId};
  const result=await Promise.all([f.request(f.member,path,'PUT',incoming),f.request(f.member,path,'PUT',incoming)]);
  const receipts=await Promise.all(result.map(res=>response<{id:string}>(res,200)));
  assert.deepEqual(receipts[0],receipts[1]);
  const comments=await response<{items:IssueComment[]}>(
    await f.request(f.member,'/issues/'+issue.key+'/comments'),200,
  );
  assert.deepEqual(comments.items.map(({id,body})=>({id,body})),[{id:receipts[0]!.id,...input}]);
  const sources=()=>f.request(f.viewer,base+'/item-sources').then(result=>response<{comments:Record<string,string>}>(result,200));
  assert.deepEqual((await sources()).comments,{[receipts[0]!.id]:sourceId});
  await response(await f.request(f.admin,'/issues/'+issue.key+'/comments/'+receipts[0]!.id,'PATCH',{
    ...input,version:comments.items[0]!.version,visibility:{type:'internal'},
  }),200);
  assert.deepEqual((await sources()).comments,{});
});

test('Taskcup peer data exposes public comment revisions without tracking closed-only changes',async t=>{
  const f=await issueFixture(t);
  const {issue}=await setup(f,'taskcup');
  const base='/issues/'+issue.key;
  const path=base+'/comments';
  const snapshot=()=>f.request(f.viewer,base+'/peer-site-sync/data').then(result=>response<{itemVersions:{comment:string}}>(result,200));
  const before=await snapshot();
  const closed=await response<IssueComment>(await f.request(f.admin,path,'POST',{
    body:'Ставка закрытого договора',visibility:{type:'internal'},
  }),201);
  assert.deepEqual(await snapshot(),before);
  const visible=await response<IssueComment>(await f.request(f.admin,path,'POST',{body:'Подтверждена приёмка'}),201);
  const publicVersion=(await snapshot()).itemVersions.comment;
  assert.notEqual(publicVersion,before.itemVersions.comment);
  const withdrawn=await response<IssueComment>(await f.request(f.admin,path+'/'+visible.id,'PATCH',{
    version:visible.version,body:visible.body,visibility:{type:'internal'},
  }),200);
  const afterWithdrawal=await snapshot();
  assert.notEqual(afterWithdrawal.itemVersions.comment,publicVersion);
  const edited=await response<IssueComment>(await f.request(f.admin,path+'/'+withdrawn.id,'PATCH',{
    version:withdrawn.version,body:'Обновление закрытого договора',
  }),200);
  assert.equal(edited.visibility.type,'internal');
  await response(await f.request(f.admin,path+'/'+closed.id,'DELETE'),204);
  assert.deepEqual(await snapshot(),afterWithdrawal);
});

test('Taskcup change feed omits events wholly outside the public comment audience',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать поставку'}),201);
  const changes='/peer-sync/changes';
  type Feed={items:{id:string;key:string}[];cursor:string;more:boolean};
  const feed=(cursor?:string)=>f.request(f.viewer,changes+(cursor?'?'+new URLSearchParams({cursor}):'')).then(r=>response<Feed>(r,200));
  const before=await feed();
  assert.deepEqual(before.items,[]);
  const path='/issues/'+issue.key+'/comments';
  const restricted=await response<IssueComment>(await f.request(f.admin,path,'POST',{
    body:'Цена для внутреннего согласования',visibility:{type:'internal'},
  }),201);
  await until(async()=>!!(await f.db.pool.query(`SELECT FROM outbox_events WHERE payload->>'commentId'=$1
    AND writer_xid<pg_snapshot_xmin(pg_current_snapshot())`,[restricted.id])).rowCount || undefined,'private comment crosses the horizon');
  const after=await feed(before.cursor);
  assert.deepEqual({items:after.items,more:after.more},{items:[],more:false});
  await response(await f.request(f.admin,path,'POST',{body:'Подтверждена проверка поставки'}),201);
  const open=await until(async()=>{
    const result=await feed(after.cursor);
    return result.items.length ? result : undefined;
  },'public comment crosses the horizon');
  assert.deepEqual(open.items,[{id:issue.id,key:issue.key}]);
});

test('Taskcup site synchronization honors delegated read/write grants and stops when the peer link is revoked',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'taskcup');
  const {rows:[grant]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO oauth_peer_links(peer_id,user_id,phase,expires_at)
    VALUES($1,$2,'connected',statement_timestamp()+interval '1 hour') RETURNING id`,[s.peerId,f.admin.id]);
  await f.app.get(SecretStore).put(f.db.pool,{namespace:'oauth-peer-link',reference:grant!.id},JSON.stringify({
    origin:fixtureOrigin,scopes:['read','write'],granted:['read','write'],clientId:randomUUID(),access:token,
  }));
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,credential:{kind:'taskcup-oauth'}}),200);
  await fixture('reset','PUT',{provider:'taskcup',remoteKey,title:'Удалённая задача OAuth'});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'taskcup',
  }),201);
  const status=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(res=>response<Binding>(res,200));
  await until(async()=> (await status()).state==='synced'||undefined,'delegated credential cannot sync issues',15_000);
  const remote=await fixture('state');
  await f.db.pool.query('UPDATE oauth_peer_links SET invalidated=true WHERE id=$1',[grant!.id]);
  await response(await f.request(f.member,'/issues/'+s.issue.key,'PATCH',{title:'Не отправлять после отзыва доступа'}),200);
  await wake(f,binding.id);
  await until(async()=> (await status()).state==='authorization-required'||undefined,'revoked peer grant was used',10_000);
  const after=await fixture('state');
  assert.equal(after.title,remote.title);
  assert.equal(after.writes,remote.writes);
});

test('peer reconciliation preserves a newer local edit committed while the import waits for the issue lock',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'taskcup');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false}),200);
  await fixture('reset','PUT',{provider:'taskcup',remoteKey,title:'Вес отправления обсуждается'});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:s.issue.key,remoteKey,initial:'taskcup',
  }),201);
  const status=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(res=>response<Binding>(res,200));
  const first=await until(async()=>{
    const current=await status();
    return current.state==='synced'?current:undefined;
  },'initial peer fields were not synchronized',15_000);
  await fixture('edit','PUT',{title:'Удалённый оператор уточнил адрес',updated:'2024-11-29T09:52:14.131Z'});
  let written!:()=>void,commit!:()=>void;
  const staged=new Promise<void>(resolve=>{written=resolve;});
  const gate=new Promise<void>(resolve=>{commit=resolve;});
  const newest='Местный оператор подтвердил новый адрес';
  const holder=f.db.transaction(async()=>{
    await f.app.get(Issues).apply({id:f.member.id,sysadmin:false,sessionId:''},s.issue.key,{title:newest});
    written();
    await gate;
  });
  try {
    await Promise.race([staged,holder]);
    await wake(f,binding.id);
    await until(async()=>{
      const waiting=await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE '%SELECT id FROM issues WHERE id=$1 FOR UPDATE%'`);
      return Boolean(waiting.rowCount)||undefined;
    },'the inbound write did not reach its issue lock',5000);
  } finally {
    commit();
    await holder;
  }
  await until(async()=>{
    const state=await status();
    return state.state==='synced' && state.lastSyncedAt!==first.lastSyncedAt ? state:undefined;
  },'merge did not retry after the concurrent edit',10_000);
  const issue=await response<Issue>(await f.request(f.member,'/issues/'+s.issue.key),200);
  assert.equal(issue.title,newest);
  assert.equal((await fixture('state')).title,newest);

  const different=await response<Issue>(await f.request(f.member,f.list,'POST',{
    typeId:s.issue.typeId,title:'Отдельная заявка, которую нельзя объединить по псевдониму',
  }),201);
  const alias='OLDYARD-541';
  await fixture('edit','PUT',{alias});
  const duplicate=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{
    issueKey:different.key,remoteKey:alias,initial:'remote',
  }),201);
  await until(async()=>{
    const current=await response<Binding>(await f.request(f.admin,s.path+'/issues/'+duplicate.id),200);
    return current.state==='failed'||undefined;
  },'remote issue alias was not rejected before copying fields',10_000);
  const unchanged=await response<Issue>(await f.request(f.member,'/issues/'+different.key),200);
  assert.equal(unchanged.title,different.title);
  const {rows:[restriction]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Видно проверяющему отправления',ARRAY['user:'||$2]) RETURNING id`,[f.main.id,f.member.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[s.issue.id,restriction!.id]);
  const boundPath=s.path+'/issues/';
  for (const [method,query] of [['GET',''],['DELETE','?version=1']] as const) {
    const hidden=await response(await f.request(f.admin,boundPath+binding.id+query,method),404);
    assert.deepEqual(await response(await f.request(f.admin,boundPath+randomUUID()+query,method),404),hidden);
  }
});

for (const provider of ['jira-data-center','taskcup'] as const)
test(provider+': an editor binds only a remote issue that the pair account sees inside the paired remote projects',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,provider);
  const {remoteProjects,...legacy}=s.config;
  const saved=await response<{version:number}>(await f.request(f.admin,s.path,'PUT',{...legacy,syncComments:false,syncAttachments:false}),200);
  const siteId=s.path.split('/').at(-2)!;
  const card='/issues/'+s.issue.key+'/peer-site-sync/bindings';
  const secret='Ведомость окладов руководителей (конфиденциально)';
  await fixture('reset','PUT',{provider,remoteKey:'HR-77',title:secret,projectId:'5d2d7a4c-0f0e-4d34-9d56-0b3cf2b6e1a9'});
  const foreign=await response(await f.request(f.member,card,'POST',{siteId,remoteKey:'HR-77',initial:'remote'}),404);
  const missing=await response(await f.request(f.member,card,'POST',{siteId:randomUUID(),remoteKey:'HR-77',initial:'remote'}),404);
  assert.deepEqual(foreign,missing);
  assert.doesNotMatch(JSON.stringify(foreign),/Ведомость/);
  await delay(1500);
  const local=await response<Issue>(await f.request(f.member,'/issues/'+s.issue.key),200);
  assert.equal(local.title,s.issue.title,'an editor imported an issue of an unrelated remote project');
  assert.equal((await f.db.pool.query('SELECT FROM peer_sync_bindings WHERE site_id=$1',[siteId])).rowCount,0);
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,version:saved.version,syncComments:false,syncAttachments:false,remoteProjects}),200);
  if (provider==='taskcup') {
    // The local API has a project ID allowlist. Only the worker can resolve a given project key to its ID.
    const unavailable=async (key:string)=>{
      const request=await response<Binding>(await f.request(f.member,card,'POST',{siteId,remoteKey:key,initial:'remote'}),201);
      assert.equal(request.state,'pending');
      const path=s.path+'/issues/'+request.id;
      const result=await until(async()=>{
        const pair=await response<Binding>(await f.request(f.admin,path),200);
        return pair.state==='remote-unavailable'?pair:undefined;
      },'an unverified pair imported data or leaked the reason it is unavailable',10_000);
      assert.doesNotMatch(JSON.stringify(result),/Ведомость/);
      await response(await f.request(f.admin,path+'?version='+request.version,'DELETE'),204);
      return result.state;
    };
    assert.equal(await unavailable('HR-77'),await unavailable('HR-90123'));
  } else {
    assert.deepEqual(await response(await f.request(f.member,card,'POST',{siteId,remoteKey:'HR-77',initial:'remote'}),404),missing);
  }
  await fixture('reset','PUT',{provider,remoteKey,title:'Сверить маршрут перевозки'});
  const binding=await response<Binding>(await f.request(f.member,card,'POST',{siteId,remoteKey,initial:'remote'}),201);
  await until(async()=> (await response<Binding>(await f.request(f.admin,s.path+'/issues/'+binding.id),200)).state==='synced'||undefined,
    'the permitted remote issue did not synchronize',10_000);
  if (provider==='taskcup') {
    await fixture('reset','PUT',{provider,remoteKey,title:secret,projectId:'5d2d7a4c-0f0e-4d34-9d56-0b3cf2b6e1a9'});
    await wake(f,binding.id);
    await until(async()=> (await response<Binding>(await f.request(f.admin,s.path+'/issues/'+binding.id),200)).state==='remote-unavailable'||undefined,
      'a pair kept importing after its remote issue left the paired projects',10_000);
    assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+s.issue.key),200)).title,'Сверить маршрут перевозки');
  }
});

test('an editor can queue a pair while the provider is unavailable and it synchronizes after retry',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-data-center');
  await response(await f.request(f.admin,s.path,'PUT',s.config),200);
  await fixture('reset','PUT',{provider:'jira-data-center',remoteKey,title:'Неподтверждённый маршрут'});
  await fixture('fail','PUT',{kinds:['read']});
  const binding=await response<Binding>(await f.request(f.member,'/issues/'+s.issue.key+'/peer-site-sync/bindings','POST',{
    siteId:s.path.split('/').at(-2)!,remoteKey,initial:'taskcup',
  }),201);
  assert.equal(binding.state,'pending');
  await until(async()=> (await response<Binding>(await f.request(f.admin,s.path+'/issues/'+binding.id),200)).state==='synced'||undefined,
    'the pending pair did not recover from the initial provider error',20_000);
  assert.equal((await fixture('state')).title,s.issue.title);
});

test('a pair resumes after its site is disabled and enabled again without copying comments twice',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-data-center');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncAttachments:false}),200);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const siteId=s.path.split('/').at(-2)!;
  await fixture('reset','PUT',{provider:'jira-data-center',remoteKey,title:s.issue.title});
  await fixture('edit','PUT',{comment:'Водитель подтвердил окно разгрузки'});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{issueKey:s.issue.key,remoteKey,initial:'taskcup'}),201);
  const read=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(result=>response<Binding>(result,200));
  const comments=()=>f.request(f.member,'/issues/'+s.issue.key+'/comments').then(result=>response<{items:IssueComment[]}>(result,200));
  await until(async()=> (await comments()).items.length===1||undefined,'the remote comment was not imported',10_000);
  await until(async()=> (await read()).state==='synced'||undefined,'the pair did not synchronize',10_000);
  const site=(await response<{items:{id:string;version:number}[]}>(await f.request(f.admin,sites),200)).items.find(item=>item.id===siteId)!;
  const off=await response<{version:number}>(await f.request(f.admin,sites+'/'+siteId,'PATCH',{version:site.version,enabled:false}),200);
  await response(await f.request(f.member,'/issues/'+s.issue.key,'PATCH',{title:'Правка во время выключенного сайта'}),200);
  await delay(2000);
  await response(await f.request(f.admin,sites+'/'+siteId,'PATCH',{version:off.version,enabled:true}),200);
  await response(await f.request(f.member,'/issues/'+s.issue.key,'PATCH',{title:'Правка после включения сайта'}),200);
  await until(async()=> (await fixture('state')).title==='Правка после включения сайта'||undefined,'the pair never resumed',20_000);
  await until(async()=> (await read()).state==='synced'||undefined,'the resumed pair is not synchronized',10_000);
  assert.equal((await read()).id,binding.id);
  assert.equal((await comments()).items.length,1);
  assert.deepEqual((await fixture('state')).comments,['Водитель подтвердил окно разгрузки']);
});

test('a failing pair backs off while healthy pairs of the same site keep synchronizing',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-data-center');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false}),200);
  await fixture('reset','PUT',{provider:'jira-data-center',remoteKey,title:s.issue.title});
  const other=await response<Issue>(await f.request(f.member,f.list,'POST',{typeId:s.issue.typeId,title:'Отправление с проблемной парой'}),201);
  const siteId=s.path.split('/').at(-2)!;
  const {rows:[failing]}=await f.db.pool.query<{id:string}>(`INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,remote_id,initial,sync_ready_at)
    VALUES($1,$2,'OPS-9001','10091','taskcup',now()-interval '1 minute') RETURNING id`,[siteId,other.id]);
  const original=PeerRemote.prototype.readIssue;
  PeerRemote.prototype.readIssue=function(this:PeerRemote,key:string,...rest:unknown[]) {
    if (key==='OPS-9001' || key==='10091') return Promise.reject(Error('Peer temporarily unavailable'));
    return (original as (...args:unknown[])=>ReturnType<typeof original>).call(this,key,...rest);
  } as typeof original;
  t.after(()=>{PeerRemote.prototype.readIssue=original;});
  await until(async()=> (await f.db.pool.query('SELECT FROM peer_sites WHERE id=$1 AND sync_failures>=1 AND sync_lease_id IS NULL',[siteId])).rowCount||undefined,
    'the failing pair was not attempted');
  const good=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{issueKey:s.issue.key,remoteKey,initial:'taskcup'}),201);
  await until(async()=> (await response<Binding>(await f.request(f.admin,s.path+'/issues/'+good.id),200)).state==='synced'||undefined,
    'a healthy pair starved behind a failing pair of the same site',20_000);
  const {rows:[row]}=await f.db.pool.query<{failures:number}>('SELECT sync_failures AS failures FROM peer_sync_bindings WHERE id=$1',[failing!.id]);
  assert.ok((row?.failures??0)>=1,'the failing pair did not back off on its own');
});

test('unlinking a pair created by the creation rule keeps the issue unlinked on its next edit',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-cloud');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false,
    creation:{project:'OPS',type:'10012',tql:'labels = "сверка"'}}),200);
  await fixture('reset','PUT',{provider:'jira-cloud',remoteKey,title:'Ожидает правила создания'});
  const local='/issues/'+s.issue.key;
  const pairs=async()=>(await response<{items:Binding[]}>(await f.request(f.admin,s.path+'/issues'),200)).items;
  await response(await f.request(f.member,local,'PATCH',{labels:['сверка']}),200);
  const [pair]=await until(async()=>{const items=await pairs();return items[0]?.state==='synced'?items:undefined;},'the rule did not create a pair',10_000);
  await response(await f.request(f.admin,s.path+'/issues/'+pair!.id+'?version='+pair!.version,'DELETE'),204);
  await response(await f.request(f.member,local,'PATCH',{labels:['сверка','повторно']}),200);
  await delay(2500);
  assert.deepEqual(await pairs(),[],'the creation rule recreated an unlinked pair');
  const relinked=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{issueKey:s.issue.key,remoteKey,initial:'taskcup'}),201);
  assert.equal((await pairs())[0]?.id,relinked.id);
});

test('a Taskcup peer comment that the peer itself imported here is paired with its source instead of echoing back',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'taskcup');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncAttachments:false}),200);
  await fixture('reset','PUT',{provider:'taskcup',remoteKey,title:s.issue.title});
  const body='Комментарий, пришедший с соседнего Taskcup';
  await fixture('edit','PUT',{comment:body});
  const [source]=(await response<{commentIds:string[]}>(await fetch(fixtureOrigin+'/fixture/state'),200)).commentIds;
  await response(await f.request(f.member,'/issues/'+s.issue.key+'/peer-site-sync/import-comments/'+randomUUID(),'PUT',{body,sourceId:source}),200);
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{issueKey:s.issue.key,remoteKey,initial:'taskcup'}),201);
  await until(async()=> (await response<Binding>(await f.request(f.admin,s.path+'/issues/'+binding.id),200)).state==='synced'||undefined,
    'the pair did not synchronize',10_000);
  await wake(f,binding.id);
  await until(async()=> (await response<Binding>(await f.request(f.admin,s.path+'/issues/'+binding.id),200)).lastSyncedAt||undefined,'no sync',10_000);
  await delay(1000);
  assert.deepEqual((await fixture('state')).comments,[body],'the imported comment was sent back to its source');
  const local=await response<{items:IssueComment[]}>(await f.request(f.member,'/issues/'+s.issue.key+'/comments'),200);
  assert.deepEqual(local.items.map(item=>item.body),[body]);
});

for (const proxyClock of [
  {label:'an accurate proxy Date',skew:3_600_000},
  {label:'a different reverse proxy Date',skew:0},
  {label:'no HTTP Date',skew:null},
]) test('Jira changelog settles a concurrent title edit with '+proxyClock.label+
  ' (https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-changelog-get)',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'jira-data-center');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false}),200);
  const skew=3_600_000;
  await fixture('reset','PUT',{provider:'jira-data-center',remoteKey,title:s.issue.title,clockSkewMs:skew,proxyClockSkewMs:proxyClock.skew});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{issueKey:s.issue.key,remoteKey,initial:'taskcup'}),201);
  const readBinding=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(result=>response<Binding>(result,200));
  await until(async()=> (await readBinding()).state==='synced'||undefined,'the title baseline was not established',10_000);
  const siteId=s.path.split('/').at(-2)!;
  await f.db.pool.query("UPDATE peer_sites SET sync_backoff_until=now()+interval '20 seconds' WHERE id=$1",[siteId]);
  const remoteTitle='Адрес разгрузки из Jira (раньше)';
  const remoteAt=new Date(Date.now()+skew-2000).toISOString();
  await fixture('edit','PUT',{title:remoteTitle,updated:remoteAt,changelog:[{
    id:'10021',created:remoteAt.replace(/Z$/,'+0000'),items:[
      {field:'summary',fieldtype:'jira',fieldId:'summary',from:null,fromString:s.issue.title,to:null,toString:remoteTitle}],
  }]});
  const localTitle='Адрес разгрузки из Taskcup (позже)';
  await response(await f.request(f.member,'/issues/'+s.issue.key,'PATCH',{title:localTitle}),200);
  const initial=await readBinding();
  await f.db.pool.query('UPDATE peer_sites SET sync_backoff_until=NULL WHERE id=$1',[siteId]);
  await wake(f,binding.id);
  await until(async()=>{
    const state=await readBinding();
    return state.state==='synced' && state.lastSyncedAt!==initial.lastSyncedAt||undefined;
  },'the concurrent edits were not reconciled',10_000);
  assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+s.issue.key),200)).title,localTitle,
    'the peer won only because its clock is ahead');
  assert.equal((await fixture('state')).title,localTitle);
});

test('Taskcup pairs choose the latest field edit even when the older revision has the greater UUID',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'peer-fixture'});
  const f=await issueFixture(t);
  const s=await setup(f,'taskcup');
  await response(await f.request(f.admin,s.path,'PUT',{...s.config,syncComments:false,syncAttachments:false}),200);
  await fixture('reset','PUT',{provider:'taskcup',remoteKey,title:s.issue.title,proxyClockSkewMs:null});
  const binding=await response<Binding>(await f.request(f.admin,s.path+'/issues','POST',{issueKey:s.issue.key,remoteKey,initial:'taskcup'}),201);
  const readBinding=()=>f.request(f.admin,s.path+'/issues/'+binding.id).then(result=>response<Binding>(result,200));
  await until(async()=> (await readBinding()).state==='synced'||undefined,'the title baseline was not established');
  const siteId=s.path.split('/').at(-2)!;
  await f.db.pool.query("UPDATE peer_sites SET sync_backoff_until=now()+interval '20 seconds' WHERE id=$1",[siteId]);
  const local='/issues/'+s.issue.key;
  const localTitle='Расписание с первого Taskcup';
  await response(await f.request(f.member,local,'PATCH',{title:localTitle}),200);
  const revisionsPath=local+'/peer-site-sync/field-versions?fields=title';
  const revision=await response<{title:{id:string;updatedAt:number}}>(
    await f.request(f.member,revisionsPath+'&format=revision'),200);
  const timestamps=await response<{title:number}>(await f.request(f.member,revisionsPath),200);
  assert.deepEqual(timestamps,{title:revision.title.updatedAt});
  assert.match(revision.title.id,/^[a-f0-9-]{36}$/u);
  const remoteTitle='Расписание со второго Taskcup';
  const old='2024-11-28T02:54:00.000Z';
  await fixture('edit','PUT',{title:remoteTitle,updated:old,fieldVersions:{title:Date.parse(old)},
    fieldOrders:{title:{id:'ffffffff-ffff-4fff-bfff-ffffffffffff',updatedAt:Date.parse(old)}}});
  const initial=await readBinding();
  await f.db.pool.query('UPDATE peer_sites SET sync_backoff_until=NULL WHERE id=$1',[siteId]);
  await wake(f,binding.id);
  await until(async()=>{
    const state=await readBinding();
    return state.state==='synced' && state.lastSyncedAt!==initial.lastSyncedAt||undefined;
  },'the concurrent edits were not reconciled');
  assert.equal((await response<Issue>(await f.request(f.member,local),200)).title,localTitle);
  assert.equal((await fixture('state')).title,localTitle);
  const history=await response<{items:{field:string;before:unknown;after:unknown}[]}>(await f.request(f.member,local+'/history'),200);
  assert.ok(history.items.some(item=>item.field==='peerSync.conflict' && item.before==='title' && item.after==='taskcup'));
});
