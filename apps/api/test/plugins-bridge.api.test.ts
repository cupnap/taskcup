import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHmac,hkdfSync} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture,rejected,response} from './issues-fixture';
import {SecretStore} from '../src/modules/secrets';
import {tokenHash} from '../src/core';
import type {PluginManifest} from '@taskcup/shared';

test('plugin frames require visible context; bridge requests intersect user permissions and consented scopes',async t=>{
  const f=await issueFixture(t);
  const issue=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Поставка чертежей'}),201);
  const id=randomUUID();
  const serviceToken='trk_'+randomBytes(32).toString('base64url');
  const {rows:[bot]}=await f.db.pool.query("INSERT INTO users(name,email,service_account) VALUES('Панель','panel@service.invalid',true) RETURNING id");
  const {rows:[token]}=await f.db.pool.query("INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at) VALUES($1,$2,'Документы',ARRAY['read'],now()+interval '1 day') RETURNING id",[bot.id,tokenHash(serviceToken)]);
  const manifest:PluginManifest={kind:'remote',schemaVersion:1,key:'docs',name:'Документы',author:'Редакция',version:'1.0.0',description:'Тест',scopes:['read'],events:[],baseUrl:'https://docs.example.test',
    modules:[{slot:'issue.panel',key:'summary',title:{ru:'Сводка',en:'Summary',ja:'配送状況の概要'},url:'/summary.html'},
      {slot:'issue.link',key:'preview',title:{ru:'Просмотр',en:'Preview'},url:'/preview.html',link:{origin:'https://recordings.example.test',pathPrefix:'/share/'}}]};
  await f.db.pool.query('INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id,project_ids) VALUES($1,$2,$3,true,$4,$5,ARRAY[$6::uuid])',[id,manifest.key,manifest,bot.id,token.id,f.main.id]);
  const secret='issued only to the remote service';
  await f.app.get(SecretStore).put(f.db.pool,{namespace:'plugin-signing',reference:id},secret);
  const grants=new Map<string,string>();
  function bridge(user:typeof f.admin,path:string,method='GET',body?:unknown){
    return fetch(f.base+path,{method,headers:{...(grants.has(user.id)?{'x-taskcup-plugin-grant':grants.get(user.id)!}:{}),cookie:user.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','x-taskcup-plugin':id,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  }
  const path='/issues/'+issue.key;
  await response(await bridge(f.member,path),403); // An installation UUID alone cannot authorize a bridge call.
  const query='?slot=issue.panel&projectId='+f.main.id+'&issueId='+issue.id;
  await response(await f.request(f.member, '/profile', 'PATCH', {name:'田中 玲',language:'ja',theme:'system'}),200);
  const linkQuery='/plugins/modules'+query.replace('issue.panel','issue.link');
  await response(await f.request(f.outsider,linkQuery),404);
  const preview=await response<{items:{key:string;link:{origin:string;pathPrefix:string}}[]}>(await f.request(f.member,linkQuery),200);
  assert.equal(preview.items.length,1);
  assert.equal(preview.items[0]!.key,'preview');
  assert.deepEqual(preview.items[0]!.link,{origin:'https://recordings.example.test',pathPrefix:'/share/'});
  await response(await f.request(f.outsider,'/plugins/modules'+query),404);
  await response(await f.request(f.member,'/plugins/modules?slot=nope'),400);
  type Rendered={items:{key:string;url:string;contextToken:string;bridgeGrant:string}[]};
  const {items:[item]}=await response<Rendered>(await f.request(f.member,'/plugins/modules'+query),200);
  const {items:[viewerItem]}=await response<Rendered>(await f.request(f.viewer,'/plugins/modules'+query),200);
  function remote(user:typeof f.admin,grant:string,operation='pages.list',installation:string=id) {
    return fetch(f.base+'/plugins/remote/'+installation,{method:'POST',headers:{cookie:user.cookie,origin:'http://taskcup.test',
      'x-taskcup-request':'1','x-taskcup-plugin-grant':grant,'content-type':'application/json'},body:JSON.stringify({operation})});
  }
  await response(await remote(f.member,'invalid'),403);
  await response(await remote(f.member,item!.bridgeGrant,'../../wrong'),400);
  await response(await remote(f.member,item!.bridgeGrant,'pages.list','bad-id'),400);
  const ticket=await response<{url:string;token:string}>(await remote(f.member,item!.bridgeGrant),200);
  assert.equal(ticket.url,'https://docs.example.test/bridge/pages.list');
  function verifyTicket(token:string) {
    const [head,body,mac]=token.split('.');
    assert.equal(mac,createHmac('sha256',Buffer.from(hkdfSync('sha256',secret,'','taskcup/plugins/v1/context',32)))
      .update(head+'.'+body).digest('base64url'));
    return JSON.parse(Buffer.from(body!,'base64url').toString());
  }
  const remoteClaims=verifyTicket(ticket.token);
  assert.deepEqual({kind:remoteClaims.kind,sub:remoteClaims.sub,operation:remoteClaims.operation,permissions:remoteClaims.permissions,
    projectId:remoteClaims.projectId,issueId:remoteClaims.issueId},
  {kind:'bridge',sub:f.member.id,operation:'pages.list',permissions:[],projectId:f.main.id,issueId:issue.id});
  assert.equal(remoteClaims.exp-remoteClaims.iat,30);
  grants.set(f.member.id,item!.bridgeGrant);
  grants.set(f.viewer.id,viewerItem!.bridgeGrant);
  await response(await bridge(f.member,path,'PATCH',{title:'Изменено'}),403);
  assert.equal((await response<{title:string}>(await bridge(f.member,path),200)).title,'Поставка чертежей');
  grants.set(f.outsider.id,item!.bridgeGrant);
  await response(await bridge(f.outsider,path),403);
  const privateProject=await f.project('PRIV',f.outsider);
  const hidden=await response<{key:string}>(await f.request(f.outsider,'/projects/'+privateProject.id+'/issues','POST',{title:'Внутреннее согласование'}),201);
  await response(await bridge(f.member,'/issues/'+hidden.key),404);
  await response(await bridge(f.member,'/profile/tokens'),403);
  assert.equal(item!.key,'summary');
  const [header,payload,signature]=item!.contextToken.split('.');
  assert.equal(signature,createHmac('sha256',Buffer.from(hkdfSync('sha256',secret,'','taskcup/plugins/v1/context',32))).update(header+'.'+payload).digest('base64url'));
  const claims=JSON.parse(Buffer.from(payload!,'base64url').toString());
  assert.deepEqual(Object.keys(claims).sort(),['aud','exp','iat','installationId','iss','locale','sub'].sort());
  assert.equal(claims.locale,'ja');
  assert.equal(claims.aud,'docs'); assert.equal(claims.sub,f.member.id);
  assert.ok(claims.exp-claims.iat<=300 && claims.exp>Date.now()/1000);
  const frame=await f.request(f.member,item!.url.slice(4));
  assert.equal(frame.status,200);
  const html = await frame.text();
  assert.match(html, /^<!doctype html><html lang="ja">/);
  assert.match(html, /title="配送状況の概要"/);
  assert.match(frame.headers.get('content-security-policy')??'',/frame-src https:\/\/docs\.example\.test\/summary\.html/);
  assert.match(frame.headers.get('content-security-policy')??'',/sandbox allow-scripts allow-forms allow-popups$/);
  assert.match(html,/<iframe sandbox="allow-scripts allow-forms allow-popups" credentialless/);
  await f.db.pool.query('UPDATE api_tokens SET scopes=ARRAY[\'write\'] WHERE id=$1',[token.id]);
  await f.db.pool.query("UPDATE plugin_installations SET manifest=jsonb_set(manifest,'{scopes}','[\"write\"]') WHERE id=$1",[id]);
  const actorTicket=await response<{token:string}>(await remote(f.member,item!.bridgeGrant),200);
  const approved=verifyTicket(actorTicket.token);
  assert.deepEqual(approved.permissions,['issue.edit','issue.comment']);
  const live=(permission:string,receipt=approved.receipt)=>fetch(f.base+'/plugins/remote/verify',{method:'POST',
    headers:{authorization:'Bearer '+serviceToken,'content-type':'application/json'},body:JSON.stringify({receipt,permission})});
  await response(await live('issue.edit'),204);
  await response(await live('releases.manage'),404);
  await response(await live('issue.edit','not a receipt'),400);
  await response(await bridge(f.viewer,path,'PATCH',{title:'Изменено'}),403);
  await response(await bridge(f.member,path,'PATCH',{title:'Изменено'}),200);
  await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE user_id=$1 AND project_id=$2",[f.member.id,f.main.id]);
  await response(await live('issue.edit'),404);
  await f.db.pool.query("UPDATE project_members SET role='member' WHERE user_id=$1 AND project_id=$2",[f.member.id,f.main.id]);
  await response(await live('issue.edit'),204);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.viewer.id]);
  await response(await remote(f.viewer,viewerItem!.bridgeGrant),404);
  await response(await bridge(f.viewer,path),404);
  await f.db.pool.query('UPDATE plugin_installations SET enabled=false WHERE id=$1',[id]);
  await response(await live('issue.edit'),401);
  await response(await remote(f.member,item!.bridgeGrant),404);
  await response(await f.request(f.member,item!.url.slice(4)),404);
  await response(await bridge(f.member,path),401);
});

test('bridge requests keep the user session security: WebSudo, mandatory two-step verification and background activity',async t=>{
  const f=await issueFixture(t);
  const issue=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Акт сверки поставок'}),201);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const id=randomUUID();
  const {rows:[bot]}=await f.db.pool.query<{id:string}>("INSERT INTO users(name,email,service_account) VALUES('Журнал','journal@service.invalid',true) RETURNING id");
  const {rows:[token]}=await f.db.pool.query<{id:string}>("INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at) VALUES($1,$2,'Журнал',ARRAY['read','system:admin'],now()+interval '1 day') RETURNING id",[bot!.id,randomUUID()]);
  const manifest:PluginManifest={kind:'remote',schemaVersion:1,key:'journal',name:'Журнал',author:'Безопасность',version:'1.0.0',description:'Тест',scopes:['read','system:admin'],events:[],baseUrl:'https://journal.example.test',
    modules:[{slot:'issue.panel',key:'audit',title:{ru:'Журнал',en:'Journal'},url:'/audit.html'}]};
  await f.db.pool.query('INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id) VALUES($1,$2,$3,true,$4,$5)',[id,manifest.key,manifest,bot!.id,token!.id]);
  await f.app.get(SecretStore).put(f.db.pool,{namespace:'plugin-signing',reference:id},'journal signing secret');
  await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=5,idle_minutes=15');
  type Rendered={items:{bridgeGrant:string}[]};
  const {items:[item]}=await response<Rendered>(await f.request(f.admin,'/plugins/modules?slot=issue.panel&projectId='+f.main.id+'&issueId='+issue.id),200);
  const bridge=(path:string,headers:Record<string,string>={},method='GET',body?:unknown)=>fetch(f.base+path,{method,body:body===undefined?undefined:JSON.stringify(body),
    headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json','x-taskcup-plugin':id,'x-taskcup-plugin-grant':item!.bridgeGrant,...headers}});
  await rejected(await f.request(f.admin,'/admin/audit'),403,'ADMIN_VERIFICATION_REQUIRED');
  await rejected(await bridge('/admin/audit'),403,'FORBIDDEN');
  await rejected(await bridge('/admin/workflow-schemes'),403,'ADMIN_VERIFICATION_REQUIRED');
  await rejected(await bridge('/service-accounts/'+bot!.id+'/tokens',{},'POST',{name:'Ручной выпуск',scopes:['read'],days:30}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,'/service-accounts/'+bot!.id+'/tokens','POST',{name:'Ручной выпуск',scopes:['read'],days:30}),403,'ADMIN_VERIFICATION_REQUIRED');
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()+interval '5 minutes' WHERE user_id=$1",[f.admin.id]);
  await response(await f.request(f.admin,'/admin/audit'),200);
  await rejected(await bridge('/admin/audit'),403,'FORBIDDEN');
  await response(await bridge('/admin/workflow-schemes'),200);
  const lastSeen=async()=>(await f.db.pool.query<{stamp:Date}>('SELECT last_seen_at AS stamp FROM sessions WHERE user_id=$1',[f.admin.id])).rows[0]!.stamp;
  const stale=(await f.db.pool.query<{stamp:Date}>("UPDATE sessions SET last_seen_at=now()-interval '14 minutes' WHERE user_id=$1 RETURNING last_seen_at AS stamp",[f.admin.id])).rows[0]!.stamp;
  await response(await bridge('/issues/'+issue.key,{'x-taskcup-background':'1'}),200);
  assert.deepEqual(await lastSeen(),stale);
  await response(await bridge('/issues/'+issue.key),200);
  assert.ok(await lastSeen()>stale);
  await f.db.pool.query("UPDATE sessions SET last_seen_at=now()-interval '16 minutes' WHERE user_id=$1",[f.admin.id]);
  await rejected(await bridge('/issues/'+issue.key,{'x-taskcup-background':'1'}),401,'UNAUTHENTICATED');
  const {items:[memberItem]}=await response<Rendered>(await f.request(f.member,'/plugins/modules?slot=issue.panel&projectId='+f.main.id+'&issueId='+issue.id),200);
  const memberBridge=()=>fetch(f.base+'/issues/'+issue.key,{headers:{cookie:f.member.cookie,'x-taskcup-plugin':id,'x-taskcup-plugin-grant':memberItem!.bridgeGrant}});
  await response(await memberBridge(),200);
  const group=randomUUID();
  await f.db.pool.query('INSERT INTO permission_groups(id,name) VALUES($1,$2)',[group,'Обязательная двухэтапная проверка']);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group,f.member.id]);
  await f.db.pool.query('INSERT INTO account_security_mfa_groups(group_id) VALUES($1)',[group]);
  await rejected(await memberBridge(),401,'UNAUTHENTICATED');
  await f.db.pool.query('UPDATE sessions SET mfa_verified=true WHERE user_id=$1',[f.member.id]);
  await response(await memberBridge(),200);
});
