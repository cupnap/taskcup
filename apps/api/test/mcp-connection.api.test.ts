import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {McpConnection,McpSettings} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

test('members see the server URL and which assistants the trust policy blocks',async t=>{
  const f=await issueFixture(t);
  const path='/profile/mcp';
  const read=()=>f.request(f.member,path).then(result=>response<McpConnection>(result,200));
  const blocked=async()=>Object.fromEntries((await read()).clients.map(client=>[client.id,client.blockedOrigins]));
  assert.equal((await fetch(f.base+path)).status,401);
  assert.deepEqual(Object.keys(await read()).sort(),['clients','serverUrl']);
  assert.equal((await read()).serverUrl,'http://taskcup.test/mcp');
  assert.deepEqual(await blocked(),{claude:[],chatgpt:[],claudeCode:[],codex:[],cursor:[],vscode:[]});

  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const current=await response<McpSettings>(await f.request(f.admin,'/admin/mcp'),200);
  const narrowed=await response<McpSettings>(await f.request(f.admin,'/admin/mcp','PUT',
    {...current,registrationOrigins:current.registrationOrigins.filter(origin=>origin!=='http://localhost:*')}),200);
  assert.deepEqual((await blocked()).claudeCode,['http://localhost:*']);
  await response(await f.request(f.admin,'/admin/mcp','PUT',{...narrowed,allowedDomains:['claude.ai']}),200);
  assert.deepEqual((await blocked()).claude,[]);
  assert.deepEqual((await blocked()).chatgpt,['https://chatgpt.com']);
});

test('registration accepts the redirect list VS Code sends with the default trust policy',async t=>{
  const f=await issueFixture(t);
  await response(await fetch(f.base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({client_name:'Visual Studio Code',client_uri:'https://code.visualstudio.com',token_endpoint_auth_method:'none',
      redirect_uris:['https://insiders.vscode.dev/redirect','https://vscode.dev/redirect','http://127.0.0.1/','http://127.0.0.1:33418/']})}),201);
});
