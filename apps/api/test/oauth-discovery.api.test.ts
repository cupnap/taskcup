import assert from 'node:assert/strict';
import {test} from 'node:test';
import {projectFunctionScopes} from '@taskcup/shared';
import {createTestServer} from './harness';

test('RFC 8414 and OpenID discovery advertise the configured Taskcup issuer and S256', async t => {
  const f = await createTestServer();
  t.after(f.close);
  for (const path of ['oauth-authorization-server','openid-configuration']) {
    const res = await fetch(f.base.replace(/\/api$/, '') + '/.well-known/' + path, {headers:{host:'foreign.test'}});
    assert.equal(res.status, 200, path);
    const doc = await res.json();
    assert.equal(doc.issuer, 'http://taskcup.test');
    assert.deepEqual(doc.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(doc.response_types_supported, ['code']);
    assert.equal(doc.token_endpoint,'http://taskcup.test/api/oauth/token');
    assert.ok(doc.grant_types_supported.includes('refresh_token'));
    assert.ok(doc.grant_types_supported.includes('client_credentials'));
  }
});

test('MCP metadata keeps the scopes that registered clients already request', async t => {
  const f = await createTestServer();
  t.after(f.close);
  const doc = await (await fetch(f.base.replace(/\/api$/, '') + '/.well-known/oauth-protected-resource/mcp')).json();
  assert.deepEqual(doc.scopes_supported, ['read','write','project:admin','system:admin','offline_access']);
});

test('OpenAPI documents both OAuth flows, root discovery and separate userinfo and dynamic webhook scopes',async t=>{
  const f=await createTestServer();
  t.after(f.close);
  const spec=await (await fetch(f.base+'/openapi.json')).json();
  assert.equal(spec.components.securitySchemes.oauth2?.flows?.authorizationCode?.tokenUrl,'/api/oauth/token');
  assert.equal(spec.components.securitySchemes.oauth2.flows.clientCredentials.tokenUrl,'/api/oauth/token');
  assert.deepEqual(Object.keys(spec.components.securitySchemes.oauth2.flows.clientCredentials.scopes),
    ['read','write','project:admin',...projectFunctionScopes]);
  assert.deepEqual(spec.paths['/.well-known/openid-configuration'].get.servers,[{url:'/'}]);
  assert.deepEqual(spec.paths['/oauth/userinfo'].get.security,[{oauth2:['openid']}]);
  assert.ok(spec.paths['/oauth/projects/{projectId}/webhooks'].post.security.some((r:{oauth2?:string[]})=>
    r.oauth2?.includes('manage:webhook') && r.oauth2.includes('read')));
});
