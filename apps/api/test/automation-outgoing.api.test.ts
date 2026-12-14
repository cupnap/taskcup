import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {createServer,type RequestListener} from 'node:http';
import {randomBytes} from 'node:crypto';
import {type AutomationRule,type AutomationRun,type Issue,type Page} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';
import {until} from './fixtures/webhooks';
import {performHttp} from '../src/modules/automation/outgoing-providers';
import type {OutboundOptions} from '../src/core/outbound';
import {insertApiToken} from '../src/modules/tokens';

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/automation/rules';
  async function start(rule:AutomationRule,title:string) {
    const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title}),201);
    const run=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
    return {issue,run};
  }
  async function audit(rule:AutomationRule,run:{id:string},status:AutomationRun['status']) {
    return until(async()=>{
      const journal=await response<Page<AutomationRun>>(await f.request(f.admin,path+'/'+rule.id+'/runs'),200);
      return journal.items.find(item=>item.id===run.id && item.status===status);
    },'outgoing rule did not reach '+status);
  }
  return {...f,path,start,audit};
}

async function receiver(t:TestContext,onRequest:RequestListener) {
  const old=process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST='127.0.0.1';
  const server=createServer(onRequest);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{
    if(old===undefined)delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST=old;
    server.closeAllConnections();
    return new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return 'http://127.0.0.1:'+address.port;
}

test('Send web request resumes with its JSON response, keeps request data outside the audit journal and sends once',async t=>{
  const f=await fixture(t);
  const requests:{id:string;body:string;method:string|undefined}[]=[];
  const url=await receiver(t,(req,res)=>{
    req.setEncoding('utf8');
    let body='';
    req.on('data',chunk=>{body+=chunk;});
    req.on('end',()=>{
      requests.push({id:String(req.headers['idempotency-key']),body,method:req.method});
      res.writeHead(200,{'content-type':'application/json','set-cookie':'private_session=restricted'}).end(JSON.stringify({label:'Принято'}));
    });
  });
  const rule=await response<AutomationRule>(await f.request(f.admin,f.path,'POST',{name:'Обновить табло курьеров',
    trigger:{kind:'manual'},steps:[{kind:'extension',name:'automation.request',
      config:{method:'POST',url,headers:'{"content-type":"text/plain"}',body:'{{issue.summary}}',waitForResponse:'true'}},
    {kind:'comment',body:'{{webResponse.status}} — {{webResponse.body.label}}'}]}),201);
  const {issue,run}=await f.start(rule,'Курьер доставил заказ в пункт выдачи');
  const audit=await f.audit(rule,run,'success');
  assert.deepEqual(requests.map(({body,method})=>({body,method})),[{body:issue.title,method:'POST'}]);
  assert.match(requests[0]!.id,/^[\da-f-]{36}$/);
  assert.equal((await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[issue.id])).rows[0]?.body,'200 — Принято');
  assert.doesNotMatch(JSON.stringify(audit),/restricted|Принято|127\.0\.0\.1|Курьер доставил/);
});

test('Send web request enforces SSRF policy and skips a retry after its rule is disabled',async t=>{
  const f=await fixture(t);
  let requests=0;
  const url=await receiver(t,(req,res)=>{
    requests++;
    req.resume();
    res.writeHead(429,{'retry-after':'2'}).end();
  });
  const body={name:'Дежурное табло',trigger:{kind:'manual'},steps:[{kind:'extension',name:'automation.request',config:{method:'GET',url}}]};
  const rule=await response<AutomationRule>(await f.request(f.admin,f.path,'POST',body),201);
  const {run}=await f.start(rule,'Проверить очередь заявок');
  await until(async()=>requests===1||undefined,'provider never received the first attempt');
  await response(await f.request(f.admin,f.path+'/'+rule.id,'PUT',{...body,enabled:false,version:rule.version}),200);
  await f.audit(rule,run,'skipped');
  assert.equal(requests,1);
  const guarded=await response<AutomationRule>(await f.request(f.admin,f.path,'POST',{
    ...body,steps:[{kind:'extension',name:'automation.request',config:{method:'GET',url:'http://169.254.169.254/'}}],
  }),201);
  const denied=await f.start(guarded,'Проверить запрещённое назначение');
  await f.audit(guarded,denied.run,'failed');
  assert.equal(requests,1);
});

