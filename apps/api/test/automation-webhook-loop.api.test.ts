import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:https';
import type {RequestListener} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {getCACertificates,setDefaultCACertificates} from 'node:tls';
import type {AutomationRule,AutomationRun} from '@taskcup/shared';
import {AutomationWorker} from '../src/modules/automation/worker';
import {SecretStore} from '../src/modules/secrets';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,rejected,response} from './issues-fixture';

const chainHeader='X-Taskcup-Automation-Chain';
const webhookHeader='X-Automation-Webhook-Token';
type Fixture=Awaited<ReturnType<typeof issueFixture>>;

async function httpsFixture(t:TestContext,listen:RequestListener) {
  withWebhookEnv(t);
  const path=await mkdtemp(join(tmpdir(),'taskcup-webhook-ca-'));
  const key=join(path,'key.pem'),cert=join(path,'cert.pem');
  t.after(()=>rm(path,{recursive:true,force:true}));
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=Taskcup automation test','-addext','subjectAltName=IP:127.0.0.1',
    '-keyout',key,'-out',cert],{stdio:'ignore'});
  const certificate=readFileSync(cert,'utf8');
  const previous=getCACertificates();
  setDefaultCACertificates([...previous,certificate]);
  const server=createServer({key:readFileSync(key),cert:certificate},listen);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    setDefaultCACertificates(previous);
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return 'https://127.0.0.1:'+address.port;
}

async function webhookRule(f:Fixture,url:string) {
  const path='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,path,'POST',{
    name:'Передать заявки склада',allowRuleTrigger:true,trigger:{kind:'webhook',target:'none'},
    steps:[{kind:'extension',name:'automation.request',config:{method:'POST',url,body:'{}'}}],
  }),201);
  const secret=randomUUID();
  await response(await f.request(f.admin,path+'/'+rule.id+'/webhook-secret','POST',{secret}),204);
  const call=(body:unknown={},chain?:string,key:string=randomUUID())=>fetch(f.base+'/automation/webhook/'+rule.id,{
    method:'POST',headers:{'Content-Type':'application/json',[webhookHeader]:secret,
      'Idempotency-Key':key,...(chain===undefined?{}:{[chainHeader]:chain})},body:JSON.stringify(body),
  });
  return {rule,secret,call,credential:path+'/'+rule.id+'/outgoing-credentials/0'};
}

async function runs(f:Fixture,rule:AutomationRule) {
  return (await f.db.pool.query<{status:AutomationRun['status'];depth:number;code:string|null}>(
    'SELECT status,chain_depth AS depth,code FROM automation_runs WHERE rule_id=$1 ORDER BY created_at,id',[rule.id],
  )).rows;
}

test('rendered requests to the Taskcup webhook route are rejected before connecting to its HTTPS origin',async t=>{
  const f=await issueFixture(t);
  let hits=0;
  const origin=await httpsFixture(t,(req,res)=>{hits++;req.resume();res.writeHead(200).end('{}');});
  await f.db.pool.query("UPDATE admin_site_settings SET settings=jsonb_set(settings,'{baseUrl}',to_jsonb($1::text))",[origin]);
  const {rule,call}=await webhookRule(f,origin+'/api/{{webhookData.path}}');
  await response(await call({path:'%61utomation/webhook/'+rule.id}),202);
  const run=await until(async()=>(await runs(f,rule)).find(row=>row.status!=='queued'),'run never finished');
  assert.deepEqual({status:run.status,hits}, {status:'failed',hits:0});
});

test('the outgoing webhook token and chain proof headers are reserved even for stored credentials',async t=>{
  const f=await issueFixture(t);
  let hits=0;
  const origin=await httpsFixture(t,(req,res)=>{hits++;req.resume();res.writeHead(200).end('{}');});
  const {rule,call,credential,secret}=await webhookRule(f,origin+'/relay');
  const {version}=(await f.db.pool.query<{version:number}>('SELECT version FROM automation_rules WHERE id=$1',[rule.id])).rows[0]!;
  for(const header of ['x-AuToMaTiOn-WeBhOoK-tOkEn',chainHeader])
    await rejected(await f.request(f.admin,credential,'PUT',{version,secret,header}),400,'INVALID_INPUT');
  await f.db.transaction(async ({client})=>{
    const {rows:[row]}=await client.query<{revision:string}>(
      'INSERT INTO automation_outgoing_credentials(rule_id,step,rule_version) VALUES($1,0,$2) RETURNING revision',[rule.id,version],
    );
    await f.app.get(SecretStore).put(client,{namespace:'automation.outgoing.credential',reference:row!.revision},
      JSON.stringify({secret,header:'x-automation-webhook-token'}));
  });
  await response(await call(),202);
  const run=await until(async()=>(await runs(f,rule)).find(row=>row.status!=='queued'),'legacy credential run never finished');
  assert.deepEqual({status:run.status,hits},{status:'failed',hits:0});
});

test('a local HTTPS relay preserves authenticated webhook chain depth across calls and stops after ten',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const receipts:{proof:string|undefined;status:number}[]=[];
  let call:(body?:unknown,chain?:string,key?:string)=>Promise<Response>;
  let received=0;
  const origin=await httpsFixture(t,(req,res)=>{
    req.resume();
    if (++received>2) return res.writeHead(200).end('{}');
    const raw=req.headers[chainHeader.toLowerCase()];
    const proof=typeof raw==='string'?raw:undefined;
    const idempotency=req.headers['idempotency-key'];
    void call({warehouse:'Север'},proof,typeof idempotency==='string'?idempotency:undefined).then(async result=>{
      receipts.push({proof,status:result.status});
      await result.body?.cancel();
      res.writeHead(200).end('{}');
    }).catch(()=>res.writeHead(502).end());
  });
  const setup=await webhookRule(f,origin+'/relay');
  call=setup.call;
  await response(await call(),202);
  // Put a genuine queued webhook run near the end of a long chain.
  await f.db.pool.query('UPDATE automation_runs SET chain_depth=9 WHERE rule_id=$1',[setup.rule.id]);
  const {proof}=await until(async()=>{
    await worker.tick();
    return receipts[0];
  },'HTTPS relay did not receive an outgoing request');
  assert.ok(proof,'Automation did not send its chain proof to the HTTPS relay');
  await until(async()=>{
    await worker.tick();
    const rows=await runs(f,setup.rule);
    return rows.length===3 && rows.every(row=>row.status!=='queued')?rows:undefined;
  },'webhook chain did not settle');
  assert.deepEqual(await runs(f,setup.rule),[
    {status:'success',depth:9,code:null},
    {status:'success',depth:10,code:null},
    {status:'limited',depth:10,code:'AUTOMATION_CHAIN_LIMIT'},
  ]);
  assert.equal(received,2);
  assert.deepEqual(receipts.map(({status})=>status),[202,202]);
  await rejected(await call({},proof.replace(/^1\.9\./,'1.0.')),400,'INVALID_INPUT');
  await rejected(await call({},'lower-depth-than-signed'),400,'INVALID_INPUT');
  assert.equal((await runs(f,setup.rule)).length,3);
});
