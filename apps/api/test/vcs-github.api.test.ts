import {OutboundClient} from '../src/core/outbound';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { adapterFor } from '../src/modules/vcs/provider';
import { createProviderApi, ProviderFailure, type RetryAt } from '../src/modules/vcs/provider-api';
import { issueFixture, rejected, response } from './issues-fixture';
import { branch, githubRestDocs, githubWebhookDocs, pull, pullWebhook, push, repository, sender, sha } from './fixtures/vcs/github-payloads';
import { closedRequest, openedRequest, pushWithSeparateAuthor } from './fixtures/vcs/github-author-payloads';

test('GitHub push, pull_request, create and delete use the signed raw payload ('+githubWebhookDocs+'#push)', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const secret = 'github-test-secret';
  const {id,webhookPath} = await response<{id:string;webhookPath:string}>(await f.request(f.admin,'/vcs/connections','POST',{
    name:'Локальный GitHub', provider:'github',publicUrl:'https://github.com',baseUrl:'http://127.0.0.1:1',apiToken:'local-github-api',webhookSecret:secret,
  }),201);
  const webhook = new URL(webhookPath,f.base);
  const request = (type:string, input:unknown, delivery:string, signature?:string) => {
    const body = JSON.stringify(input,null,2);
    const signed = 'sha256='+createHmac('sha256',secret).update(body).digest('hex');
    return fetch(webhook,{
      method:'POST',body,headers:{
        'content-type':'application/json','x-github-event':type,'x-github-delivery':delivery,
        ...(signature === '' ? {} : {'x-hub-signature-256':signature ?? signed}),
      },
    });
  };
  const row = async (delivery:string) => (await f.db.pool.query<{status:string;error:string|null}>(
    'SELECT status,error FROM vcs_deliveries WHERE connection_id=$1 AND delivery_key=$2',[id,delivery],
  )).rows[0];
  async function accept(type:string, input:unknown, status = 'processed') {
    const delivery = randomUUID();
    await response(await request(type,input,delivery),202);
    for (let attempt=0;attempt<100;attempt++) {
      const result = await row(delivery);
      if (result?.status === status) return delivery;
      assert.notEqual(result?.status,'failed',result?.error ?? undefined);
      await delay(25);
    }
    assert.fail('GitHub delivery did not reach '+status);
  }
  const inventory = async () => (await f.db.pool.query(
    `SELECT kind,external_id,title,status,author,happened_at,reviewers FROM vcs_items WHERE NOT deleted ORDER BY kind,external_id`,
  )).rows;

  const delivery = await accept('push',push);
  const applied = await inventory();
  assert.deepEqual(applied,[
    {kind:'branch',external_id:'feature/SHIP-1-delivery',title:'feature/SHIP-1-delivery',status:null,author:null,happened_at:null,reviewers:[]},
    {kind:'commit',external_id:sha,title:'SHIP-1 Исправить окно доставки',status:null,
      author:'Example Maintainer',happened_at:new Date(push.commits[0]!.timestamp),reviewers:[]},
  ]);
  await rejected(await request('push',push,delivery),409,'VCS_DUPLICATE');
  for (const signature of ['', 'sha1='+ 'a'.repeat(40), 'sha256=' + 'a'.repeat(64)]) {
    const invalid = randomUUID();
    await rejected(await request('push',push,invalid,signature),401,'VCS_SIGNATURE');
    assert.equal(await row(invalid),undefined);
  }
  const malformed = randomUUID();
  await rejected(await request('push',{...push,repository:{...repository,id:'9999001'}},malformed),400,'INVALID_INPUT');
  assert.equal(await row(malformed),undefined);
  assert.deepEqual(await inventory(),applied);

  const adminRoot = '/vcs/connections/'+id;
  const {items:[repo]} = await response<{items:{id:string; externalId:string; name:string; path:string; url:string; projectIds:string[]}[]}>(
    await f.request(f.admin,adminRoot+'/repositories'),200,
  );
  assert.deepEqual(repo,{
    id:repo?.id,externalId:String(repository.id),name:repository.name,path:repository.full_name,
    url:repository.html_url,projectIds:[],
  });
  const issue = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Окно доставки'}),201);
  await response(await f.request(f.admin,adminRoot+'/repositories/'+repo!.id+'/projects','PUT',{projectIds:[f.main.id]}),200);
  await accept('create',branch);
  assert.ok((await inventory()).some(item=>item.external_id===branch.ref));
  await accept('create',{...branch,ref:'v1.0.0',ref_type:'tag'},'ignored');
  await accept('push',{...push,ref:'refs/tags/v1.0.0'},'ignored');
  await accept('delete',branch);
  assert.ok(!(await inventory()).some(item=>item.external_id===branch.ref));

  const current = async () => (await inventory()).filter(item=>item.kind==='request')[0];
  await accept('pull_request',pullWebhook);
  assert.deepEqual(await current(),{
    kind:'request',external_id:String(pull.id),title:pull.title,status:'open',author:'example_fixture',
    happened_at:new Date(pull.updated_at),reviewers:['example_reviewer','Review Team'],
  });
  const linked = await f.db.pool.query(
    `SELECT link.issue_id FROM vcs_issue_links link JOIN vcs_items item ON item.id=link.item_id WHERE item.kind='request'`,
  );
  assert.deepEqual(linked.rows,[{issue_id:issue.id}]);
  await accept('pull_request',{...pullWebhook,action:'converted_to_draft',pull_request:{...pullWebhook.pull_request,draft:true,body:null,updated_at:'2011-01-26T19:03:12Z'}});
  assert.equal((await current())?.status,'draft');
  await accept('pull_request',{...pullWebhook,action:'closed',pull_request:{...pullWebhook.pull_request,state:'closed',updated_at:'2011-01-26T19:04:12Z'}});
  assert.equal((await current())?.status,'closed');
  await accept('pull_request',{...pullWebhook,action:'closed',pull_request:{
    ...pullWebhook.pull_request,state:'closed',merged:true,merged_at:'2011-01-26T19:05:12Z',updated_at:'2011-01-26T19:05:12Z',
  }});
  assert.equal((await current())?.status,'merged');
});