test('outgoing credentials are write-only, revision-bound and visible only to rule administrators',async t=>{
  const f=await fixture(t);
  const body={name:'Доступ к системе поставщика',trigger:{kind:'manual'},steps:[{kind:'extension',name:'automation.request',
    config:{method:'GET',url:'https://warehouse.example.test/api/status'}}]};
  const rule=await response<AutomationRule>(await f.request(f.admin,f.path,'POST',body),201);
  const credential=f.path+'/'+rule.id+'/outgoing-credentials/0';
  const secret='Bearer private-integration-token';
  assert.deepEqual(await response(await f.request(f.admin,credential),200),{configured:false});
  await rejected(await f.request(f.member,credential,'PUT',{version:rule.version,secret}),403,'FORBIDDEN');
  assert.equal((await f.request(f.outsider,credential)).status,404);
  assert.equal((await f.request(f.admin,credential,'PUT',{version:rule.version,secret:'injected\r\nX-Leak: 1'})).status,400);
  assert.deepEqual(await response(await f.request(f.admin,credential,'PUT',{version:rule.version,secret}),200),{configured:true});
  assert.doesNotMatch(JSON.stringify(await response(await f.request(f.admin,f.path+'/'+rule.id),200)),/private-integration-token/);
  const disabled=await response<AutomationRule>(await f.request(f.admin,f.path+'/'+rule.id,'PUT',{...body,version:rule.version,enabled:false}),200);
  assert.deepEqual(await response(await f.request(f.admin,credential),200),{configured:true});
  await response(await f.request(f.admin,f.path+'/'+rule.id,'PUT',{...body,version:disabled.version,steps:[{...body.steps[0]!,
    config:{url:'https://different.example.test/',method:'GET'}}]}),200);
  assert.deepEqual(await response(await f.request(f.admin,credential),200),{configured:false});
  assert.equal((await f.request(f.admin,credential,'PUT',{version:rule.version,secret})).status,409);
  assert.equal((await f.db.pool.query("SELECT FROM audit_entries WHERE object_id=$1 AND action='automation.manage'",[rule.id])).rowCount!>=2,true);
});

test('GitHub git refs https://docs.github.com/en/rest/git/refs uses a mapped repository and creates a branch at the selected commit',async t=>{
  const f=await fixture(t);
  const sha='aa218f56b14c9653891f9e74264a383fa43fefbd';
  const requests:{method:string|undefined;url:string|undefined;body:unknown;authorization:string|undefined}[]=[];
  const local=await receiver(t,(req,res)=>{
    req.setEncoding('utf8');
    let body='';
    req.on('data',chunk=>{body+=chunk;});
    req.on('end',()=>{
      if (req.url?.includes('/git/ref/heads/main')) {
        res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ref:'refs/heads/main',node_id:'MDM6UmVm',
          url:'https://api.github.com/repos/example_fixture/Inventory-Demo/git/refs/heads/main',
          object:{type:'commit',sha,url:'https://api.github.com/repos/example_fixture/Inventory-Demo/git/commits/'+sha}}));
      } else if (req.method==='POST') {
        requests.push({method:req.method,url:req.url,body:JSON.parse(body) as unknown,authorization:req.headers.authorization});
        res.writeHead(201,{'content-type':'application/json'}).end(JSON.stringify({ref:'refs/heads/featureA',node_id:'MDM6UmVm',
          url:'https://api.github.com/repos/example_fixture/Inventory-Demo/git/refs/heads/featureA',object:{type:'commit',sha}}));
      } else res.writeHead(404).end();
    });
  });
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const connection=await response<{id:string}>(await f.request(f.admin,'/vcs/connections','POST',{
    provider:'github',name:'Репозиторий команды',baseUrl:local,apiToken:'fixture-github-api-token',webhookSecret:'fixture-github-webhook-secret',
  }),201);
  const {rows:[repo]}=await f.db.pool.query<{id:string}>(`INSERT INTO vcs_repositories(connection_id,external_id,name,path)
    VALUES($1,'9999001','Inventory-Demo','example_fixture/Inventory-Demo') RETURNING id`,[connection.id]);
  const rule=await response<AutomationRule>(await f.request(f.admin,f.path,'POST',{
    name:'Ветка для доставки',trigger:{kind:'manual'},steps:[{kind:'extension',name:'automation.create-branch',
      config:{repositoryId:repo!.id,branch:'{{issue.key}}-dispatch',base:'main'}}],
  }),201);
  const hidden=await f.start(rule,'Нет привязки к проекту');
  await f.audit(rule,hidden.run,'failed');
  assert.deepEqual(requests,[]);
  await f.db.pool.query('INSERT INTO vcs_repository_projects(repository_id,project_id) VALUES($1,$2)',[repo!.id,f.main.id]);
  const visible=await f.start(rule,'Репозиторий привязан к проекту');
  await f.audit(rule,visible.run,'success');
  assert.deepEqual(requests,[{method:'POST',url:'/repos/example_fixture/Inventory-Demo/git/refs',
    body:{ref:'refs/heads/'+visible.issue.key+'-dispatch',sha},authorization:'Bearer fixture-github-api-token'}]);
});

