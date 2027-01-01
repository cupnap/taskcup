import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {OutboundClient,type OutboundOptions,type OutboundResponse} from '../src/core/outbound';
import {ClientDocuments} from '../src/modules/oauth/client-documents';
import {OAuthRetention} from '../src/modules/oauth/retention';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';

type Review={name:string;clientHost?:string;unverified:boolean;scopes:string[];review_token:string;redirect_uri:string};
const clientId='https://claude.ai/oauth/claude-code-client-metadata';
const resource='http://taskcup.test/mcp';
const described={
  client_id:clientId,client_name:'Диспетчер склада',client_uri:'https://claude.ai',
  redirect_uris:['http://localhost/callback','http://127.0.0.1/callback'],
  grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none',
};
const json=(body:unknown,change:Partial<OutboundResponse>={}):OutboundResponse=>({status:200,
  headers:{'content-type':'application/json; charset=utf-8'},body:Buffer.from(typeof body==='string'?body:JSON.stringify(body)),...change});

async function setup(t:Parameters<typeof issueFixture>[0]) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const documents=f.app.get(ClientDocuments);
  const calls:string[]=[];
  const options:(OutboundOptions|undefined)[]=[];
  const site={answer:():OutboundResponse=>json(described)};
  documents.outbound={request:async (url,input)=>{calls.push(url);options.push(input);return site.answer();}};
  const verifier=randomBytes(32).toString('base64url');
  const params={client_id:clientId,redirect_uri:'http://localhost:51990/callback',resource,response_type:'code',
    scope:'read write project:admin system:admin offline_access',state:'партия-7',
    code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')};
  const start=(change:Record<string,string>={},user:IssueTestUser|null=f.member)=>fetch(f.base+'/oauth/authorize?'+
    new URLSearchParams({...params,...change}),{redirect:'manual',...(user && {headers:{cookie:user.cookie}})});
  const landing=async(change:Record<string,string>={},user:IssueTestUser|null=f.member)=>{
    const answer=await start(change,user);
    assert.equal(answer.status,303);
    return new URL(answer.headers.get('location')!);
  };
  const inspect=(change:Record<string,string>={},user=f.member)=>
    f.request(user,'/oauth/consent?'+new URLSearchParams({...params,...change}));
  const code=async(change:Record<string,string>={},user=f.member)=>{
    const {review_token}=await response<Review>(await inspect(change,user),200);
    const {url}=await response<{url:string}>(await f.request(user,'/oauth/consent','POST',{...params,...change,allow:true,review_token}),200);
    return new URL(url).searchParams.get('code')!;
  };
  const exchange=(body:Record<string,string>)=>fetch(f.base+'/oauth/token',{method:'POST',
    body:new URLSearchParams({client_id:clientId,resource,...body})});
  const redeem=(value:string,change:Record<string,string>={})=>exchange({grant_type:'authorization_code',code:value,
    code_verifier:verifier,redirect_uri:params.redirect_uri,...change});
  const stored=async()=>(await f.db.pool.query<{id:string;approved:boolean;enabled:boolean}>(
    'SELECT id,approved,enabled FROM oauth_clients WHERE metadata_url=$1',[clientId])).rows;
  const expire=(columns:string)=>f.db.pool.query(`UPDATE oauth_clients SET ${columns.split(' ').map(column=>
    column+"=statement_timestamp()-interval '1 second'").join(',')} WHERE metadata_url=$1`,[clientId]);
  return {...f,site,calls,options,documents,params,start,landing,inspect,code,exchange,redeem,stored,expire};
}
type Setup=Awaited<ReturnType<typeof setup>>;
const content={name:described.client_name,redirectUris:described.redirect_uris,scopes:['read','write','project:admin','offline_access']};
const moderate=async(f:Setup,body:object)=>response(await f.request(f.admin,'/admin/oauth/clients/'+(await f.stored())[0]!.id,'PATCH',body),200);

