import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';
import {until} from './fixtures/webhooks';

test('Taskcup peer links bind the callback to the browser, exchange and rotate once, retry discovery and revoke on disconnect',async t=>{
  const old=process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST='127.0.0.1';
  t.after(()=>{if(old===undefined)delete process.env.OUTBOUND_ALLOWLIST;else process.env.OUTBOUND_ALLOWLIST=old;});
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const clientId=randomUUID();
  const siteId=randomUUID();
  const secret='synthetic-peer-client-secret';
  let challenge='',tokenCalls=0,lookups=0,revoked='';
  const tokens={access_token:'local-access',refresh_token:'local-refresh',token_type:'Bearer',expires_in:3600,scope:'read offline_access'};
  let barrier:{path:string;entered:boolean;wait:Promise<void>}|undefined;
  const server=createServer({key:await readFile('/certs/server.key'),cert:await readFile('/certs/server.pem')},async(req,res)=>{
    const json=(status:number,value:unknown)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));
    let body='';
    for await(const chunk of req) body+=chunk.toString();
    const data=new URLSearchParams(body);
    if(barrier && req.url===barrier.path) {
      barrier.entered=true;
      await barrier.wait;
    }
    if(req.url==='/api/oauth/accessible-resources'){
      lookups++;
      if(lookups===1)return json(503,{error:'temporarily_unavailable'});
      if(req.headers.authorization!=='Bearer '+tokens.access_token)return json(401,{});
      return json(200,[{id:siteId,name:'Склад',url:origin,scopes:['read'],private_details:'private-field'}]);
    }
    if(req.headers.authorization!=='Basic '+Buffer.from(clientId+':'+secret).toString('base64'))return json(401,{});
    if(req.url==='/api/oauth/revoke'){revoked=data.get('token')??'';return json(200,{});}
    if(req.url!=='/api/oauth/token')return json(404,{});
    tokenCalls++;
    if(data.get('grant_type')==='authorization_code'){
      if(data.get('code')!=='local-code'||createHash('sha256').update(data.get('code_verifier')??'').digest('base64url')!==challenge)
        return json(400,{error:'invalid_grant'});
    } else if(data.get('refresh_token')===tokens.refresh_token){
      tokens.refresh_token='rotated-refresh';
      tokens.access_token='rotated-access';
    } else return json(400,{error:'invalid_grant'});
    return json(200,tokens);
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const bound=server.address();
  assert.ok(bound && typeof bound==='object');
  const origin='https://127.0.0.1:'+bound.port;
  const admin='/admin/oauth/peers',personal='/profile/oauth/peers';
  const input={origin,name:'Складской трекер',clientId,secret,scopes:['read','offline_access']};
  await response(await f.request(f.viewer,admin,'POST',input),403);
  const peer=await response<{id:string;redirectUri:string;secretConfigured:boolean}>(await f.request(f.admin,admin,'POST',input),201);
  assert.equal(peer.redirectUri,'http://taskcup.test/api/oauth/peers/callback');
  assert.equal(peer.secretConfigured,true);
  assert.ok(!JSON.stringify(peer).includes(secret));
  const connect=await response<{url:string}>(await f.request(f.member,personal+'/'+peer.id+'/connect','POST',{}),201);
  const auth=new URL(connect.url);
  assert.equal(auth.origin,origin);
  assert.equal(auth.searchParams.get('code_challenge_method'),'S256');
  challenge=auth.searchParams.get('code_challenge')!;
  const callback=new URL(f.base+'/oauth/peers/callback');
  callback.search=new URLSearchParams({state:auth.searchParams.get('state')!,iss:origin,code:'local-code'}).toString();
  const visit=(cookie:string)=>fetch(callback,{redirect:'manual',headers:{cookie}});
  assert.equal((await visit(f.viewer.cookie)).status,400);
  const allowed=await visit(f.member.cookie);
  assert.equal(allowed.status,303);
  assert.equal((await visit(f.member.cookie)).status,400);
  const list=async(who=f.member)=>(await response<{items:{status:string;resources:unknown[]}[]}>(await f.request(who,personal),200)).items[0]!;
  const connected=await until(async()=>{const row=await list();return row.status==='connected'?row:undefined;},'peer connection',15_000);
  assert.deepEqual(connected.resources,[{id:siteId,name:'Склад',url:origin,scopes:['read']}]);
  assert.equal(tokenCalls,1);
  assert.ok(lookups>=2);
  assert.equal((await list(f.viewer)).status,'disconnected');
  const refresh=personal+'/'+peer.id+'/refresh';
  await response(await f.request(f.member,refresh,'POST',{}),204);
  await until(async()=>tokenCalls===2 && (await list()).status==='connected' || undefined,'rotated refresh');
  await response(await f.request(f.member,personal+'/'+peer.id,'DELETE'),204);
  assert.equal((await list()).status,'disconnected');
  await until(()=>revoked==='rotated-refresh'||undefined,'remote revocation');
  for(const phase of ['token','accessible-resources']) {
    await t.test('disabled and reactivated user during '+phase+' cannot recover remote access',async()=>{
      const {url}=await response<{url:string}>(await f.request(f.member,personal+'/'+peer.id+'/connect','POST',{}),201);
      const remote=new URL(url);
      challenge=remote.searchParams.get('code_challenge')!;
      callback.searchParams.set('state',remote.searchParams.get('state')!);
      revoked='';
      tokens.refresh_token='private-in-flight-'+phase;
      let release!:()=>void;
      barrier={path:'/api/oauth/'+phase,entered:false,wait:new Promise<void>(r=>{release=r;})};
      try{
        assert.equal((await visit(f.member.cookie)).status,303);
        await until(()=>barrier?.entered || undefined,'remote received '+phase);
        await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
        await f.db.pool.query('UPDATE users SET active=true WHERE id=$1',[f.member.id]);
        assert.equal((await list()).status,'disconnected');
      }finally{barrier=undefined;release();}
      await until(()=>revoked===tokens.refresh_token||undefined,'revocation after interrupted '+phase,20_000);
      assert.equal((await list()).status,'disconnected');
      assert.equal((await f.db.pool.query('SELECT FROM oauth_peer_links WHERE user_id=$1 AND NOT invalidated',[f.member.id])).rowCount,0);
    });
  }
  const audit=await f.db.pool.query("SELECT * FROM audit_entries WHERE action LIKE 'oauth.%'");
  for(const privateValue of [secret,tokens.refresh_token,tokens.access_token,'local-code'])
    assert.ok(!JSON.stringify(audit.rows).includes(privateValue));
});

