import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {test,type TestContext} from 'node:test';
import {importJobSchema,type ImportProvider} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Stub = (req:IncomingMessage,res:ServerResponse,url:URL) => Promise<unknown>|unknown;

async function serve(t:TestContext,handler:Stub) {
  const server = createServer((req,res) => {
    res.setHeader('content-type','application/json');
    Promise.resolve(handler(req,res,new URL(req.url!,'http://127.0.0.1'))).catch(error => {
      t.diagnostic(String(error)); res.statusCode = 500; res.end('{}');
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
}

function local(t:TestContext) {
  const prior = process.env.OUTBOUND_ALLOWLIST;
  const nodeEnv = process.env.NODE_ENV;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  process.env.NODE_ENV = 'test';
  t.after(() => {
    if (prior === undefined) delete process.env.OUTBOUND_ALLOWLIST; else process.env.OUTBOUND_ALLOWLIST = prior;
    if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
  });
}

const token = 'import-pagination-test-credential';
const title = (id:number) => 'Накладная № '+id+' / пересчёт остатков '+(id%27);
const stamp = (seconds:number) => new Date(Date.UTC(2025,6,1)+seconds*1000).toISOString().replace('.000Z','Z');

async function importRemote(f:Fixture,provider:ImportProvider,baseUrl:string,sourceId:string) {
  const route = '/projects/'+f.main.id+'/imports';
  const {id:connectionId} = await response<{id:string}>(await f.request(f.admin,route+'/connections','POST',{
    provider,baseUrl,token,...(provider==='trac' ? {account:'review'} : {}),
  }),201);
  const job = importJobSchema.parse(await response(await f.request(f.admin,route+'/jobs/remote','POST',{
    connectionId,sourceId,options:{format:'json',mode:'preview'},
  }),202));
  const url = route+'/jobs/'+job.id;
  for (const until=Date.now()+240_000;Date.now()<until;) {
    const result = importJobSchema.parse(await response(await f.request(f.admin,url),200));
    if (result.state === 'ready') {
      const {rows} = await f.db.pool.query<{title:string}>(
        "SELECT value->'issue'->>'title' AS title FROM import_job_rows WHERE job_id=$1 AND value->>'kind'='issue'",[job.id]);
      return {job:result,titles:rows.map(row => row.title)};
    }
    assert.ok(!['failed','cancelled'].includes(result.state),JSON.stringify(result));
    await sleep(120);
  }
  assert.fail('The import did not settle');
}

const role = (id:number,name:string) => ({id,name});
const tracks = ['redmine','trac','mantis','clickup','pivotal','bugzilla'] as const;
function trackerSource(provider:typeof tracks[number],ids:number[],pages:string[]):Stub {
  const changeAfter = 2;
  let visible = [...ids];
  const pagesOf = (start:number,size:number,key:string) => {
    const current = visible;
    pages.push(key);
    if (pages.length === changeAfter) visible = current.filter(id => id !== ids[7]);
    return {selected:current.slice(start,start+size),total:current.length};
  };
  const redmineRow = (id:number) => ({id,subject:title(id),description:id%3 ? 'Сверка на складе' : '',spent_hours:0,
    project:role(73,'Документы'),tracker:role(3,'Task'),status:role(1,'Новая'),attachments:[],relations:[],journals:[]});
  const respond = (res:ServerResponse,data:unknown) => res.end(JSON.stringify(data));
  return async (req,res,url) => {
    const q = url.searchParams;
    const offset = Number(q.get('offset') ?? 0);
    const page = Number(q.get('page') ?? 1);
    const size = Number(q.get('limit') ?? q.get('page_size') ?? 50);
    const path = url.pathname;
    if (provider === 'redmine') {
      assert.equal(req.headers['x-redmine-api-key'],token);
      if (path === '/issues.json') {
        const {selected,total} = pagesOf(offset,size,q.toString());
        return respond(res,{issues:selected.map(redmineRow),total_count:total,offset,limit:size});
      }
      const detail = path.match(/^\/issues\/(\d+)\.json$/);
      if (detail) return respond(res,{issue:redmineRow(Number(detail[1]))});
    }
    if (provider === 'mantis' && path === '/api/rest/issues/') {
      assert.equal(req.headers.authorization,token);
      const {selected,total} = pagesOf((page-1)*size,size,q.toString());
      return respond(res,{issues:selected.map(id => ({id,summary:title(id),description:'Сверка',status:role(10,'new'),notes:[],attachments:[]})),total_count:total});
    }
    if (provider === 'clickup') {
      assert.equal(req.headers.authorization,'Bearer '+token);
      if (path === '/api/v2/list/73/task') {
        const {selected,total} = pagesOf(page*100,100,q.toString());
        return respond(res,{tasks:selected.map(id => ({id:'86c'+id,name:title(id),description:'Доставка',
          status:{status:'open',type:'open'},list:{id:'73'},due_date:null,attachments:[],tags:[],assignees:[]})),last_page:(page+1)*100>=total});
      }
      if (/^\/api\/v2\/task\/86c\d+\/comment$/.test(path)) return respond(res,{comments:[]});
    }
    if (provider === 'pivotal') {
      assert.equal(req.headers['x-trackertoken'],token);
      if (path === '/services/v5/projects/73/stories') {
        const {selected,total} = pagesOf(offset,size,q.toString());
        res.setHeader('x-tracker-pagination-total',total);
        return respond(res,selected.map(id => ({id,name:title(id),description:'Склад',current_state:'unstarted',story_type:'feature',labels:[],owner_ids:[],estimate:-1})));
      }
      if (path.endsWith('/memberships') || path.endsWith('/comments')) return respond(res,[]);
    }
    if (provider === 'bugzilla') {
      assert.equal(req.headers['x-bugzilla-api-key'],token);
      if (path === '/rest/product') return respond(res,{products:[role(73,'Документы')]});
      if (path === '/rest/bug') {
        const after = Number(q.get('v1') ?? 0);
        const first = after ? visible.findIndex(id => id>after) : offset;
        const selected = pagesOf(first<0 ? visible.length : first,size,q.toString()).selected;
        return respond(res,{bugs:selected.map(id => ({id,summary:title(id),status:'CONFIRMED',keywords:[],depends_on:[],blocks:[]}))});
      }
      const nested = path.match(/^\/rest\/bug\/(\d+)\/(comment|attachment)$/);
      if (nested) return respond(res,{bugs:{[nested[1]!]:nested[2]==='comment' ? {comments:[]} : []}});
    }
    if (provider === 'trac' && path === '/login/rpc') {
      assert.equal(req.headers.authorization,'Basic '+Buffer.from('review:'+token).toString('base64'));
      let payload = '';
      for await (const chunk of req) payload += String(chunk);
      const rpc = JSON.parse(payload) as {id:number;method:string;params:[string|number]};
      let result:unknown;
      if (rpc.method === 'ticket.query') {
        const p = new URLSearchParams(String(rpc.params[0]));
        const max = Number(p.get('max'));
        result = pagesOf((Number(p.get('page'))-1)*max,max,p.toString()).selected;
      } else if (rpc.method === 'ticket.get') {
        const id = Number(rpc.params[0]);
        result = [id,{__jsonclass__:['datetime','2025-07-01T10:00:00']},{__jsonclass__:['datetime','2025-07-02T10:00:00']},
          {summary:title(id),description:'Сверить накладную',status:'new',type:'task',keywords:'склад, перевозка'}];
      } else if (rpc.method === 'ticket.changeLog') result = [];
      if (result !== undefined) return respond(res,{id:rpc.id,result,error:null});
    }
    res.statusCode = 404;
    respond(res,{message:path});
  };
}

for (const provider of tracks) test(provider+' preserves unread tasks when an already downloaded task is deleted',{timeout:300_000},async t => {
  local(t);
  const f = await issueFixture(t);
  const ids = Array.from({length:237},(_,i) => 4500+i*3+Math.floor(i/11));
  const pages:string[] = [];
  const providerSource = trackerSource(provider,ids,pages);
  let throttledVerification = false;
  const base = await serve(t,(req,res,url) => {
    if (provider === 'clickup' && url.pathname === '/api/v2/list/73/task' && url.searchParams.get('page') === '0' &&
        pages.length > 0 && !throttledVerification) {
      throttledVerification = true;
      res.statusCode = 429;
      res.setHeader('retry-after','1');
      return res.end('{"message":"Too many requests"}');
    }
    return providerSource(req,res,url);
  });
  const result = await importRemote(f,provider,base,provider==='trac' ? 'trac-instance' : '73');
  const missing = ids.filter(id => !result.titles.includes(title(id)));
  t.diagnostic(JSON.stringify({provider,state:result.job.state,valid:result.job.report?.valid,expected:ids.length,
    problemCount:result.job.report?.problemCount,missing,deleted:ids[7],pages}));
  assert.deepEqual(missing,[]);
  assert.equal(result.titles.length,ids.length);
  if (provider === 'clickup') assert.ok(throttledVerification,'Verification resumed from the saved checkpoint after a 429');
});

for (const strict of [true,false]) test('GitHub with '+(strict?'strict':'inclusive')+' since and same-second updates across a page boundary',{timeout:300_000},async t => {
  local(t);
  const f = await issueFixture(t);
  const ids = Array.from({length:235},(_,i) => i+1);
  const modified = (id:number) => stamp(id>=38 && id<=66 ? 38 : id);
  const queries:string[] = [];
  const base = await serve(t,(req,res,url) => {
    assert.equal(req.headers.authorization,'Bearer '+token);
    assert.equal(url.pathname,'/repos/example_fixture/Logistics/issues');
    const since = url.searchParams.get('since');
    const sorted = url.searchParams.get('direction')==='asc' ? ids : [...ids].reverse();
    const eligible = sorted.filter(id => !since || (strict ? modified(id)>since : modified(id)>=since));
    const page = Number(url.searchParams.get('page') ?? 1);
    const perPage = Number(url.searchParams.get('per_page') ?? 30);
    queries.push((since ?? '')+'|'+page);
    if (page*perPage<eligible.length) res.setHeader('link','<https://api.github.com/next>; rel="next"');
    res.end(JSON.stringify(eligible.slice((page-1)*perPage,page*perPage).map(id => ({
      id,node_id:'I_'+id,number:id,title:title(id),body:id%3 ? null : 'Сверка на складе',state:id%3 ? 'open' : 'closed',
      updated_at:modified(id),user:{login:'example_fixture',id:1},labels:[],comments:0,
    }))));
  });
  const result = await importRemote(f,'github',base,'example_fixture/Logistics');
  const missing = ids.filter(id => !result.titles.includes(title(id)));
  t.diagnostic(JSON.stringify({strict,valid:result.job.report?.valid,expected:ids.length,missing,queries}));
  assert.deepEqual(missing,[]);
  assert.equal(result.titles.length,ids.length);
});

test('Browsing sources preserves a provider rate limit and its retry delay',async t => {
  local(t);
  const f = await issueFixture(t);
  const baseUrl = await serve(t,(_req,res) => {
    res.statusCode = 429;
    res.setHeader('retry-after','1800');
    res.end('{"message":"API rate limit exceeded"}');
  });
  const route = '/projects/'+f.main.id+'/imports/connections';
  const {id} = await response<{id:string}>(await f.request(f.admin,route,'POST',{provider:'github',baseUrl,token}),201);
  const body = await response<{error:{code:string;details:{retryAfterSeconds:number}}}>(
    await f.request(f.admin,route+'/'+id+'/sources'),503);
  assert.equal(body.error.code,'IMPORT_PROVIDER_RATE_LIMIT');
  assert.equal(body.error.details.retryAfterSeconds,1800);
});

for (const [label,invalid] of [['an overlong ID','"example_fixture/'+'x'.repeat(5000)+'"'], ['a NUL in the ID','"fixture\\u0000owner/repo"'],
  ['an unpaired surrogate in the ID','"octo\\ud800/repo"'], ['no ID','null'], ['a number instead of an object','42']] as const) {
  test('Browsing sources skips a provider item with '+label+' and lists the others',async t => {
    local(t);
    const f = await issueFixture(t);
    const item = label.startsWith('a number') ? invalid : '{"full_name":'+invalid+'}';
    const baseUrl = await serve(t,(_req,res) => res.end('[{"full_name":"example_fixture/Dispatch-Demo"},'+item+',{"full_name":"example_fixture/Inventory-Demo"}]'));
    const route = '/projects/'+f.main.id+'/imports/connections';
    const {id} = await response<{id:string}>(await f.request(f.admin,route,'POST',{provider:'github',baseUrl,token}),201);
    const body = await response<{items:{id:string;name:string}[]}>(await f.request(f.admin,route+'/'+id+'/sources'),200);
    assert.deepEqual(body.items.map(source => [source.id,source.name]),
      [['example_fixture/Dispatch-Demo','example_fixture/Dispatch-Demo'],['example_fixture/Inventory-Demo','example_fixture/Inventory-Demo']]);
  });
}

test('Browsing sources reports a provider error when every item on the page is malformed',async t => {
  local(t);
  const f = await issueFixture(t);
  const baseUrl = await serve(t,(_req,res) => res.end('[{"name":"a"},{"full_name":null},{"full_name":"example_fixture/'+'x'.repeat(600)+'"}]'));
  const route = '/projects/'+f.main.id+'/imports/connections';
  const {id} = await response<{id:string}>(await f.request(f.admin,route,'POST',{provider:'github',baseUrl,token}),201);
  const body = await response<{error:{code:string}}>(await f.request(f.admin,route+'/'+id+'/sources'),424);
  assert.equal(body.error.code,'IMPORT_PROVIDER_RESPONSE');
});

test('Browsing Bugzilla products skips a malformed product ID and lists the others',async t => {
  local(t);
  const f = await issueFixture(t);
  const baseUrl = await serve(t,(_req,res,url) => {
    if (url.pathname.endsWith('/product_accessible')) return res.end('{"ids":[1,"x-1",2]}');
    if (url.pathname.endsWith('/product')) {
      const ids = (url.searchParams.get('ids') ?? '').split(',');
      return res.end(JSON.stringify({products:ids.map(id => ({id:Number(id),name:'Склад '+id}))}));
    }
    if (url.pathname.endsWith('/whoami')) return res.end('{"id":1,"name":"review@example.test","real_name":"Ревизор"}');
    res.statusCode = 404;
    res.end('{}');
  });
  const route = '/projects/'+f.main.id+'/imports/connections';
  const {id} = await response<{id:string}>(await f.request(f.admin,route,'POST',
    {provider:'bugzilla',baseUrl,token:'bugzilla-local-test-credential'}),201);
  const body = await response<{items:{id:string;name:string}[]}>(await f.request(f.admin,route+'/'+id+'/sources'),200);
  assert.deepEqual(body.items.map(source => [source.id,source.name]),[['1','Склад 1'],['2','Склад 2']]);
});