test('a client identified by its document connects without registration and refreshes with any loopback port',async t=>{
  const f=await setup(t);
  assert.equal((await f.landing({},null)).pathname,'/oauth/consent');
  const page=await f.landing();
  assert.equal(page.pathname,'/oauth/consent');
  assert.equal(page.searchParams.get('client_id'),clientId);
  const review=await response<Review>(await f.inspect(),200);
  assert.equal(review.name,described.client_name);
  assert.equal(review.clientHost,'claude.ai');
  assert.equal(review.unverified,true);
  assert.deepEqual(review.scopes,['read','write','offline_access']);
  assert.ok(!('id' in review));
  const pair=await response<{scope:string;refresh_token:string;access_token:string}>(await f.redeem(await f.code()),200);
  assert.equal(pair.scope,'read write offline_access');
  const next=await response<{scope:string}>(await f.exchange({grant_type:'refresh_token',refresh_token:pair.refresh_token}),200);
  assert.equal(next.scope,pair.scope);
  await response(await f.inspect({redirect_uri:'http://127.0.0.1:6011/callback'}),200);
  for (const redirect_uri of ['http://localhost:51990/callback/x','http://localhost:51990/callback?x=1','https://localhost:51990/callback',
    'http://localhost.example.test/callback','http://localhost:51990@example.test/callback','http://[::1]:51990/callback','http://localhost:51990/'])
    await response(await f.inspect({redirect_uri}),400);
  assert.deepEqual(f.calls,[clientId]);
  assert.equal(f.options[0]!.maxRedirects,0);
  assert.equal(f.options[0]!.captureBytes,5*1024+1);
  assert.ok(f.options[0]!.signal);
  assert.equal((await f.stored()).length,1);
});

test('the code is bound to the document address, its return address and PKCE; the internal ID is not a client identifier',async t=>{
  const f=await setup(t);
  await f.landing();
  const id=(await f.stored())[0]!.id;
  await response(await f.inspect({client_id:id}),404);
  assert.deepEqual(await response(await f.redeem(await f.code(),{client_id:id}),401),{error:'invalid_client'});
  assert.deepEqual(await response(await f.redeem(await f.code(),{redirect_uri:'http://localhost:51991/callback'}),400),{error:'invalid_grant'});
  assert.deepEqual(await response(await f.redeem(await f.code(),{code_verifier:randomBytes(32).toString('base64url')}),400),{error:'invalid_grant'});
});

test('an address that is not an exact HTTPS document address is refused before any request',async t=>{
  const f=await setup(t);
  for (const client_id of ['http://claude.ai/client','https://claude.ai','https://claude.ai/','https://CLAUDE.ai/client','https://claude.ai:443/client',
    'https://claude.ai/a/../client','https://claude.ai/%2e%2e/client','https://user@claude.ai/client','https://claude.ai/client#x','https://claude.ai/client?x=1',
    'https://claude.ai\\@example.test/client',' https://claude.ai/client','https://claude.ai/'+'x'.repeat(2048)])
    assert.equal((await f.start({client_id})).status,400,client_id.slice(0,60));
  for (const client_id of ['https://example.test/client','https://claude.ai.example.test/client','https://127.0.0.1/client','https://claude.ai:8443/client'])
    assert.equal((await f.landing({client_id})).pathname,'/oauth/consent',client_id);
  assert.deepEqual(f.calls,[]);
  assert.equal((await f.stored()).length,0);
});

test('a malformed or mismatched document never creates a client or redirects to it',async t=>{
  const f=await setup(t);
  const broken:Record<string,OutboundResponse>={
    oversized:json({...described,note:'x'.repeat(5*1024)}),redirect:json('',{status:302,headers:{location:'https://claude.ai/other'}}),missing:json(described,{status:404}),created:json(described,{status:201}),
    html:json(described,{headers:{'content-type':'text/html'}}),untyped:json(described,{headers:{}}),truncated:json('{"client_id":'),list:json([described]),
    mismatch:json({...described,client_id:clientId+'/'}),anonymous:json({...described,client_id:undefined}),
    nameless:json({...described,client_name:undefined}),disguised:json({...described,client_name:'Склад\u202e24'}),
    'no redirects':json({...described,redirect_uris:[]}),foreign:json({...described,redirect_uris:[...described.redirect_uris,'https://example.test/callback']}),
    script:json({...described,redirect_uris:['javascript:alert(1)']}),
    secret:json({...described,client_secret:'x'}),'shared secret':json({...described,token_endpoint_auth_method:'client_secret_post'}),
    'key only':json({...described,token_endpoint_auth_method:'private_key_jwt'}),
    inconsistent:json({...described,token_endpoint_auth_methods_supported:['private_key_jwt']}),
    'no code':json({...described,grant_types:['client_credentials']}),implicit:json({...described,response_types:['token']}),
  };
  for (const [name,answer] of Object.entries(broken)) {
    // Each case is a separate visitor as far as the request budget is concerned.
    await f.db.pool.query("DELETE FROM mcp_budgets WHERE subject LIKE 'cimd/%'");
    f.site.answer=()=>answer;
    assert.equal((await f.landing()).origin,'http://taskcup.test',name);
    const {error}=await response<{error:{code:string}}>(await f.inspect(),400);
    assert.equal(error.code,'OAUTH_CLIENT_METADATA',name);
    assert.equal((await f.start({prompt:'none'})).status,404,name);
    assert.equal((await f.start({scope:''})).status,404,name);
  }
  assert.equal((await f.stored()).length,0);
});

