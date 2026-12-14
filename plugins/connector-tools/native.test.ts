import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {createServer,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {makeDefinitions} from '../make/native/definition.ts';
import {TaskcupTrigger} from '../n8n/native/TaskcupTrigger.node.ts';
import {oauthBroker} from '../power-automate/native/broker.ts';
import {powerDefinitions} from '../power-automate/native/definition.ts';
import {workatoDefinition} from '../workato/native/definition.ts';
import {createZapierApp} from '../zapier/native/index.ts';
import {actionNames,hookInput,triggerNames,triggerSpecs} from './contract.ts';

const projectId='5d266951-81db-48d5-94d5-c01231b308dc';
const hookId='c76077be-27bd-4a13-b584-47f1e2fda126';
const secret='whsec_'+ 'X'.repeat(43);
const id='4e61f711-3079-46cf-a705-7ad582cf6cdf';

async function start(t:TestContext,server:Server) {
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return `http://127.0.0.1:${address.port}`;
}

test('assembled Make webhook handlers read body per https://developers.make.com/custom-apps-documentation/app-components/webhooks',t=>{
  const dir=mkdtempSync(join(tmpdir(),'taskcup-make-contract-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  execFileSync(process.execPath,['--experimental-transform-types','plugins/connector-tools/build.ts'],{
    env:{...process.env,PLUGIN:'make',CONNECTOR_OUTPUT:dir},
  });
  const entries=JSON.parse(execFileSync('python3',['-c',
    'import sys,json,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z: print(json.dumps({n:json.loads(z.read(n)) for n in z.namelist() if n.startswith("webhooks/") and n.endswith("/api.imljson")}))',
    join(dir,'make-connector.zip')],{encoding:'utf8'})) as Record<string,{condition:string;output:string}>;
  assert.equal(Object.keys(entries).length,triggerNames.length);
  for (const name of triggerNames) {
    assert.deepEqual(entries['webhooks/'+name+'/api.imljson'],{
      condition:`{{and(body.version = 1, body.event = '${triggerSpecs[name].event}')}}`,output:'{{body}}',
    },name);
  }
});

test('native definitions expose the five event families and all Taskcup actions without embedded secrets',()=>{
  const zapier=createZapierApp('18.0.0');
  const make=makeDefinitions();
  const power=powerDefinitions('https://taskcup.test','https://relay.test','app-id');
  const workato=workatoDefinition();
  assert.equal(zapier.authentication.oauth2Config.enablePkce,true);
  assert.equal(make.connection.communication.authorize.qs.code_challenge_method,'S256');
  assert.equal(power.definition.securityDefinitions.oauth2.authorizationUrl,'https://relay.test/authorize');
  assert.equal(power.properties.properties.connectionParameters.token.oAuthSettings.identityProvider,'oauth2');
  assert.match(workato,/challenge_method: 'S256'/);
  for (const name of actionNames) {
    assert.ok(make.modules[name]);
    assert.ok(zapier.creates[name]??zapier.searches[name]);
    assert.match(workato,new RegExp(`    ${name}:`));
    assert.ok(Object.values(power.definition.paths).some(path=>JSON.stringify(path).includes(`"operationId":"${name}"`)));
  }
  for (const name of triggerNames) {
    assert.ok(zapier.triggers[name]);
    assert.ok(make.webhooks[name]?.attach);
    assert.equal(make.webhooks[name]?.attach.body.autoRenew,true,name);
    assert.equal(hookInput(name,'https://connector.test').autoRenew,true,name);
    assert.ok(make.webhooks[name]?.detach);
    assert.ok(make.webhooks[name]?.module.outputInterface.some(field=>field.name==='objects'));
    assert.match(workato,new RegExp(`    ${name}:`));
    assert.match(JSON.stringify(power.definition.paths['/api/connector/projects/{projectId}/'+name]),/x-ms-notification-content/);
    assert.match(JSON.stringify(power.definition.paths['/api/connector/projects/{projectId}/'+name]),/"autoRenew":\{"type":"boolean","enum":\[true\],"default":true/);
  }
  assert.match(workato,/autoRenew: true/);
  assert.match(workato,/\{ 'path' => "#\{path\}\/.*hook\['secret'\] \}\n\s+end,/);
  assert.deepEqual(make.webhooks.issueTransitioned?.attach.body,{url:'{{webhook.url}}',events:['issue.updated'],trigger:'issueTransitioned',autoRenew:true});
  assert.ok(make.modules.searchIssues?.outputInterface.some(field=>field.name==='nextCursor'));
  assert.match(JSON.stringify(power.definition.paths['/api/connector/projects/{projectId}/versionCreated']),/releases.changed/);
  assert.doesNotMatch(JSON.stringify(power.properties),/clientSecret|toa_|tor_|whsec_/);
});

test('Zapier actions send the current issue version, preserve a Taskcup conflict and map the TQL cursor',async t=>{
  const oldOrigin=process.env.TASKCUP_ORIGIN;
  process.env.TASKCUP_ORIGIN='https://taskcup.test';
  t.after(()=>{
    if (oldOrigin===undefined) delete process.env.TASKCUP_ORIGIN;
    else process.env.TASKCUP_ORIGIN=oldOrigin;
  });
  const observed:Array<{method:string|undefined;path:string|undefined;body:unknown}>=[];
  const fake=await start(t,createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer local-test-token');
    const data:Buffer[]=[];
    for await (const bytes of req) data.push(bytes);
    const text=Buffer.concat(data).toString();
    observed.push({method:req.method,path:req.url,body:text?JSON.parse(text):null});
    if (req.method==='PATCH') {
      res.writeHead(409,{'Content-Type':'application/json'}).end(JSON.stringify({error:{code:'CONFLICT',message:'Stale description'}}));
      return;
    }
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({items:[{id,key:'SHIP-25',title:'Приёмка тары'}],nextCursor:'cursor_2'}));
  }));
  const z={async request(options:{url:string;method:string;headers?:Record<string,string>;body?:string;params?:Record<string,unknown>}) {
    const target=new URL(options.url);
    assert.equal(target.origin,'https://taskcup.test');
    for (const [key,value] of Object.entries(options.params??{})) {
      if (typeof value==='string' || typeof value==='number') target.searchParams.set(key,String(value));
    }
    const response=await fetch(fake+target.pathname+target.search,{method:options.method,headers:options.headers,body:options.body});
    const data=await response.json();
    return {status:response.status,json:data,throwForStatus(){if (!response.ok) throw Error(data.error.code);}};
  }};
  const app=createZapierApp('18.0.0');
  const authData={access_token:'local-test-token'};
  await assert.rejects(app.creates.updateIssue!.operation.perform(z,{inputData:{issueKey:'SHIP-25',description:'Новая партия',descriptionVersion:3},authData}),/CONFLICT/);
  assert.deepEqual(observed[0],{method:'PATCH',path:'/api/issues/SHIP-25',body:{description:'Новая партия',descriptionVersion:3}});
  const q='title ~ "Приёмка тары"';
  const result=await app.searches.searchIssues!.operation.perform(z,{inputData:{q,limit:5},authData});
  assert.deepEqual(result,[{id,key:'SHIP-25',title:'Приёмка тары',nextCursor:'cursor_2'}]);
  const query=new URL(observed[1]!.path!,'https://taskcup.test');
  assert.equal(query.pathname,'/api/query/search');
  assert.equal(query.searchParams.get('q'),q);
  assert.equal(query.searchParams.get('limit'),'5');
});

test('n8n registers, verifies, renews and removes a signed release trigger against a local Taskcup fixture',async t=>{
  const requests:Array<{method:string|undefined;path:string|undefined;data:unknown}>=[];
  let autoRenew=false;
  const expiresAt=new Date(Date.now()+60_000).toISOString();
  const server=await start(t,createServer(async(req,res)=>{
    const parts:Buffer[]=[];
    for await (const bytes of req) parts.push(bytes);
    const contents=Buffer.concat(parts).toString();
    requests.push({method:req.method,path:req.url,data:contents?JSON.parse(contents):null});
    if (req.method==='DELETE') {res.writeHead(204).end();return;}
    const status=req.url?.endsWith('/refresh')?200:201;
    res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify({id:hookId,secret,expiresAt,autoRenew}));
  }));
  const node=new TaskcupTrigger();
  const state={};
  const url='https://n8n.test/webhook/548';
  const runtime={getWorkflowStaticData:()=>state,getCredentials:async()=>({origin:'https://taskcup.test'}),
    getNodeWebhookUrl:()=>url,getNodeParameter:(key:string)=>key==='projectId'?projectId:'versionCreated',
    helpers:{async httpRequestWithAuthentication(name:string,options:object){
      assert.equal(name,'taskcupOAuth2Api');
      const request=options as {method:string;url:string;body?:object};
      const response=await fetch(server+new URL(request.url).pathname,{method:request.method,body:request.body?JSON.stringify(request.body):undefined});
      return response.status===204?{}:await response.json();
    }},
  };
  assert.equal(await node.webhookMethods.default.checkExists.call(runtime),false);
  assert.equal(await node.webhookMethods.default.create.call(runtime),true);
  assert.deepEqual(requests[0],{method:'POST',path:'/api/oauth/projects/'+projectId+'/webhooks',
    data:{url,events:['releases.changed'],trigger:'versionCreated',autoRenew:true}});
  const time=new Date().toISOString();
  const body={version:1,event:'releases.changed',id,time,actor:null,objects:[{kind:'release',id:hookId,projectId,operation:'create'}]};
  const rawBody=Buffer.from(JSON.stringify(body));
  const stamp=Math.floor(Date.now()/1000);
  const signature='t='+stamp+',v1='+createHmac('sha256',secret).update(stamp+'.').update(rawBody).digest('hex');
  let responseCode=200;
  const delivery={...runtime,getRequestObject:()=>({rawBody,body,headers:{'x-taskcup-signature':signature}}),
    getResponseObject:()=>({status:(value:number)=>{responseCode=value;return {end(){return;}};}}),
  };
  await node.webhook.call({...delivery,getRequestObject:()=>({rawBody,body,headers:{'x-taskcup-signature':'invalid'}})});
  assert.equal(responseCode,401);
  assert.equal(requests.length,1);
  const output=await node.webhook.call(delivery);
  assert.equal(output.workflowData?.[0]?.[0]?.json.id,id+':'+hookId);
  assert.match(requests[1]!.path??'',/\/refresh$/);
  assert.deepEqual(requests[1]!.data,{autoRenew:true});
  responseCode=200;
  const replay=await new TaskcupTrigger().webhook.call(delivery);
  assert.equal(responseCode,401,'the same signed delivery is rejected');
  assert.deepEqual(replay,{noWebhookResponse:true});
  assert.equal(requests.length,2);
  assert.equal(await node.webhookMethods.default.delete.call(runtime),true);
  assert.equal(requests[2]!.method,'DELETE');
  assert.deepEqual(state,{});
  autoRenew=true;
  assert.equal(await node.webhookMethods.default.create.call(runtime),true);
  const beforeDelivery=requests.length;
  const managedOutput=await node.webhook.call(delivery);
  assert.equal(managedOutput.workflowData?.[0]?.[0]?.json.id,id+':'+hookId);
  assert.equal(requests.length,beforeDelivery);
  assert.equal(await node.webhookMethods.default.delete.call(runtime),true);
});