test('GitHub REST follows Link pagination and uses account-verified sender email ('+githubRestDocs+')', async t => {
  const adapter = adapterFor('github');
  assert.ok(adapter,'GitHub REST adapter is registered');
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1/32';
  t.after(() => { if (previous===undefined) delete process.env.OUTBOUND_ALLOWLIST; else process.env.OUTBOUND_ALLOWLIST = previous; });
  const base = '/api/v3';
  const reposPath = base+'/user/repos';
  const branchesPath = base+'/repos/example_fixture/Inventory-Demo/branches';
  const pullsPath = base+'/repos/example_fixture/Inventory-Demo/pulls';
  const resetAt = (Math.floor(Date.now()/1000)+120)*1000;
  const calls: {path:string; query:URLSearchParams; auth:string|undefined; accept:string|undefined}[] = [];
  const server = createServer((request,reply) => {
    const url = new URL(request.url!, 'http://'+request.headers.host);
    calls.push({path:url.pathname,query:new URLSearchParams(url.search),auth:request.headers.authorization,accept:request.headers.accept});
    const next = url.searchParams.has('page');
    let data:unknown;
    if (url.pathname===base+'/secondary') {
      reply.writeHead(403).end(JSON.stringify({message:'You have exceeded a secondary rate limit.'}));
      return;
    }
    if (url.pathname===base+'/limited') {
      reply.writeHead(429,{'Retry-After':'3'}).end('{}');
      return;
    }
    if (url.pathname===base+'/exhausted') {
      reply.setHeader('X-RateLimit-Remaining','0');
      reply.setHeader('X-RateLimit-Reset', String(resetAt/1000));
      data = {};
    }
    else if (url.pathname===base+'/user') data = sender;
    else if (url.pathname===base+'/user/emails') data = [
      {email:'victim@example.test',primary:false,verified:false,visibility:null},
      {email:'maintainer@example.test',primary:true,verified:true,visibility:'private'},
    ];
    else if (url.pathname===reposPath) data = next ? [{...repository,id:9999002,name:'Dispatch-Demo',
      full_name:'example_fixture/Dispatch-Demo',html_url:'https://github.com/example_fixture/Dispatch-Demo',description:null}] : [repository];
    else if (url.pathname===branchesPath) data = [{name:next ? 'new-topic' : 'master',commit:{sha,url:'https://api.github.com/commits/'+sha},protected:false}];
    else if (url.pathname===pullsPath) data = next
      ? [{...pull,state:'closed',requested_reviewers:[null],requested_teams:[],body:null,head:{...pull.head,repo:null},
        closed_at:'2011-01-26T19:03:12Z',merged_at:'2011-01-26T19:03:12Z'}]
      : [pull];
    else { reply.writeHead(404).end('{}'); return; }

    if (!next && [reposPath,branchesPath,pullsPath].includes(url.pathname)) {
      url.searchParams.set('page','2');
      reply.setHeader('Link', '<'+url.href+'>; rel="next", <'+url.href+'>; rel="last"');
    }
    reply.setHeader('content-type','application/json');
    reply.end(JSON.stringify(data));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    const closed = once(server,'close');
    server.closeAllConnections();
    server.close();
    await closed;
  });
  const {port} = server.address() as {port:number};
  const client = () => createProviderApi(new OutboundClient(),'http://127.0.0.1:'+port+base,adapter,'local-api-token',new AbortController().signal);
  const api = client();
  await adapter.check(api);
  async function collect<T>(pages:AsyncIterable<T[]>) {
    const result:T[] = [];
    for await (const page of pages) result.push(...page);
    return result;
  }
  const list = await collect(adapter.repositories(api));
  assert.deepEqual(list,[
    {externalId:'9999001',name:'Inventory-Demo',path:'example_fixture/Inventory-Demo',url:repository.html_url},
    {externalId:'9999002',name:'Dispatch-Demo',path:'example_fixture/Dispatch-Demo',url:'https://github.com/example_fixture/Dispatch-Demo'},
  ]);
  assert.deepEqual(await collect(adapter.branches(api,list[0]!)),[
    {kind:'branch',name:'master',url:repository.html_url+'/tree/master',deleted:false},
    {kind:'branch',name:'new-topic',url:repository.html_url+'/tree/new-topic',deleted:false},
  ]);
  const requests = await collect(adapter.requests(api,list[0]!));
  assert.deepEqual(requests,[
    {kind:'request',externalId:'1',title:pull.title,url:pull.html_url,description:pull.body,sourceBranch:'new-topic',
      author:'example_fixture',reviewers:['example_reviewer','Review Team'],status:'open',updatedAt:pull.updated_at},
    {kind:'request',externalId:'1',title:pull.title,url:pull.html_url,description:null,sourceBranch:'new-topic',
      author:'example_fixture',reviewers:[],status:'merged',updatedAt:pull.updated_at},
  ]);
  for (const path of [reposPath,branchesPath,pullsPath]) {
    const requested = calls.filter(call=>call.path===path);
    assert.deepEqual(requested.map(call=>call.query.get('page')),[null,'2']);
    assert.ok(requested.every(call=>call.query.get('per_page')===(path===pullsPath ? '20' : '100')));
  }
  assert.ok(calls.filter(call=>call.path===pullsPath).every(call=>call.query.get('state')==='all'));
  const pusher = {id:'1',login:'example_fixture',email:'victim@example.test'};
  assert.equal(await adapter.pusherEmail!(api,pusher),'maintainer@example.test');
  assert.equal(await adapter.pusherEmail!(api,{...pusher,id:'2',email:'maintainer@example.test'}),null);
  assert.equal(calls.filter(call=>call.path===base+'/user/emails').length,1);
  assert.ok(calls.every(call=>call.auth==='Bearer local-api-token' && call.accept==='application/vnd.github+json'));
  const rateFailure = (expected:(retry:RetryAt) => boolean) => (error:unknown) =>
    error instanceof ProviderFailure && error.code==='VCS_RATE_LIMIT' && error.retry && !!error.retryAt && expected(error.retryAt);
  await assert.rejects(api.get('/limited'),rateFailure(retry => retry.afterMs===3000 && !retry.notBefore));
  await assert.rejects(api.get('/secondary'),rateFailure(retry => retry.afterMs===60000 && !retry.notBefore));
  const exhausted = client();
  await exhausted.get('/exhausted');
  const count = calls.length;
  await assert.rejects(exhausted.get('/user'),rateFailure(retry => retry.notBefore?.getTime()===resetAt));
  assert.equal(calls.length,count);

});

