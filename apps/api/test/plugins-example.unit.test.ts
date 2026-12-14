import assert from 'node:assert/strict';
import { createHmac, hkdfSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { verifyContext } from '../../../examples/plugins/issue-comments/context';

test('the remote reference verifies signature, installed audience, subject and five-minute context lifetime', () => {
  const now=1700000000, key='issue-comments', secret='independent-test-installation', installationId=randomUUID(), sub=randomUUID();
  const claims={iss:'taskcup',sub,aud:key,installationId,iat:now,exp:now+300};
  const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
  function sign(body:unknown,alg='HS256',purpose='context') {
    const input=encode({alg,typ:'JWT'})+'.'+encode(body);
    return input+'.'+createHmac('sha256',Buffer.from(hkdfSync('sha256',secret,'','taskcup/plugins/v1/'+purpose,32))).update(input).digest('base64url');
  }
  const token=sign(claims);
  assert.equal(verifyContext(token,secret,key,installationId,now),sub);
  assert.equal(verifyContext(token,secret,key,installationId,now+300),null);
  assert.equal(verifyContext(token,secret,'other-key',installationId,now),null);
  assert.equal(verifyContext(token,secret,key,randomUUID(),now),null);
  assert.equal(verifyContext(token,'different',key,installationId,now),null);
  assert.equal(verifyContext(sign({...claims,exp:now+301}),secret,key,installationId,now),null);
  assert.equal(verifyContext(sign(claims,'HS256','webhook'),secret,key,installationId,now),null);
  assert.equal(verifyContext(sign(claims,'HS256','lifecycle'),secret,key,installationId,now),null);
  assert.equal(verifyContext(sign(claims,'HS512'),secret,key,installationId,now),null);
});
