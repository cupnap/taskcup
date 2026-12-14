import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {UnauthorizedError,type OAuthClientProvider} from '@modelcontextprotocol/sdk/client/auth.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {OAuthClientInformationMixed,OAuthTokens} from '@modelcontextprotocol/sdk/shared/auth.js';
import {issueFixture,response} from './issues-fixture';

test('SDK OAuthClientProvider discovers Taskcup, registers, finishes PKCE and writes as the consenting member',async t=>{
  const f=await issueFixture(t);
  const site=new URL(f.base).origin;
  const resource=site+'/mcp';
  const redirectUrl='http://127.0.0.1:32909/callback';
  const privateProject=await f.project('PRIVATE');
  const version=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/versions','POST',{
    name:'Ноябрьские поставки',startDate:'2026-11-01',releaseDate:'2026-11-23',
  }),201);
  process.env.APP_ORIGIN=site; // Advertise the actual ephemeral listener for both discovery and resource validation.
  const state=randomBytes(32).toString('base64url');
  let verifier:string|undefined;
  let code:string|undefined;
  let registration:OAuthClientInformationMixed|undefined;
  let tokens:OAuthTokens|undefined;
  const provider:OAuthClientProvider={
    redirectUrl,
    clientMetadata:{
      client_name:'Экспедитор',redirect_uris:[redirectUrl],response_types:['code'],
      grant_types:['authorization_code','refresh_token'],scope:'read write offline_access',token_endpoint_auth_method:'none',
    },
    state:()=>state,
    clientInformation:()=>registration,
    saveClientInformation:client=>{registration=client;},
    tokens:()=>tokens,
    saveTokens:value=>{tokens=value;},
    saveCodeVerifier:value=>{verifier=value;},
    codeVerifier(){assert.ok(verifier);return verifier;},
    async redirectToAuthorization(url){
      assert.equal(url.origin,site);
      assert.equal(url.pathname,'/api/oauth/authorize');
      assert.equal(url.searchParams.get('resource'),resource);
      assert.equal(url.searchParams.get('state'),state);
      assert.equal(url.searchParams.get('code_challenge_method'),'S256');
      assert.ok(verifier);
      assert.equal(url.searchParams.get('code_challenge'),createHash('sha256').update(verifier).digest('base64url'));
      const browser={cookie:f.member.cookie,origin:site,'x-taskcup-request':'1','content-type':'application/json'};
      const login=await fetch(url,{redirect:'manual',headers:browser});
      assert.equal(login.status,303);
      const consent=new URL(login.headers.get('location')!);
      assert.equal(consent.origin,site);
      assert.equal(consent.pathname,'/oauth/consent');
      const endpoint=f.base+consent.pathname;
      const review=await response<{review_token:string;resource:string;scopes:string[];unverified:boolean}>(
        await fetch(endpoint+consent.search,{headers:browser}),200);
      assert.equal(review.resource,resource);
      assert.equal(review.unverified,true);
      assert.deepEqual([...review.scopes].sort(),['offline_access','read','write']);
      const decision=await response<{url:string}>(await fetch(endpoint,{method:'POST',headers:browser,
        body:JSON.stringify({...Object.fromEntries(consent.searchParams),allow:true,review_token:review.review_token})}),200);
      const callback=new URL(decision.url);
      assert.equal(callback.origin+callback.pathname,redirectUrl);
      assert.equal(callback.searchParams.get('state'),state);
      assert.equal(callback.searchParams.get('iss'),site);
      code=callback.searchParams.get('code')??undefined;
      assert.ok(code);
    },
  };
  const options={authProvider:provider};
  const endpoint=new URL(resource+'?tools=all');
  const transport=new StreamableHTTPClientTransport(endpoint,options);
  const client=new Client({name:'sdk-logistics',version:'1.0'});
  await assert.rejects(()=>client.connect(transport),UnauthorizedError);
  assert.ok(code);
  assert.ok(registration?.client_id);
  await transport.finishAuth(code);
  assert.ok(tokens?.access_token && tokens.refresh_token);
  await client.close();
  const authenticated=new Client({name:'sdk-logistics',version:'1.0'});
  const session=new StreamableHTTPClientTransport(endpoint,options);
  t.after(()=>authenticated.close());
  await authenticated.connect(session);
  const names:string[]=[];
  let cursor:string|undefined;
  let versionsCursor:string|undefined;
  do {
    const page=await authenticated.listTools({cursor});
    names.push(...page.tools.map(tool=>tool.name));
    if(page.tools.some(tool=>tool.name==='getProjectVersions')) versionsCursor=cursor;
    cursor=page.nextCursor;
  } while(cursor);
  assert.ok(names.includes('getProject') && names.includes('createIssue'));
  assert.ok(!names.includes('deleteIssue'));
  const call=async(name:string,args:Record<string,unknown>)=>{
    const result=await authenticated.callTool({name,arguments:args});
    assert.ok(!result.isError,name);
    return (result.structuredContent as {data:Record<string,unknown>}).data;
  };
  // The SDK caches result validators for the most recently listed page.
  const listing=await authenticated.listTools({cursor:versionsCursor});
  const definition=listing.tools.find(tool=>tool.name==='getProjectVersions');
  assert.ok(definition?.outputSchema);
  assert.match(JSON.stringify(definition.outputSchema),/"releaseDate":/);
  const versions=await call('getProjectVersions',{projectId:f.main.id});
  assert.equal((versions.items as {id:string;releaseDate:string|null}[]).find(item=>item.id===version.id)?.releaseDate,'2026-11-23');
  const project=await call('getProject',{projectId:f.main.id});
  const rest=await response<Record<string,unknown>>(await f.request(f.member,'/projects/'+f.main.id),200);
  assert.deepEqual(Object.keys(project).sort(),Object.keys(rest).sort());
  const {actions,readActions,...visible}=project;
  assert.ok(Array.isArray(actions));
  assert.ok(readActions===undefined || Array.isArray(readActions));
  assert.deepEqual(visible,Object.fromEntries(Object.entries(rest).filter(([key])=>key!=='actions' && key!=='readActions')));
  const denied=await authenticated.callTool({name:'getProject',arguments:{projectId:privateProject.id}});
  assert.equal(denied.isError,true);
  assert.equal((denied.structuredContent as {error:{status:number}}).error.status,404);
  const title='Проверить внеплановую погрузку';
  const issue=await call('createIssue',{projectId:f.main.id,title});
  assert.equal(issue.title,title);
  const note='Погрузка согласована с диспетчером';
  assert.equal((await call('addCommentToIssue',{issueKey:issue.key,body:note})).body,note);
  const found=await call('searchIssuesUsingTql',{tql:'project = SHIP'});
  assert.ok((found.items as {key:string}[]).some(row=>row.key===issue.key));
  assert.equal((await fetch(f.base+'/projects',{headers:{authorization:'Bearer '+tokens.access_token}})).status,401);
  const {rows}=await f.db.pool.query<{resource:string}>('SELECT resource FROM oauth_grants WHERE user_id=$1 AND client_id=$2',
    [f.member.id,registration.client_id]);
  assert.deepEqual(rows,[{resource}]);
  await session.terminateSession();
});