test('peer configuration change invalidates pending authorization and rejects malformed origins and non-owner callbacks',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const admin='/admin/oauth/peers',personal='/profile/oauth/peers';
  const body={name:'Второй Taskcup',origin:'https://peer.example.test',clientId:randomUUID(),scopes:['read']};
  for (const origin of ['http://peer.example.test','https://peer.example.test/path','https://pw@peer.example.test'])
    await response(await f.request(f.admin,admin,'POST',{...body,origin}),400);
  const peer=await response<{id:string}>(await f.request(f.admin,admin,'POST',body),201);
  const path=personal+'/'+peer.id;
  const {url}=await response<{url:string}>(await f.request(f.member,path+'/connect','POST',{}),201);
  await response(await f.request(f.viewer,admin+'/'+peer.id,'PATCH',{enabled:false}),403);
  await response(await f.request(f.admin,admin+'/'+peer.id,'PATCH',{enabled:false}),200);
  const state=new URL(url).searchParams.get('state')!;
  const callback='/oauth/peers/callback?'+new URLSearchParams({state,iss:body.origin,code:'unused'});
  await response(await f.request(f.member,callback),400);
  const denied=await response(await f.request(f.member,path+'/connect','POST',{}),404);
  assert.deepEqual(await response(await f.request(f.member,personal+'/'+randomUUID()+'/connect','POST',{}),404),denied);
  await response(await f.request(f.admin,admin+'/'+peer.id,'DELETE'),204);
});
