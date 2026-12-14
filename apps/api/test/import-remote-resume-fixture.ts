import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import type {TestContext} from 'node:test';
import {importJobSchema,importProjectFields,type ImportJob} from '@taskcup/shared';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function waitFor(f:Fixture,user:IssueTestUser,url:string,predicate:(job:ImportJob)=>boolean) {
  let last:ImportJob|undefined;
  for (const until=Date.now()+240_000;Date.now()<until;) {
    last=importJobSchema.parse(await response(await f.request(user,url),200));
    if (predicate(last)) return last;
    assert.notEqual(last.state,'failed',JSON.stringify(last));
    await sleep(100);
  }
  assert.fail('Import did not reach expected state: '+JSON.stringify(last));
}

async function remotePreview(t:TestContext,pages:number,budget:number,comments:boolean,announceQuota=false) {
  const previous=process.env.OUTBOUND_ALLOWLIST;
  const environment=process.env.NODE_ENV;
  process.env.OUTBOUND_ALLOWLIST='127.0.0.1';
  process.env.NODE_ENV='test';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST=previous;
    if (environment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV=environment;
  });
  const f=await issueFixture(t);
  const token='local-fake-'+randomUUID();
  const hits=new Map<string,number>();
  const path='/repos/example_fixture/Inventory-Demo/issues';
  let used=0, throttled=0, windows=0, unavailable=false, resets=0;
  let nestedQuota=0;
  const server=createServer((req,res) => {
    const request=new URL(req.url!,'http://127.0.0.1');
    const page=Number(request.searchParams.get('page'));
    const key=request.pathname+':'+page;
    res.setHeader('content-type','application/json');
    if (req.headers.authorization !== 'Bearer '+token) {
      res.statusCode=401;
      return res.end('{"message":"Bad credentials"}');
    }
    if (Date.now()>=resets) {
      windows++;
      used=0;
      resets=Date.now()+(comments && windows>1 ? 1000 : 3000);
    }
    const allowance=comments && windows>1 ? 100 : budget;
    if (used===allowance) {
      throttled++;
      res.statusCode=comments ? 429 : 403;
      if (comments) res.setHeader('retry-after','1');
      res.setHeader('x-ratelimit-remaining','0');
      res.setHeader('x-ratelimit-reset',String(Math.ceil(resets/1000)));
      return res.end('{"message":"API rate limit exceeded"}');
    }
    used++;
    if (announceQuota) {
      res.setHeader('x-ratelimit-remaining',String(allowance-used));
      res.setHeader('x-ratelimit-reset',String(Math.ceil(resets/1000)));
    }
    if (comments && request.pathname===path+'/1/comments' && page===2 && nestedQuota<6) {
      nestedQuota++;
      throttled++;
      res.statusCode=429;
      res.setHeader('retry-after','1');
      return res.end('{"message":"Secondary rate limit"}');
    }
    if (comments && request.pathname===path && page===4 && !unavailable) {
      unavailable=true;
      res.statusCode=503;
      return res.end('{"message":"Temporary outage"}');
    }
    hits.set(key,(hits.get(key) ?? 0)+1);
    if (request.pathname===path) {
      if (page<pages) res.setHeader('link',`<https://api.github.com${path}?page=${page+1}>; rel="next"`);
      return res.end(JSON.stringify(Array.from({length:50},(_,i) => {
        const number=(page-1)*50+i+1;
        return {id:number,number,title:'Маршрут '+number,body:null,state:'open',locked:false,user:null,
          assignee:null,labels:[],milestone:null,comments:comments ? number===1 ? 2 : 1 : 0};
      })));
    }
    const number=Number(request.pathname.slice(path.length+1).split('/')[0]);
    if (number===1 && page===1) res.setHeader('link',`<https://api.github.com${path}/1/comments?page=2>; rel="next"`);
    return res.end(JSON.stringify([{id:number*2+page,body:'Доставлено '+number,created_at:'2011-04-14T16:00:49Z',user:null}]));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base=`/projects/${f.main.id}/imports`;
  const baseUrl='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const connection=await response<{id:string}>(await f.request(f.member,base+'/connections','POST',{provider:'github',baseUrl,token}),201);
  const job=importJobSchema.parse(await response(await f.request(f.member,base+'/jobs/remote','POST',{
    connectionId:connection.id,sourceId:'example_fixture/Inventory-Demo',options:{format:'json',mode:'preview',mapping:{
      version:1,delimiter:',',columns:[{index:0,header:'title',field:'title'},
        {index:importProjectFields.indexOf('comments'),header:'comments',field:'comments'}],
    }},
  }),202));
  const url=base+'/jobs/'+job.id;
  const ready=await waitFor(f,f.member,url,j=>j.state==='ready');
  assert.equal(ready.report?.valid,pages*50);
  assert.equal(hits.size,pages+(comments ? pages*50+1 : 0));
  assert.ok([...hits.values()].every(count=>count===1),JSON.stringify([...hits].filter(([,n])=>n!==1).slice(0,20)));
  assert.ok(windows>=2);
  if (announceQuota) assert.equal(throttled,0);
  else assert.ok(throttled>0);
  if (comments) {
    assert.equal(nestedQuota,6);
    assert.ok(unavailable);
  }
  return {f,url,job};
}

export {waitFor, remotePreview};
