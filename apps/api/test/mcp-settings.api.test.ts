import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';

test('MCP administration protects defaults, rejects invalid domains and concurrent edits and publishes only the revision',async t=>{
  const f=await issueFixture(t);
  const path='/admin/mcp';
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.member,path),403);
  const defaults={serverUrl:'http://taskcup.test/mcp',registrationOrigins:['https://claude.ai','https://claude.com','https://chatgpt.com',
    'https://cursor.com','https://www.cursor.com','cursor://anysphere.cursor-mcp','cursor://cursor.mcp','https://vscode.dev','https://insiders.vscode.dev',
    'https://code.visualstudio.com','vscode://vscode.microsoft-authentication','vscode-insiders://vscode.microsoft-authentication',
    'http://127.0.0.1:*','http://[::1]:*','http://localhost:*'],version:1,groups:['read','search','write'],allowApiTokens:true,allowedDomains:[]};
  assert.deepEqual(await response(await f.request(f.admin,path),200),defaults);
  await response(await f.request(f.member,path,'PUT',defaults),403);
  for(const invalid of [{registrationOrigins:['http://example.test:*']},{registrationOrigins:['https://example.test/path']},{allowedDomains:['https://не-домен.test/path']},{groups:['read','read']},{version:-1},{allowApiTokens:'true'}])
    await response(await f.request(f.admin,path,'PUT',{...defaults,...invalid}),400);
  const edit={...defaults,allowedDomains:['client.example.test'],groups:['read'],allowApiTokens:false};
  const results=await Promise.all([1,2].map(()=>f.request(f.admin,path,'PUT',edit)));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.deepEqual(await response(await f.request(f.admin,path),200),{...edit,version:2});
  assert.deepEqual((await f.db.pool.query("SELECT payload FROM outbox_events WHERE type='mcp.settings.changed'")).rows,[{payload:{version:2}}]);
  assert.equal((await f.db.pool.query("SELECT FROM audit_entries WHERE action='mcp.manage'")).rowCount,1);
});

test('OpenAPI exposes the root MCP transport, negotiated response media, key headers and administration permissions',async t=>{
  const f=await issueFixture(t);
  const doc=await response<{paths:Record<string,Record<string,{
    security:Record<string,string[]>[];'x-permission':string;servers:{url:string}[];parameters:{in:string;name:string}[];
    responses:Record<string,{content:Record<string,unknown>}>}>>}>(await f.request(f.member,'/openapi.json'),200);
  const post=doc.paths['/mcp']!.post!;
  assert.deepEqual(post.servers,[{url:'/'}]);
  assert.ok(!post.security.some(s=>Object.hasOwn(s,'cookieAuth')));
  assert.ok(Object.hasOwn(post.responses['200']!.content,'text/event-stream'));
  assert.ok(post.parameters.some(p=>p.in==='header' && p.name==='Mcp-Session-Id'));
  assert.ok(post.parameters.some(p=>p.in==='query' && p.name==='tools'));
  assert.equal(doc.paths['/admin/mcp']!.put!['x-permission'],'mcp.manage');
  assert.equal(doc.paths['/admin/mcp/tools']!.get!['x-permission'],'mcp.manage');
});

test('audit attributes MCP reads and comments to the visible project and never stores comment text or client-provided labels',async t=>{
  const f=await issueFixture(t);
  const {issueToolClient}=await import('./mcp-issues-client');
  const call=await issueToolClient(f,f.member);
  const issue=await call<{key:string}>('createIssue',{projectId:f.main.id,title:'Закрыть поставку'});
  const text='Секретная отметка оператора';
  const comment=await call<{id:string}>('addCommentToIssue',{issueKey:issue.key,body:text});
  await call('listIssueComments',{issueKey:issue.key});
  const rows=(await f.db.pool.query(`SELECT project_id,object_id,via,route,credential_id FROM audit_entries
    WHERE route IN ('/mcp/addCommentToIssue','/mcp/listIssueComments') ORDER BY at`)).rows;
  assert.deepEqual(rows.map(r=>r.project_id),[f.main.id,f.main.id]);
  assert.equal(rows[0]?.object_id,comment.id);
  assert.ok(rows.every(r=>r.via==='mcp' && r.credential_id));
  assert.equal((await f.db.pool.query("SELECT FROM audit_entries a WHERE to_jsonb(a)::text LIKE $1",['%'+text+'%'])).rowCount,0);
});
