import {OutboundClient} from '../src/core/outbound';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { adapterFor } from '../src/modules/vcs/provider';
import { createProviderApi, ProviderFailure } from '../src/modules/vcs/provider-api';
import { issueFixture, rejected, response } from './issues-fixture';
import {
  apiDocs, author, branchCreated, branchDeleted, commit, eventDocs, pullDeclined, pullMerged, pullOpened,
  pullRequest, push, ref, repository, tagCreated, webhookDocs,
} from './fixtures/vcs/bitbucket';

test(`Bitbucket validates signed pushes, separates distinct requests on one hook and reconciles branch and PR states (${eventDocs})`,async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const webhookSecret = 'bitbucket-test-webhook-secret';
  const {id} = await response<{id:string}>(await f.request(f.admin,'/vcs/connections','POST',{
    name:'Поставка через Bitbucket',provider:'bitbucket',publicUrl:'https://bitbucket.org',baseUrl:'http://127.0.0.1:9',
    apiToken:'local-bitbucket-access-token',webhookSecret,
  }),201);
  const hookId = '{'+randomUUID()+'}';
  function deliver(event:string, input:unknown, signature?:string, key:string|null = '{'+randomUUID()+'}') {
    const body = JSON.stringify(input);
    return {key,request:fetch(f.base+'/vcs/hooks/'+id,{
      method:'POST',body,headers:{
        'content-type':'application/json','x-event-key':event,'x-hook-uuid':hookId,
        ...(key===null ? {} : {'x-request-uuid':key}),
        'x-hub-signature':signature ?? 'sha256='+createHmac('sha256',webhookSecret).update(body).digest('hex'),
      },
    })};
  }
  await rejected(await deliver('repo:push',push,'sha256=invalid').request,401,'VCS_SIGNATURE');
  await rejected(await deliver('repo:push',push,undefined,null).request,400,'INVALID_INPUT');
  const original = deliver('repo:push',branchCreated);
  await response(await original.request,202);
  await rejected(await deliver('repo:push',branchCreated,undefined,original.key).request,409,'VCS_DUPLICATE');
  await settled(original.key!,'processed');
  assert.deepEqual(await items(),[{kind:'branch',status:null,deleted:false},{kind:'commit',status:null,deleted:false}]);
  for (const [event,body,status] of [
    ['pullrequest:created',pullOpened,'open'],
    ['pullrequest:updated',{...pullOpened,pullrequest:{...pullOpened.pullrequest,draft:true}},'draft'],
    ['pullrequest:fulfilled',pullMerged,'merged'],
    ['pullrequest:rejected',pullDeclined,'declined'],
  ] as const) {
    const request = deliver(event,body);
    await response(await request.request,202);
    await settled(request.key!,'processed');
    assert.deepEqual((await items()).filter(item => item.kind==='request'),[{kind:'request',status,deleted:false}]);
  }
  const tag = deliver('repo:push',tagCreated);
  await response(await tag.request,202);
  await settled(tag.key!,'ignored');
  const deletion = deliver('repo:push',branchDeleted);
  await response(await deletion.request,202);
  await settled(deletion.key!,'processed');
  assert.deepEqual((await items()).filter(item => item.kind==='branch' && !item.deleted),[]);

  async function items() {
    return (await f.db.pool.query<{kind:string; status:string|null;deleted:boolean}>(
      'SELECT kind,status,deleted FROM vcs_items ORDER BY kind',
    )).rows;
  }
  async function settled(key:string, expected:string) {
    for (let attempt=0;attempt<100;attempt++) {
      const {rows:[row]} = await f.db.pool.query<{status:string;error:string|null}>(
        'SELECT status,error FROM vcs_deliveries WHERE connection_id=$1 AND delivery_key=$2',[id,key],
      );
      if (row?.status === expected) return;
      assert.equal(row?.error ?? null,null);
      await delay(30);
    }
    assert.fail('Bitbucket delivery did not settle');
  }
});

test(`Bitbucket HMAC verifies the exact delivered bytes and signature header (${webhookDocs})`,() => {
  const adapter = adapterFor('bitbucket');
  assert.ok(adapter);
  const headers = {'x-hub-signature':'sha256=0a1e39645ea09dc1134d0ee4ad6f8a23d402c73576aa54e01ee0eee38d1db020'};
  const secret = 'yard-webhook-key';
  const body = '{"gate":"south","open":true}';
  assert.equal(adapter.verify(headers,Buffer.from(body),secret),true);
  assert.equal(adapter.verify(headers,Buffer.from(body+'\n'),secret),false);
  assert.equal(adapter.verify({'x-hub-signature-256':headers['x-hub-signature']},Buffer.from(body),secret),false);
});