test('documents of ChatGPT and VS Code are accepted with their extra authentication methods and grants',async t=>{
  const f=await setup(t);
  const chatgpt='https://chatgpt.com/oauth/client.json';
  const redirect_uri='https://chatgpt.com/connector_platform_oauth_redirect';
  f.site.answer=()=>json({client_id:chatgpt,client_name:'ChatGPT',redirect_uris:[redirect_uri],token_endpoint_auth_method:'private_key_jwt',
    token_endpoint_auth_methods_supported:['none','private_key_jwt'],jwks_uri:'https://chatgpt.com/oauth/jwks.json',
    grant_types:['authorization_code','refresh_token','urn:ietf:params:oauth:grant-type:jwt-bearer'],response_types:['code']});
  await f.landing({client_id:chatgpt,redirect_uri});
  const review=await response<Review>(await f.inspect({client_id:chatgpt,redirect_uri,scope:'openid email profile read write offline_access'}),200);
  assert.deepEqual(review.scopes,['read','write','offline_access']);
  const vscode='https://vscode.dev/oauth/client-metadata.json';
  f.site.answer=()=>json({client_id:vscode,client_name:'Visual Studio Code',client_uri:'https://vscode.dev/product',
    redirect_uris:['http://127.0.0.1:33418/','https://vscode.dev/redirect'],token_endpoint_auth_method:'none',
    grant_types:['authorization_code','refresh_token','urn:ietf:params:oauth:grant-type:device_code'],response_types:['code']});
  await f.landing({client_id:vscode,redirect_uri:'http://127.0.0.1:40123/'});
  await response(await f.inspect({client_id:vscode,redirect_uri:'http://127.0.0.1:40123/'}),200);
});

test('only public addresses are contacted, whatever the resolver answers and the integration allowlist contains',async t=>{
  const f=await setup(t);
  const previous=process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST='claude.ai,10.0.0.0/8,127.0.0.0/8';
  t.after(()=>{if(previous===undefined) delete process.env.OUTBOUND_ALLOWLIST; else process.env.OUTBOUND_ALLOWLIST=previous;});
  for (const answers of [['127.0.0.1'],['10.2.3.4'],['169.254.169.254'],['::1'],['fd00::7'],['::ffff:127.0.0.1'],['160.79.104.10','192.168.1.9']]) {
    await f.db.pool.query("DELETE FROM mcp_budgets WHERE subject LIKE 'cimd/%'");
    let resolved=0;
    f.documents.outbound=new OutboundClient(async host=>{
      assert.equal(host,'claude.ai');
      resolved++;
      return answers.map(address=>({address,family:address.includes(':')?6:4}));
    },f.db.pool,undefined,true);
    assert.equal((await f.landing()).pathname,'/oauth/consent');
    assert.equal(resolved,1);
  }
  assert.equal((await f.stored()).length,0);
});

test('the last valid document survives an outage for a limited time, while a withdrawn one stops new connections',async t=>{
  const f=await setup(t);
  await f.landing();
  await f.landing();
  assert.equal(f.calls.length,1);
  await f.expire('metadata_refresh_at');
  for (const answer of [json('',{status:503}),json('x'.repeat(5*1024+1),{status:502,headers:{'content-type':'text/html'}}),
    json('',{status:403}),json('<html>',{headers:{'content-type':'text/html'}}),json('<html>'.padEnd(20_000),{headers:{'content-type':'text/html'}}),json('{"client_id":'),json('',{status:302,headers:{location:'https://claude.ai/maintenance'}})]) {
    f.site.answer=()=>answer;
    await f.landing();
    await response(await f.inspect(),200);
  }
  await f.expire('metadata_refresh_at metadata_valid_until');
  await f.landing();
  await response(await f.inspect(),400);
  f.site.answer=()=>json(described);
  await f.landing();
  const pair=await response<{refresh_token:string}>(await f.redeem(await f.code()),200);
  await f.expire('metadata_refresh_at');
  f.site.answer=()=>json('',{status:410});
  await f.landing();
  await response(await f.inspect(),400);
  await response(await f.exchange({grant_type:'refresh_token',refresh_token:pair.refresh_token}),200);
});

