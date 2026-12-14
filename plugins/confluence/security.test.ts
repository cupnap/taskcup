import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {pluginSigningKey} from '../../apps/api/src/core/plugin-signing.ts';
import {candidateInstallation,lifecycleSignature,unsign} from './security.ts';

const secret=randomBytes(32).toString('base64url');
const encode = (value:object) => Buffer.from(JSON.stringify(value)).toString('base64url');
function makeToken(fields:object={}) {
  const iat=Math.floor(Date.now()/1000);
  const body=encode({alg:'HS256',typ:'JWT'})+'.'+encode({iat,exp:iat+30,sub:randomUUID(),projectId:randomUUID(),
    issueId:randomUUID(),installationId:randomUUID(),permissions:['issue.edit'],iss:'taskcup',aud:'confluence',
    kind:'bridge',slot:'issue.panel',operation:'pages.create',...fields});
  return body+'.'+createHmac('sha256',pluginSigningKey(secret,'context')).update(body).digest('base64url');
}

test('bridge tickets are one operation, short-lived and bound to the current slot',()=>{
  const token=makeToken();
  const installation=candidateInstallation(token);
  assert.ok(installation);
  const context=unsign(token,secret,'pages.create');
  assert.equal(context?.installationId,installation);
  assert.deepEqual(context?.permissions,['issue.edit']);
  assert.equal(unsign(token,secret,'connection.pat'),null);
  assert.equal(unsign(token,secret+'tampered','pages.create'),null);
  assert.equal(unsign(makeToken({kind:'frame'}),secret,'pages.create'),null);
  assert.equal(unsign(makeToken({aud:'figma'}),secret,'pages.create'),null);
  assert.equal(unsign(makeToken({slot:'project.tab'}),secret,'pages.create'),null);
  assert.equal(unsign(makeToken({exp:Math.floor(Date.now()/1000)-1}),secret,'pages.create'),null);
  assert.equal(unsign(makeToken({exp:Math.floor(Date.now()/1000)+60}),secret,'pages.create'),null);
  assert.equal(unsign(makeToken({operation:'pages.create',receipt:'viewer-bound-receipt'}),secret,'pages.create')?.receipt,'viewer-bound-receipt');
  assert.equal(unsign(makeToken({receipt:42}),secret,'pages.create'),null);
});

test('lifecycle signature authenticates the timestamp and exact bytes',()=>{
  const time=Math.floor(Date.now()/1000);
  const raw=Buffer.from(JSON.stringify({installationId:randomUUID(),event:'disabled'}));
  const makeHeader=(at:number)=>'t='+at+',v1='+createHmac('sha256',pluginSigningKey(secret,'lifecycle')).update(at+'.').update(raw).digest('hex');
  assert.equal(lifecycleSignature(raw,makeHeader(time),secret),true);
  assert.equal(lifecycleSignature(raw,makeHeader(time-301),secret),false);
  assert.equal(lifecycleSignature(Buffer.concat([raw,Buffer.from(' ')]),makeHeader(time),secret),false);
});
