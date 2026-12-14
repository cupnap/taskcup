import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import {networkAllowed,invalidateNetworkPolicy} from '../src/core/data-policy';
import {issueFixture} from './issues-fixture';
import {withWebhookEnv} from './fixtures/webhooks';

// Measure the time added on the server's request path. Client scheduling and HTTP transport
// affect both endpoints and are outside the middleware budget.
test('IP policy adds less than 1 ms at request p95',async t=>{
  withWebhookEnv(t,{TRUSTED_PROXY_HOST:'localhost',IP_ALLOWLIST_BYPASS:'0'});
  const f=await issueFixture(t);
  const server=createServer((req,res)=>{
    const start=performance.now();
    void (async ()=>{
      const allowed=req.url==='/baseline' || await networkAllowed(f.db.pool,req);
      res.setHeader('server-timing','admission;dur='+(performance.now()-start));
      res.writeHead(allowed?204:403).end();
    })().catch(()=>res.writeHead(500).end());
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const url='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const sample=async (path:string)=>{
    const reply=await fetch(url+path,{headers:{'x-forwarded-for':'::ffff:c000:0207'}});
    assert.equal(reply.status,204);
    return Number(reply.headers.get('server-timing')!.split('=')[1]);
  };
  const p95=(times:number[])=>times.sort((a,b)=>a-b)[Math.ceil(times.length*0.95)-1]!;
  for (const list of [[],['192.0.2.0/24','2001:db8::/32']]) {
    const {rows:[row]}=await f.db.pool.query('UPDATE policy_settings SET version=version+1,ip_allowlist=$1 RETURNING version',[list]);
    invalidateNetworkPolicy(f.db.pool,row.version);
    for(let run=1;run<=3;run++){
      const baseline:number[]=[],checked:number[]=[];
      for(let i=0;i<210;i++){
        const a=await sample('/baseline'),b=await sample('/policy');
        if(i>=10){baseline.push(a);checked.push(b);}
      }
      const delta=p95(checked)-p95(baseline);
      t.diagnostic(`networks=${list.length} run=${run} middleware p95 delta=${delta.toFixed(4)} ms`);
      assert.ok(delta<1,'IP admission overhead '+delta+' ms');
    }
  }
});
