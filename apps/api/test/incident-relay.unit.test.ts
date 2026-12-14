import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import {incidentRelay} from '../src/modules/incidents/relay';

test('the relay authenticates the provider and signs the exact body for the configured Taskcup destination',async t=>{
  const signingSecret='taskcup-signing-secret-for-test';
  const providerToken='provider-header-secret-for-test';
  const target='https://taskcup.example.test/api/incidents/hooks/00000000-0000-0000-0000-000000000001';
  let calls=0;
  const body='{ "issueId": 902557, "issueTitle": "Отгрузка недоступна" }';
  const relay=incidentRelay({target,signingSecret,providerToken},async (url,request)=>{
    assert.equal(url,target);
    const stamp=request.headers['x-taskcup-incident-timestamp'];
    assert.ok(Math.abs(Number(stamp)-Date.now()/1000)<2);
    assert.equal(request.headers['x-taskcup-incident-signature'],
      'sha256='+createHmac('sha256',signingSecret).update(stamp+'.').update(body).digest('hex'));
    assert.equal(request.headers.authorization,undefined);
    assert.equal(request.body.toString('utf8'),body);
    calls++;
    return calls===1?202:503;
  });
  t.after(()=>{relay.close();});
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  const base='http://127.0.0.1:'+(relay.address() as AddressInfo).port;
  const deliver=(token:string,value=body)=>fetch(base+'/',{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:value,
  });
  assert.equal((await deliver('other-token')).status,401);
  assert.equal((await deliver(providerToken,'x'.repeat(256*1024+1))).status,413);
  assert.equal(calls,0);
  assert.equal((await deliver(providerToken)).status,202);
  assert.equal((await deliver(providerToken)).status,503);
});