test('a changed document returns an approved client to review and withdraws its access',async t=>{
  const f=await setup(t);
  await f.landing();
  const client='/admin/oauth/clients/'+(await f.stored())[0]!.id;
  for (const body of [{approved:true},{approved:true,expected:{...content,scopes:['read']}},{approved:true,expected:{...content,name:'Другой'}}])
    await response(await f.request(f.admin,client,'PATCH',body),409);
  await moderate(f,{approved:true,expected:content});
  const pair=await response<{scope:string;refresh_token:string}>(await f.redeem(await f.code()),200);
  assert.equal(pair.scope,'read write project:admin offline_access');
  await f.expire('metadata_refresh_at');
  f.site.answer=()=>json({...described,redirect_uris:[...described.redirect_uris].reverse()});
  await f.landing();
  assert.equal((await f.stored())[0]!.approved,true);
  await f.expire('metadata_refresh_at');
  f.site.answer=()=>json({...described,client_name:'Другой диспетчер'});
  await f.landing();
  assert.equal((await f.stored())[0]!.approved,false);
  assert.deepEqual(await response(await f.exchange({grant_type:'refresh_token',refresh_token:pair.refresh_token}),400),{error:'invalid_grant'});
  assert.deepEqual((await response<Review>(await f.inspect(),200)).scopes,['read','write','offline_access']);
});

test('consent covers only the scopes that were shown, and a narrower document does not break the next connection',async t=>{
  const f=await setup(t);
  f.site.answer=()=>json({...described,scope:'read',grant_types:['authorization_code']});
  await f.landing();
  const shown=await response<Review>(await f.inspect(),200);
  assert.deepEqual(shown.scopes,['read']);
  await f.expire('metadata_refresh_at');
  f.site.answer=()=>json(described);
  await f.landing({},null);
  await response(await f.request(f.member,'/oauth/consent','POST',{...f.params,allow:true,review_token:shown.review_token}),409);
  const wide=await response<{scope:string;refresh_token:string}>(await f.redeem(await f.code()),200);
  assert.equal(wide.scope,'read write offline_access');
  await f.expire('metadata_refresh_at');
  f.site.answer=()=>json({...described,scope:'read',grant_types:['authorization_code']});
  await f.landing();
  assert.equal((await f.exchange({grant_type:'refresh_token',refresh_token:wide.refresh_token})).status,400);
  assert.equal((await response<{scope:string}>(await f.redeem(await f.code()),200)).scope,'read');
});

test('the home page of a described client does not affect trust in it',async t=>{
  const f=await setup(t);
  f.site.answer=()=>json({...described,client_uri:'https://code.visualstudio.com'});
  await f.landing();
  await f.db.pool.query("UPDATE mcp_settings SET registration_origins=array_remove(registration_origins,'https://code.visualstudio.com')");
  await response(await f.inspect(),200);
  await f.db.pool.query("UPDATE oauth_policy SET allowed_domains='{claude.ai,localhost,127.0.0.1}'");
  await f.db.pool.query("UPDATE mcp_settings SET allowed_domains='{claude.ai,localhost,127.0.0.1}'");
  await f.expire('metadata_refresh_at');
  await f.landing();
  const {access_token}=await response<{access_token:string}>(await f.redeem(await f.code()),200);
  assert.deepEqual((await f.db.pool.query('SELECT domains FROM oauth_clients WHERE metadata_url=$1',[clientId])).rows[0].domains,['127.0.0.1','claude.ai','localhost']);
  assert.ok(access_token);
});

test('a client switched off by an administrator stays off after retention and a new visit',async t=>{
  const f=await setup(t);
  await f.landing();
  await moderate(f,{enabled:false});
  await f.db.pool.query("UPDATE oauth_clients SET created_at=created_at-interval '25 hours'");
  await f.app.get(OAuthRetention).purge();
  await f.expire('metadata_refresh_at');
  await f.landing();
  await response(await f.inspect(),400);
  assert.deepEqual((await f.stored()).map(row=>row.enabled),[false]);
  await moderate(f,{enabled:true});
  await f.app.get(OAuthRetention).purge();
  assert.equal((await f.stored()).length,0);
});

