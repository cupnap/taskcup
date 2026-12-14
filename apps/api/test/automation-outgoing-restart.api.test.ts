import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test from 'node:test';
import type {AutomationRule,Issue} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {AutomationOutgoing} from '../src/modules/automation/outgoing';
import {until} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

test('restart reclaims a replay-safe interrupted request with its original idempotency key',async t=>{
  const f=await issueFixture(t);
  const previous=process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST='127.0.0.1';
  const ids:string[]=[];
  const remote=createServer((req,res)=>{
    req.resume();
    ids.push(String(req.headers['idempotency-key']));
    if (ids.length>1) res.writeHead(200,{'content-type':'application/json'}).end('{"message":"Маршрут сохранён"}');
  });
  await new Promise<void>(resolve=>remote.listen(0,'127.0.0.1',resolve));
  t.after(()=>{
    if (previous===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST=previous;
    remote.closeAllConnections();
    return new Promise<void>(resolve=>remote.close(()=>resolve()));
  });
  const address=remote.address();
  assert.ok(address && typeof address==='object');
  const path='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,path,'POST',{
    name:'Внешняя проверка маршрутного листа',trigger:{kind:'manual'},steps:[{kind:'extension',name:'automation.request',
      config:{url:'http://127.0.0.1:'+address.port,method:'GET'}},{kind:'comment',body:'{{webResponse.body.message}}'}],
  }),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Маршрут клиента'}),201);
  const run=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
  await until(async()=>ids.length===1||undefined,'first request was not sent');
  await f.app.get(AutomationOutgoing).onModuleDestroy();
  const {rows:[job]}=await f.db.pool.query<{state:string}>('SELECT state FROM automation_outgoing_jobs WHERE run_id=$1',[run.id]);
  assert.equal(job?.state,'queued');
  // Model the expired sending lease left when a process cannot record its final acknowledgement.
  await f.db.pool.query("UPDATE automation_outgoing_jobs SET state='sending',next_at=clock_timestamp()-interval '1 second' WHERE run_id=$1",[run.id]);
  const replica=await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    await until(async()=>(await f.db.pool.query("SELECT id FROM automation_runs WHERE id=$1 AND status='success'",[run.id])).rows[0],
      'replica did not resume the interrupted request');
    assert.equal(ids.length,2);
    assert.equal(ids[0],ids[1]);
    assert.deepEqual((await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[issue.id])).rows,[{body:'Маршрут сохранён'}]);
  } finally {await replica.close();}
});