test('provider actions reject missing credentials and invalid protocol inputs without contacting remote services',async t=>{
  const f=await fixture(t);
  const actions=[
    {name:'automation.sms',config:{accountSid:'AC'+'1'.repeat(32),from:'+12025550123',to:'+12025550124',message:'Заказ принят'}},
    {name:'automation.sns',config:{region:'eu-central-1',target:'arn:aws:sns:eu-central-1:123456789012:taskcup',message:'Заказ принят'}},
    {name:'automation.confluence',config:{url:'https://workspace.example.test',spaceId:'6163',title:'Поставка',body:'<p>Заказ принят</p>'}},
  ];
  for (const action of actions) {
    const body={name:'Подтверждение заказчику',trigger:{kind:'manual'},steps:[{kind:'extension',...action}]};
    await response(await f.request(f.admin,f.path,'POST',{...body,steps:[{kind:'extension',...action,config:{...action.config,secret:'stray'}}]}),400);
    const rule=await response<AutomationRule>(await f.request(f.admin,f.path,'POST',body),201);
    const {run}=await f.start(rule,'Проверка реквизитов провайдера');
    const audit=await f.audit(rule,run,'failed');
    assert.equal(audit.code,'AUTOMATION_DELIVERY_REJECTED');
  }
});

test('Twilio Messages https://www.twilio.com/docs/messaging/api/message-resource sends a UTF-8 form with account credentials',async()=>{
  const calls:{url:string;options:OutboundOptions}[]=[];
  const client={request:async(url:string,options:OutboundOptions={})=>{
    calls.push({url,options});
    return {status:201,headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify({
      account_sid:'ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',sid:'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',status:'queued',
      num_media:'0',body:'Перевозка завершена',to:'+12025550130',from:'+12025550131',
    }))};
  }};
  const id='2484c091-04cd-4f4d-9527-a57eef0b7997';
  const accountSid='ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  await performHttp(client,{name:'automation.sms',config:{accountSid,to:'+12025550130',from:'+12025550131',
    message:'Перевозка завершена'}},id,{secret:'synthetic-auth-token'},new AbortController().signal);
  const [call]=calls;
  assert.ok(call);
  assert.equal(call.url,'https://api.twilio.com/2010-04-01/Accounts/'+accountSid+'/Messages.json');
  assert.equal(call.options.method,'POST');
  assert.equal(call.options.headers?.authorization,'Basic '+Buffer.from(accountSid+':synthetic-auth-token').toString('base64'));
  assert.equal(call.options.headers?.['idempotency-key'],id);
  assert.equal(call.options.headers?.['content-type'],'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(call.options.body?.toString())),{
    To:'+12025550130',From:'+12025550131',Body:'Перевозка завершена',
  });
});

test('AWS SNS Publish https://docs.aws.amazon.com/sns/latest/api/API_Publish.html signs a FIFO operation with a stable deduplication ID',async()=>{
  let captured:OutboundOptions|undefined;
  const id='2484c091-04cd-4f4d-9527-a57eef0b7997';
  const client={request:async(url:string,options:OutboundOptions={})=>{
    assert.equal(url,'https://sns.eu-central-1.amazonaws.com/');
    captured=options;
    return {status:200,headers:{'content-type':'text/xml'},body:Buffer.from(
      '<PublishResponse><PublishResult><MessageId>94f7d939-83aa-57d4-82d8-9292c1d31370</MessageId></PublishResult></PublishResponse>')};
  }};
  await performHttp(client,{name:'automation.sns',config:{region:'eu-central-1',target:'arn:aws:sns:eu-central-1:123456789012:taskcup.fifo',
    groupId:'dispatch',message:'Готово к выдаче'}},id,{secret:JSON.stringify({
    accessKeyId:'ASIAIOSFODNN7EXAMPLE',secretAccessKey:'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',sessionToken:'session-fixture',
  })},new AbortController().signal);
  assert.ok(captured);
  assert.equal(captured.method,'POST');
  assert.equal(captured.headers?.['x-amz-security-token'],'session-fixture');
  assert.match(captured.headers?.authorization??'',/^AWS4-HMAC-SHA256 Credential=ASIAIOSFODNN7EXAMPLE\/\d{8}\/eu-central-1\/sns\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[\da-f]{64}$/);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(captured.body?.toString())),{
    Action:'Publish',Version:'2010-03-31',Message:'Готово к выдаче',TopicArn:'arn:aws:sns:eu-central-1:123456789012:taskcup.fifo',
    MessageGroupId:'dispatch',MessageDeduplicationId:id,
  });
});