test('GitHub webhooks preserve Git author separately from the delivery sender ('+githubWebhookDocs+'#push)', () => {
  const adapter = adapterFor('github');
  assert.ok(adapter);
  const delivery = adapter.parse({'x-github-event':'push'},pushWithSeparateAuthor);
  const author = pushWithSeparateAuthor.commits[0]!.author;
  assert.notEqual(author.username,pushWithSeparateAuthor.sender.login);
  assert.match(author.email,/@example[.]test$/);
  assert.deepEqual(delivery?.pusher,{
    id:String(pushWithSeparateAuthor.sender.id),
    login:pushWithSeparateAuthor.sender.login,
    email:pushWithSeparateAuthor.pusher.email,
  });
  const value = pushWithSeparateAuthor.commits[0]!;
  assert.deepEqual(delivery?.items[1],{
    kind:'commit',sha:value.id,message:value.message,url:value.url,author:author.name,
    authorEmail:author.email,authorId:author.username,at:value.timestamp,branch:'master',
  });
  const opened = adapter.parse({'x-github-event':'pull_request'},openedRequest)?.items[0];
  const closed = adapter.parse({'x-github-event':'pull_request'},closedRequest)?.items[0];
  assert.equal(opened?.kind,'request');
  assert.equal(closed?.kind,'request');
  assert.equal(opened?.kind==='request' && opened.status,'open');
  assert.equal(closed?.kind==='request' && closed.status,'closed');
  assert.deepEqual(closed?.kind==='request' && closed.reviewers,['example_reviewer']);
});

test('GitHub HMAC verification uses the exact raw body', () => {
  const adapter = adapterFor('github');
  assert.ok(adapter);
  const body = Buffer.from('{"action":"opened"}');
  const secret = 'fixture-webhook-secret';
  const headers = {'x-hub-signature-256':'sha256='+createHmac('sha256',secret).update(body).digest('hex')};
  assert.equal(adapter.verify(headers,body,secret),true);
  assert.equal(adapter.verify(headers,Buffer.concat([body,Buffer.from('\n')]),secret),false);
});