test('Power Platform relay binds PKCE and validates downstream client, issuer and callback against a local OAuth fixture',async t=>{
  const clientId='00000000-0000-4000-8000-000000000001';
  const clientSecret='local-integration-test';
  const powerRedirect='https://microsoft.test/custom/redirect';
  const code='toc_'+'Z'.repeat(43);
  const exchanges:URLSearchParams[]=[];
  let providerAvailable=true;
  const refreshToken='tor_'+'Y'.repeat(43);
  const fake=await start(t,createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await (const bytes of req) chunks.push(bytes);
    exchanges.push(new URLSearchParams(Buffer.concat(chunks).toString()));
    if (!providerAvailable) {
      res.writeHead(503,{'Content-Type':'application/json'}).end(JSON.stringify({error:'unavailable',details:'private upstream message'}));
      return;
    }
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({access_token:'session-fixture-token',
      refresh_token:refreshToken,expires_in:3600,scope:'read',private_value:'secret-must-not-cross-relay'}));
  }));
  const base=await start(t,oauthBroker({taskcup:'https://taskcup.test',origin:'https://relay.test',powerRedirect,clientId,clientSecret,key:randomBytes(32)},
    async (input,init)=>{
      const request=new URL(input instanceof Request?input.url:input);
      assert.equal(request.origin,'https://taskcup.test');
      return fetch(fake+request.pathname,init);
    }));
  const state='Power Platform process / Екатеринбург';
  const begin=async(redirect:string)=>fetch(base+'/authorize?'+new URLSearchParams({client_id:clientId,redirect_uri:redirect,response_type:'code',state}),{redirect:'manual'});
  assert.equal((await begin('https://private.test/callback')).status,400);
  const authorization=await begin(powerRedirect);
  assert.equal(authorization.status,303);
  const url=new URL(authorization.headers.get('location')!);
  assert.equal(url.searchParams.get('code_challenge_method'),'S256');
  assert.equal(url.searchParams.get('redirect_uri'),'https://relay.test/callback');
  const callback=async(issuer:string)=>fetch(base+'/callback?'+new URLSearchParams({state:url.searchParams.get('state')!,iss:issuer,code}),{redirect:'manual'});
  assert.equal((await callback('https://incorrect.test')).status,400);
  const response=await callback('https://taskcup.test');
  const redirect=new URL(response.headers.get('location')!);
  assert.equal(redirect.searchParams.get('state'),state);
  assert.notEqual(redirect.searchParams.get('code'),code);
  const redeem=async (password:string,packed:string)=>fetch(base+'/token',{method:'POST',body:new URLSearchParams({
    grant_type:'authorization_code',client_id:clientId,client_secret:password,redirect_uri:powerRedirect,code:packed,
  })});
  const packed=redirect.searchParams.get('code')!;
  assert.equal((await redeem('wrong',packed)).status,401);
  assert.equal((await redeem(clientSecret,'tampered'+packed)).status,400);
  assert.equal(exchanges.length,0);
  const authorized=await redeem(clientSecret,packed);
  assert.equal(authorized.status,200);
  const result=await authorized.json();
  assert.equal(result.access_token,'session-fixture-token');
  assert.equal(result.private_value,undefined);
  const upstream=exchanges[0];
  assert.ok(upstream);
  assert.equal(upstream.get('code'),code);
  assert.equal(createHash('sha256').update(upstream.get('code_verifier')!).digest('base64url'),url.searchParams.get('code_challenge'));

  const refresh=()=>fetch(base+'/token',{method:'POST',headers:{Authorization:'Basic '+Buffer.from(clientId+':'+clientSecret).toString('base64')},
    body:new URLSearchParams({grant_type:'refresh_token',refresh_token:refreshToken}),
  });
  providerAvailable=false;
  const unavailable=await refresh();
  assert.equal(unavailable.status,503);
  assert.deepEqual(await unavailable.json(),{error:'temporarily_unavailable'});
  providerAvailable=true;
  assert.equal((await refresh()).status,200);
  assert.equal(exchanges.at(-1)?.get('refresh_token'),refreshToken);
  assert.equal(exchanges.at(-1)?.get('code_verifier'),null);
});