test('Confluence Pages https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page and Data Center storage page payloads',async()=>{
  const calls:{url:string;options:OutboundOptions}[]=[];
  const client={request:async(url:string,options:OutboundOptions={})=>{
    calls.push({url,options});
    return {status:200,headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify({
      id:'456',status:'current',title:'Разбор поставки',spaceId:'6163',parentId:'123',parentType:'page',
      position:998,authorId:'6eb267f7fc7e97b82',ownerId:'6eb267f7fc7e97b82',lastOwnerId:null,
    }))};
  }};
  for (const deployment of ['cloud','data-center'] as const) {
    const result=await performHttp(client,{name:'automation.confluence',config:{deployment,url:'https://workspace.example.test/confluence',
      spaceId:deployment==='cloud'?'6163':'TST',title:'Разбор поставки',body:'<p>Поставка</p>',parentId:'123'}},
      '2484c091-04cd-4f4d-9527-a57eef0b7997',{secret:'Bearer fixture'},new AbortController().signal);
    assert.deepEqual(result,{createdPage:{id:'456'}});
  }
  assert.equal(calls[0]?.options.headers?.authorization,'Bearer fixture');
  assert.deepEqual(calls.map(call=>[call.url,JSON.parse(call.options.body?.toString()??'null') as unknown]),[
    ['https://workspace.example.test/confluence/wiki/api/v2/pages',{spaceId:'6163',status:'current',title:'Разбор поставки',
      parentId:'123',body:{representation:'storage',value:'<p>Поставка</p>'}}],
    ['https://workspace.example.test/confluence/rest/api/content',{type:'page',status:'current',title:'Разбор поставки',
      space:{key:'TST'},ancestors:[{id:'123'}],body:{storage:{representation:'storage',value:'<p>Поставка</p>'}}}],
  ]);
});

test('a slow external response leaves other runs available, and a revoked requester token cancels queued retries',async t=>{
  const f=await fixture(t);
  let requests=0;
  let respond:undefined|(()=>void);
  const local=await receiver(t,(req,res)=>{
    requests++;
    req.resume();
    respond=()=>res.writeHead(429,{'retry-after':'2'}).end();
  });
  const rule=await response<AutomationRule>(await f.request(f.admin,f.path,'POST',{
    name:'Ожидание ответа склада',trigger:{kind:'manual'},steps:[{kind:'extension',name:'automation.request',config:{method:'GET',url:local}}],
  }),201);
  const another=await response<AutomationRule>(await f.request(f.admin,f.path,'POST',{
    name:'Комментарий курьеру',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Маршрут принят'}],
  }),201);
  const secret='trk_'+randomBytes(32).toString('base64url');
  const token=await f.db.transaction(({client})=>insertApiToken(client,f.member.id,'Интеграция маршрутизации',['read','write'],30,secret));
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Заявка с внешней маршрутизацией'}),201);
  const run=await response<{id:string}>(await fetch(f.base+'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run',{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:'{}',
  }),202);
  await until(async()=>respond,'provider did not receive a request');
  const other=await f.start(another,'Независимый маршрут');
  await f.audit(another,other.run,'success');
  await f.db.pool.query('UPDATE api_tokens SET revoked_at=clock_timestamp() WHERE id=$1',[token.id]);
  respond!();
  const audit=await f.audit(rule,run,'skipped');
  assert.equal(audit.code,'SOURCE_UNAVAILABLE');
  assert.equal(requests,1);
});

