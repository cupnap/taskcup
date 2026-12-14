import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {createServer,IncomingMessage} from 'node:http';
import {Socket} from 'node:net';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {AccessService,ApiError,requireMcpProject,tokenHash} from '../src/core';
import type {AccessPolicySettings,Issue} from '@taskcup/shared';

test('trusted proxy IP policy covers browser, public API and service credentials and uses the socket peer without proxy trust',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t,{TRUSTED_PROXY_HOST:'127.0.0.1'});
  await f.db.pool.query("UPDATE policy_settings SET ip_allowlist=ARRAY['192.0.2.0/24','2001:db8:12::/48']");
  const secret='trk_'+randomBytes(32).toString('base64url');
  const {rows:[bot]}=await f.db.pool.query("INSERT INTO users(name,email,service_account) VALUES('Сверка','ip@service.invalid',true) RETURNING id");
  await f.db.pool.query("INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at) VALUES($1,$2,'Сверка',ARRAY['read'],now()+interval '1 day')",[bot.id,tokenHash(secret)]);
  const bearer=(ip:string)=>fetch(f.base+'/projects',{headers:{authorization:'Bearer '+secret,'x-forwarded-for':ip}});
  assert.equal((await bearer('192.0.2.4')).status,200);
  assert.equal((await bearer('203.0.113.4')).status,403);
  for (const path of ['/profile','/auth/setup','/policies/admission']) {
    const denied=await fetch(f.base+path,{headers:{cookie:f.viewer.cookie,'x-forwarded-for':'192.0.2.12, 198.51.100.17'}});
    assert.equal(denied.status,403,path);
  }
  for (const ip of ['192.0.2.19','2001:db8:12::127'])
    assert.equal((await fetch(f.base+'/profile',{headers:{cookie:f.viewer.cookie,'x-forwarded-for':ip}})).status,200);
  delete process.env.TRUSTED_PROXY_HOST;
  assert.equal((await fetch(f.base+'/profile',{headers:{cookie:f.viewer.cookie,'x-forwarded-for':'192.0.2.19'}})).status,403);
});

test('security headers protect successful responses and validation failures',async t=>{
  const f=await issueFixture(t);
  for (const path of ['/profile','/projects/invalid','/missing-route']) {
    const headers=(await f.request(f.viewer,path)).headers;
    assert.equal(headers.get('x-content-type-options'),'nosniff');
    assert.equal(headers.get('x-frame-options'),'SAMEORIGIN');
    assert.equal(headers.get('referrer-policy'),'no-referrer');
    assert.match(headers.get('strict-transport-security')??'',/max-age=\d+/);
    assert.match(headers.get('content-security-policy')??'',/frame-ancestors 'self'/);
  }
});

test('outgoing domain restrictions apply before each connection including a redirected manifest',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'localhost,127.0.0.1'});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const hits:string[]=[];
  const server=createServer((req,res)=>{
    hits.push(req.url!);
    if (req.url==='/start') res.writeHead(302,{location:'http://127.0.0.1:'+port+'/manifest'}).end();
    else res.end(JSON.stringify({schemaVersion:1,kind:'static',key:'sheets',name:'Таблицы',author:'Редактор',version:'1.0.0',
      description:'Формы расчётов',scopes:[],events:[],modules:[]}));
  });
  await new Promise<void>(resolve=>server.listen(0,'::',resolve));
  t.after(()=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());}));
  const bound=server.address();
  assert.ok(bound&&typeof bound==='object');
  const port=bound.port;
  const preview=()=>f.request(f.admin,'/admin/plugins/preview','POST',{url:'http://localhost:'+port+'/start'});
  await f.db.pool.query("UPDATE policy_settings SET outgoing_domains=ARRAY['localhost']");
  assert.equal((await preview()).status,400);
  assert.deepEqual(hits,['/start']);
  await f.db.pool.query("UPDATE policy_settings SET outgoing_domains=ARRAY['localhost','127.0.0.1']");
  assert.equal((await preview()).status,201);
  assert.deepEqual(hits,['/start','/start','/manifest']);
});