test(`Bitbucket follows workspace, repository, branch, PR and verified email pages through the outbound client (${apiDocs})`,async t => {
  const adapter = adapterFor('bitbucket');
  assert.ok(adapter);
  const recorded:{url:URL;authorization:string|undefined}[] = [];
  const previousAllowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previousAllowlist===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previousAllowlist;
  });
  const workspace = {
    type:'workspace_access',administrator:true,
    workspace:{type:'workspace_base',slug:'yard-logistics',uuid:'{00000000-0000-4000-8000-000000000003}'},
  };
  const otherRepo = {...repository,uuid:'{ebc03982-bd05-4a51-9b04-b7eec3213496}',full_name:'yard-logistics/other'};
  const repoPath = '/2.0/repositories/yard-logistics/dispatch-board';
  let base:string;
  const server = createServer((req,res) => {
    const url = new URL(req.url ?? '/',base);
    recorded.push({url,authorization:req.headers.authorization});
    const cursor = url.searchParams.get('cursor');
    const page = (values:unknown[], next?:string) => ({
      pagelen:10,values, ...(next ? {next:base+url.pathname+'?cursor='+next} : {}),
    });
    const options:Record<string,() => unknown> = {
      '/2.0/user/workspaces':() => cursor ? page([]) : page([workspace],'second-workspace-page'),
      '/2.0/repositories/yard-logistics':() => cursor ? page([otherRepo]) : page([repository],'second-repository-page'),
      [repoPath+'/refs/branches']:() => cursor ? page([{...ref,name:'feature/SHIP-2',target:null}]) : page([ref],'next-ref'),
      [repoPath+'/pullrequests']:() => cursor ? page([{...pullRequest,id:42,state:'MERGED'}]) : page([pullRequest],'next-pr'),
      '/2.0/user':() => author,
      '/2.0/user/emails':() => cursor
        ? page([{type:'email',email:'Author@example.test',is_confirmed:true,is_primary:true}])
        : page([{type:'email',email:'other@example.test',is_confirmed:false,is_primary:true}],'next-email'),
      '/limit':() => {
        res.statusCode = 429;
        res.setHeader('Retry-After','9');
        return {type:'error',error:{message:'sensitive provider response omitted'}};
      },
    };
    const send = options[url.pathname];
    if (!send) res.statusCode = 404;
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(send?.() ?? {type:'error'}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address!=='string');
  base = 'http://127.0.0.1:'+address.port;

  const api = createProviderApi(new OutboundClient(),base,adapter,'access-token',new AbortController().signal);
  const collect = async <T>(pages:AsyncIterable<T[]>) => {
    const values:T[] = [];
    for await (const page of pages) values.push(...page);
    return values;
  };
  await adapter.check(api);
  const [repo, secondRepo] = await collect(adapter.repositories(api));
  assert.deepEqual(repo,{
    externalId:repository.uuid,name:repository.name,path:repository.full_name,url:repository.links.html.href,
  });
  assert.equal(secondRepo?.externalId,otherRepo.uuid);
  assert.ok(repo);
  const branches = await collect(adapter.branches(api,repo));
  assert.deepEqual(branches.map(({name,at}) => [name,at]),[[ref.name,commit.date],['feature/SHIP-2',null]]);
  const requests = await collect(adapter.requests(api,repo));
  assert.deepEqual(requests.map(({externalId,status,reviewers,description,updatedAt}) =>
    [externalId,status,reviewers,description,updatedAt]),[
    ['37','open',['Ева Савина'],null,pullRequest.updated_on],
    ['42','merged',['Ева Савина'],null,pullRequest.updated_on],
  ]);
  const initialPRs = recorded.find(({url}) => url.pathname===repoPath+'/pullrequests' && !url.searchParams.has('cursor'))?.url;
  assert.deepEqual(initialPRs?.searchParams.getAll('state'),['OPEN','MERGED','DECLINED','SUPERSEDED']);
  assert.equal(initialPRs?.searchParams.get('fields'),'+values.reviewers');
  assert.equal(recorded.find(({url}) => url.pathname==='/2.0/repositories/yard-logistics')?.url.searchParams.get('role'),'member');
  assert.ok(adapter.pusherEmail);
  const pusher = {id:author.uuid,login:author.nickname,email:'untrusted@example.test'};
  assert.equal(await adapter.pusherEmail(api,pusher),'author@example.test');
  const before = recorded.filter(({url}) => url.pathname==='/2.0/user/emails').length;
  assert.equal(await adapter.pusherEmail(api,{...pusher,id:workspace.workspace.uuid}),null);
  assert.equal(recorded.filter(({url}) => url.pathname==='/2.0/user/emails').length,before);
  assert.ok(recorded.every(({authorization}) => authorization==='Bearer access-token'));

  const basic = 'author@example.test:local-token';
  await adapter.check(createProviderApi(new OutboundClient(),base,adapter,basic,new AbortController().signal));
  assert.equal(recorded.at(-1)?.authorization,'Basic '+Buffer.from(basic).toString('base64'));
  await assert.rejects(api.get('/limit'),(error:unknown) =>
    error instanceof ProviderFailure && error.code==='VCS_RATE_LIMIT' &&
    error.retry && (error.retryAt?.afterMs ?? 0) >= 9000,
  );
});
