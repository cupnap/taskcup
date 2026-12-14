import assert from 'node:assert/strict';
import {test} from 'node:test';
import {type AuditEntry} from '@taskcup/shared';
import {oauthFixture,type Tokens} from './fixtures/oauth';
import {response} from './issues-fixture';

test('MCP audit keeps the registered client name after deletion and omits request-supplied names',async t=>{
  const f=await oauthFixture(t,true);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const token=await response<Tokens>(await f.form('token',{grant_type:'client_credentials',scope:'read',resource:'http://taskcup.test/mcp'}),200);
  const version='2026-07-28';
  const name='getVisibleProjectsList';
  const untrusted='Подставное имя';
  const result=await response<{result:{isError?:boolean}}>(await fetch(new URL('/mcp?tools=all',f.base),{
    method:'POST',headers:{authorization:'Bearer '+token.access_token,accept:'application/json, text/event-stream',
      'content-type':'application/json','mcp-protocol-version':version,'mcp-method':'tools/call','mcp-name':name},
    body:JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:1,params:{name,arguments:{},_meta:{
      'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{},
      'io.modelcontextprotocol/clientInfo':{name:untrusted,version:'1'},
    }}}),
  }),200);
  assert.ok(!result.result.isError);
  await f.db.pool.query('DELETE FROM oauth_clients WHERE id=$1',[f.clientId]);
  const page=await response<{items:AuditEntry[]}>(await f.request(f.admin,'/admin/audit'),200);
  const entries=page.items.filter(e=>e.via==='mcp');
  assert.equal(entries.length,1);
  assert.equal(entries[0]?.oauthClientName,'Клиент склада');
  assert.equal(entries[0]?.oauthClientId,f.clientId);
  assert.ok(!JSON.stringify(entries).includes(untrusted));
});