test('classification coverage, overlapping exceptions, CSV, TQL and attachment downloads follow current policy',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const other=await f.project('WHARF');
  for (const p of [f.main,other])
    await response(await f.request(f.admin,'/projects/'+p.id+'/issues','POST',{title:'Счета за буксировку '+p.key}),201);
  const path='/projects/'+f.main.id+'/classification';
  await response(await f.request(f.member,path,'PUT',{classification:'restricted'}),403);
  await response(await f.request(f.admin,path,'PUT',{classification:'restricted'}),200);
  const settings=await response<AccessPolicySettings>(await f.request(f.admin,'/admin/policies'),200);
  const rule={name:'Персональные данные',blocks:['attachments','export','mcp'],projectIds:[],classifications:['restricted'],exceptProjectIds:[]};
  await response(await f.request(f.admin,'/admin/policies','PUT',{...settings,dataRules:[rule,{...rule,classifications:[],exceptProjectIds:[f.main.id,other.id]}]}),200);
  const coverage='/projects/'+f.main.id+'/policy-coverage';
  assert.deepEqual((await response<{blocks:string[]}>(await f.request(f.member,coverage),200)).blocks.sort(),['attachments','export','mcp']);
  await response(await f.request(f.outsider,coverage),404);
  const csv=await f.request(f.admin,'/query/export?columns=key,title');
  assert.equal(csv.status,200);
  const contents=await csv.text();
  assert.match(contents,/WHARF-1/);
  assert.doesNotMatch(contents,/SHIP-1/);
  const q='classification = restricted ORDER BY classification';
  const result=await response<{items:Issue[]}>(await f.request(f.admin,'/query/search?'+new URLSearchParams({q})),200);
  assert.deepEqual(result.items.map(row=>row.key),['SHIP-1']);
  const form=new FormData();
  form.append('file',new Blob(['Соглашение по отгрузкам']),'Договор.txt');
  const file=await response<{id:string}>(await fetch(f.base+'/issues/SHIP-1/attachments',{method:'POST',
    headers:{origin:'http://taskcup.test','x-taskcup-request':'1',cookie:f.admin.cookie},body:form}),201);
  const download='/issues/SHIP-1/attachments/'+file.id;
  assert.equal((await f.request(f.viewer,download)).status,404);
  await response(await f.request(f.admin,path,'PUT',{classification:'internal'}),200);
  assert.equal(await (await f.request(f.viewer,download)).text(),'Соглашение по отгрузкам');
});

test('site application credentials respect selected app and spreadsheet rules on cards, search and project lists',async t=>{
  const f=await issueFixture(t);
  const other=await f.project('WHARF');
  for(const p of [f.main,other]) await response(await f.request(f.admin,'/projects/'+p.id+'/issues','POST',{title:'План '+p.key}),201);
  const secret='trk_'+randomBytes(32).toString('base64url');
  const {rows:[bot]}=await f.db.pool.query("INSERT INTO users(name,email,service_account) VALUES('Таблицы','sheets@service.invalid',true) RETURNING id");
  const {rows:[token]}=await f.db.pool.query("INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at) VALUES($1,$2,'Отчёты',ARRAY['read'],now()+interval '1 day') RETURNING id",[bot.id,tokenHash(secret)]);
  await f.db.pool.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id)
    VALUES($1,'sheets',$2,true,$3,$4)`,[randomUUID(),{scopes:['read'],dataAccess:'spreadsheet'},bot.id,token.id]);
  const get=(path:string)=>fetch(f.base+path,{headers:{authorization:'Bearer '+secret}});
  for(const block of ['apps','spreadsheets']) {
    const rule={name:'Личные данные',blocks:[block],projectIds:[f.main.id],classifications:[],exceptProjectIds:[],appKeys:['sheets']};
    await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([rule])]);
    await response(await get('/issues/SHIP-1'),404);
    await response(await get('/issues/WHARF-1'),200);
    const search=await response<{items:Issue[]}>(await get('/query/search'),200);
    assert.deepEqual(search.items.map(row=>row.key),['WHARF-1']);
    const projects=await response<{items:{id:string}[]}>(await get('/projects'),200);
    assert.deepEqual(projects.items.map(row=>row.id),[other.id]);
    await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([{...rule,exceptProjectIds:[f.main.id]}])]);
    await response(await get('/issues/SHIP-1'),200);
  }
});

test('MCP project admission intersects network policy, project visibility and data coverage',async t=>{
  const f=await issueFixture(t);
  const access=f.app.get(AccessService);
  const viewer=(await access.authenticate(f.viewer.cookie))!;
  const outsider=(await access.authenticate(f.outsider.cookie))!;
  const socket=new Socket();
  t.after(()=>{socket.destroy();});
  Object.defineProperty(socket,'remoteAddress',{value:'127.0.0.1'});
  const req=new IncomingMessage(socket);
  const enter=(actor=viewer)=>requireMcpProject(f.db.pool,access,req,actor,f.main.id);
  await enter();
  const status=(code:number)=>(e:unknown)=>e instanceof ApiError && e.getStatus()===code;
  await assert.rejects(enter(outsider),status(404));
  const rule={name:'Служебные материалы',blocks:['mcp'],projectIds:[f.main.id],exceptProjectIds:[],classifications:[]};
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([rule])]);
  await assert.rejects(enter(),status(404));
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([{...rule,exceptProjectIds:[f.main.id]}])]);
  await enter();
  await f.db.transaction(async ({client,publish})=>{
    const {rows:[settings]}=await client.query("UPDATE policy_settings SET ip_allowlist=ARRAY['10.0.0.0/8'],version=version+1 RETURNING version");
    publish({type:'policies.settings.changed',payload:{version:settings.version}});
  });
  await until(async ()=>{try {await enter();} catch (e) {if (status(403)(e)) return true;throw e;}},'MCP observes policy change');
});