test('removing the document origin from the trusted list stops issued tokens and new requests',async t=>{
  const f=await setup(t);
  await f.landing();
  const pair=await response<{access_token:string;refresh_token:string}>(await f.redeem(await f.code()),200);
  await f.db.pool.query("UPDATE mcp_settings SET registration_origins=array_remove(registration_origins,'https://claude.ai')");
  await response(await f.inspect(),400);
  assert.equal((await f.exchange({grant_type:'refresh_token',refresh_token:pair.refresh_token})).status,400);
  const mcp=await fetch(f.base.replace(/\/api$/,'')+'/mcp',{method:'POST',headers:{authorization:'Bearer '+pair.access_token,
    'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'})});
  assert.ok([401,403].includes(mcp.status),String(mcp.status));
  await f.expire('metadata_refresh_at');
  await f.landing();
  assert.equal(f.calls.length,1);
});

test('silent authorization always returns to a person, and one address cannot exhaust document requests for others',async t=>{
  const f=await setup(t);
  await f.landing();
  await f.code();
  const silent=await f.landing({prompt:'none',scope:'read'});
  assert.equal(silent.origin,'http://localhost:51990');
  assert.equal(silent.searchParams.get('error'),'consent_required');
  assert.equal(silent.searchParams.get('state'),f.params.state);
  f.site.answer=()=>json('',{status:404});
  const before=f.calls.length;
  for (let i=0;i<35;i++) await f.landing({client_id:'https://claude.ai/oauth/unknown-'+i});
  assert.ok(f.calls.length-before<30,String(f.calls.length-before));
});

test('metadata announces documents only when the server may request them',async t=>{
  const f=await setup(t);
  const announced=async()=>(await response<{client_id_metadata_document_supported:boolean;registration_endpoint:string;token_endpoint_auth_methods_supported:string[]}>(
    await fetch(f.base.replace(/\/api$/,'')+'/.well-known/oauth-authorization-server'),200));
  const open=await announced();
  assert.equal(open.client_id_metadata_document_supported,true);
  assert.ok(open.token_endpoint_auth_methods_supported.includes('none'));
  assert.equal(open.registration_endpoint,'http://taskcup.test/api/oauth/register');
  await f.landing();
  await response(await f.inspect(),200);
  await f.db.pool.query("UPDATE policy_settings SET outgoing_domains='{example.test}'");
  assert.equal((await announced()).client_id_metadata_document_supported,false);
  await f.landing();
  await response(await f.inspect(),400);
  assert.equal(f.calls.length,1);
});

test('a client that registers without a scope signs in with everything the server metadata lists',async t=>{
  const f=await setup(t);
  const redirect_uri='https://claude.ai/api/mcp/auth_callback';
  const register=(change:object={})=>fetch(f.base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({client_name:'Claude',redirect_uris:[redirect_uri],token_endpoint_auth_method:'none',
      grant_types:['authorization_code','refresh_token'],response_types:['code'],...change})});
  const app=await response<{client_id:string;scope:string}>(await register(),201);
  assert.equal(app.scope,'read write offline_access');
  for (const scope of ['read write offline_access','read write project:admin system:admin offline_access','openid email profile read write offline_access']) {
    const page=await f.landing({client_id:app.client_id,redirect_uri,scope});
    assert.equal(page.pathname,'/oauth/consent',scope);
    assert.deepEqual((await response<Review>(await f.inspect({client_id:app.client_id,redirect_uri,scope}),200)).scopes,['read','write','offline_access']);
  }
  const change={client_id:app.client_id,redirect_uri};
  const pair=await response<{scope:string}>(await f.redeem(await f.code(change),change),200);
  assert.equal(pair.scope,'read write offline_access');
  assert.equal((await f.landing({...change,scope:'openid email'})).searchParams.get('error'),'invalid_scope');
  const named=await response<{scope:string}>(await register({scope:'openid read offline_access'}),201);
  assert.equal(named.scope,'read offline_access');
  assert.deepEqual(await response(await register({scope:'openid',grant_types:['authorization_code']}),400),{error:'invalid_client_metadata'});
});