for (const provider of [
  {name:'gitlab', docs:'https://docs.gitlab.com/api/branches/',externalId:'1839794',path:'taskcup/dispatch',
    endpoint:'/api/v4/projects/1839794/repository/branches',header:'private-token',auth:'fixture-git-token',
    hash:(sha:string)=>({name:'main',merged:false,protected:false,default:true,developers_can_push:true,developers_can_merge:true,
      can_push:true,web_url:'https://gitlab.example.test/taskcup/dispatch/-/tree/main',commit:{id:sha,title:'Последний маршрут'}}),
    payload:(name:string,sha:string)=>({branch:name,ref:sha})},
  {name:'bitbucket',docs:'https://developer.atlassian.com/cloud/bitbucket/rest/api-group-refs/',externalId:'{bd698258-962d-4c14-921f-ab9f40930490}',
    path:'taskcup/dispatch',endpoint:'/2.0/repositories/taskcup/dispatch/refs/branches',header:'authorization',auth:'Bearer fixture-git-token',
    hash:(sha:string)=>({name:'main',type:'branch',target:{type:'commit',hash:sha,message:'Последний маршрут',
      date:'2026-11-03T10:30:00+00:00',parents:[]},links:{html:{href:'https://bitbucket.example.test/taskcup/dispatch/branch/main'}}}),
    payload:(name:string,sha:string)=>({name,target:{hash:sha}})},
  {name:'gitea',docs:'https://gitea.com/api/swagger#/repository/repoCreateBranch',externalId:'4127',path:'taskcup/dispatch',
    endpoint:'/api/v1/repos/taskcup/dispatch/branches',header:'authorization',auth:'token fixture-git-token',
    hash:(sha:string)=>({name:'main',commit:{id:sha,message:'Последний маршрут'},protected:false}),
    payload:(name:string,sha:string)=>({new_branch_name:name,old_ref_name:sha})},
  {name:'bitbucket-dc',docs:'https://developer.atlassian.com/server/bitbucket/rest/v906/api-group-repository/',
    externalId:'318',path:'TRK/dispatch',endpoint:'/rest/api/latest/projects/TRK/repos/dispatch/branches',
    lookup:'/rest/api/latest/projects/TRK/repos/dispatch/commits/',header:'authorization',auth:'Bearer fixture-git-token',
    hash:(sha:string)=>({id:sha,displayId:sha.slice(0,11),message:'Последний маршрут'}),
    payload:(name:string,sha:string)=>({name,startPoint:sha})},
] as {name:string;docs:string;externalId:string;path:string;endpoint:string;lookup?:string;header:string;auth:string;
  hash:(sha:string)=>unknown;payload:(name:string,sha:string)=>unknown}[]) {
  test(provider.name+' branch creation '+provider.docs+' uses the provider’s branch reference and mutation payload',async t=>{
    const f=await fixture(t);
    const sha='7b5c3cc8be40a712e2f8cb98dbca0cf06a9cd00d';
    const requests:{body:unknown;authorization:string|string[]|undefined}[]=[];
    const local=await receiver(t,(req,res)=>{
      const chunks:Buffer[]=[];
      req.on('data',(chunk:Buffer)=>chunks.push(chunk));
      req.on('end',()=>{
        if (req.method==='GET' && req.url===(provider.lookup ?? provider.endpoint+'/')+'main') {
          res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(provider.hash(sha)));
        } else if (req.method==='POST' && req.url===provider.endpoint) {
          requests.push({body:JSON.parse(Buffer.concat(chunks).toString()) as unknown,authorization:req.headers[provider.header]});
          res.writeHead(201,{'content-type':'application/json'}).end(JSON.stringify(provider.hash(sha)));
        } else res.writeHead(404).end();
      });
    });
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
    const connection=await response<{id:string}>(await f.request(f.admin,'/vcs/connections','POST',{
      name:provider.name,provider:provider.name,baseUrl:local,apiToken:'fixture-git-token',webhookSecret:'fixture-git-webhook',
    }),201);
    const {rows:[repo]}=await f.db.pool.query<{id:string}>(`INSERT INTO vcs_repositories(connection_id,external_id,name,path)
      VALUES ($1,$2,'dispatch',$3) RETURNING id`,[connection.id,provider.externalId,provider.path]);
    await f.db.pool.query('INSERT INTO vcs_repository_projects(repository_id,project_id) VALUES($1,$2)',[repo!.id,f.main.id]);
    const rule=await response<AutomationRule>(await f.request(f.admin,f.path,'POST',{
      name:'Подготовить ветку для обхода маршрута',trigger:{kind:'manual'},
      steps:[{kind:'extension',name:'automation.create-branch',config:{repositoryId:repo!.id,branch:'{{issue.key}}-delivery',base:'main'}}],
    }),201);
    const {issue,run}=await f.start(rule,'Доставить заказ в пункт выдачи');
    await f.audit(rule,run,'success');
    assert.deepEqual(requests,[{body:provider.payload(issue.key+'-delivery',sha),authorization:provider.auth}]);
  });
}
