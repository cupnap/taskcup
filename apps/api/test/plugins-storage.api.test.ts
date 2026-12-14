import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {SecretStore} from '../src/modules/secrets';
import {tokenHash} from '../src/core';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';
import type {AuditEntry} from '@taskcup/shared';

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  async function plugin(key:string,scopes=['write'],extensions={}) {
    const account=await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Модуль '+key}),201);
    const token=await response<{id:string;secret:string}>(await f.request(f.admin,'/service-accounts/'+account.id+'/tokens','POST',{name:'Доступ '+key,scopes}),201);
    await response(await f.request(f.admin,'/projects/'+f.main.id+'/members','POST',{userId:account.id,role:'member'}),201);
    const id=randomUUID();
    const manifest={schemaVersion:1,key,version:'1.0.0',kind:'remote',baseUrl:'https://example.test',scopes,events:[],modules:[{slot:'project.tab',key:'stock',url:'/index.html',title:{ru:'Склад',en:'Stock'}}],name:key,author:'Отдел снабжения',description:'',...extensions};
    await f.db.pool.query('INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id,project_ids) VALUES($1,$2,$3,true,$4,$5,ARRAY[$6::uuid])',
      [id,key,manifest,account.id,token.id,f.main.id]);
    await f.app.get(SecretStore).put(f.db.pool,{namespace:'plugin-signing',reference:id},'shared test signing secret');
    const path='/plugins/storage/';
    async function grant(user:IssueTestUser) {
      const res=await f.request(user,'/plugins/modules?slot=project.tab&projectId='+f.main.id);
      if (res.status===404) return undefined;
      const list=await response<{items:{installationId:string;bridgeGrant?:string}[]}>(res,200);
      return list.items.find(item=>item.installationId===id)?.bridgeGrant;
    }
    async function request(route:string,method='GET',body?:unknown,user?:IssueTestUser,capability?:string|null) {
      const headers=new Headers({'content-type':'application/json'});
      if (user) {
        headers.set('cookie',user.cookie); headers.set('x-taskcup-plugin',id);
        const proof=capability===undefined?await grant(user):capability;
        if (proof) headers.set('x-taskcup-plugin-grant',proof);
        headers.set('origin','http://taskcup.test'); headers.set('x-taskcup-request','1');
      } else headers.set('authorization','Bearer '+token.secret);
      return fetch(f.base+route,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    }
    return {id,key,token,account,path,request,grant};
  }
  return {...f,plugin};
}

test('indexed plugin records validate attributes, isolate installations and compare write revisions',async t=>{
  const f=await fixture(t);
  const extensions={entities:[{key:'delivery',attributes:{warehouse:'string',received:'boolean',amount:'integer',notes:'any'},
    indexes:[{key:'by-warehouse',fields:['warehouse','received']}]}]};
  const first=await f.plugin('deliveries',['write'],extensions), second=await f.plugin('dispatch',['write'],extensions);
  const records='/plugins/entities/delivery';
  const entry={value:{warehouse:'Склад №3',received:true,amount:75,notes:['Принято',null,3]}};
  await response(await f.request(f.admin,records+'/batch01'),403);
  await response(await first.request(records+'/bad.key','PUT',entry),400);
  await response(await first.request(records+'/batch01','PUT',{value:{...entry.value,amount:'75'}}),400);
  const item=await response<{revision:string;value:unknown}>(await first.request(records+'/batch01','PUT',entry),200);
  assert.deepEqual(item.value,entry.value);
  assert.match(item.revision,/^[0-9a-f-]{36}$/);
  await response(await second.request(records+'/batch01'),404);
  await response(await first.request(records+'/batch02','PUT',{value:{...entry.value,amount:8}}),200);
  const filter={index:'by-warehouse',matches:['Склад №3',true],limit:1};
  const page=await response<{items:{key:string}[];nextCursor:string}>(await first.request(records+'/query','POST',filter),200);
  assert.deepEqual(page.items.map(row=>row.key),['batch01']);
  assert.ok(page.nextCursor);
  const next=await response<{items:{key:string}[]}>(await first.request(records+'/query','POST',{...filter,cursor:page.nextCursor}),200);
  assert.deepEqual(next.items.map(row=>row.key),['batch02']);
  await response(await first.request(records+'/query','POST',{...filter,matches:['Склад №3','true']}),400);
  const writes=await Promise.all([1,2].map(amount=>first.request(records+'/batch01','PUT',
    {revision:item.revision,value:{...entry.value,received:false,amount}})));
  assert.deepEqual(writes.map(result=>result.status).sort(),[200,409]);
  const remaining=await response<{items:{key:string}[]}>(await first.request(records+'/query','POST',filter),200);
  assert.deepEqual(remaining.items.map(row=>row.key),['batch02']);
});

test('plugin KV isolates installations and attributes bearer and bridge changes to their actual actors',async t=>{
  const f=await fixture(t);
  const first=await f.plugin('warehouse'),second=await f.plugin('readonly',['read']);
  const key=first.path+'bin-1', value={title:'Учёт «Северный склад»',tags:['',null,17],note:'\u0000'};
  await response(await first.request(key,'PUT',{value}),204);
  assert.deepEqual(await response(await first.request(key,'GET',undefined,f.member),200),{value});
  await response(await second.request(key),404);
  await response(await first.request(key,'GET',undefined,f.outsider),403);
  await response(await first.request(key,'PUT',{value:null},f.viewer),204);
  await response(await second.request(key,'PUT',{value:null}),204);
  await response(await second.request(key,'PUT',{value:'Данные второй установки'},f.viewer),204);
  assert.deepEqual(await response(await second.request(key),200),{value:'Данные второй установки'});
  await response(await first.request(first.path+'invalid.key','PUT',{value:true}),400);
  await response(await first.request(key,'PUT',{}),400);
  await response(await first.request(key,'PUT',{value:'',extra:1}),400);
  await response(await f.request(f.admin,key),403);
  await response(await first.request(key,'DELETE',undefined,f.member),204);
  await response(await first.request(key),404);
  const journal=await response<{items:AuditEntry[]}>(await f.request(f.admin,'/admin/audit?action=plugins.storage.write'),200);
  assert.deepEqual(journal.items.filter(e=>e.pluginKey===first.key).map(e=>[e.actorId,e.via,e.credentialId,e.pluginKey]),
    [[f.member.id,'plugin',first.token.id,first.key],[f.viewer.id,'plugin',first.token.id,first.key],[first.account.id,'plugin',first.token.id,first.key]]);
  assert.ok(journal.items.every(e=>e.projectId===f.main.id && (e.objectId===first.id || e.objectId===second.id)));
  assert.ok(!JSON.stringify(journal).includes('Северный склад'));
  assert.ok(!JSON.stringify(journal).includes(first.token.secret));
  await response(await first.request(key,'PUT',{value:'последняя запись'}),204);
  await response(await f.request(f.admin,'/admin/plugins/'+first.key,'DELETE',{confirm:true}),202);
  await response(await first.request(key),401);
  assert.equal((await f.db.pool.query('SELECT FROM plugin_storage WHERE installation_id=$1',[first.id])).rowCount,0);
});

test('concurrent plugin KV writes respect byte quota, overwrite and deletion release capacity',async t=>{
  const f=await fixture(t);
  const plugin=await f.plugin('stock');
  const value='я'.repeat(30000);
  const results=await Promise.all(Array.from({length:24},(_,i)=>plugin.request(plugin.path+i,'PUT',{value})));
  const accepted=results.flatMap((r,i)=>r.status===204?[i]:[]);
  assert.equal(accepted.length,17);
  assert.ok(results.every(r=>r.status===204 || r.status===413));
  await response(await plugin.request(plugin.path+accepted[0],'PUT',{value:''}),204);
  await response(await plugin.request(plugin.path+'next','PUT',{value}),204);
  await response(await plugin.request(plugin.path+accepted[1],'DELETE'),204);
  await response(await plugin.request(plugin.path+'last','PUT',{value}),204);
  await response(await plugin.request(plugin.path+'huge','PUT',{value:'Ж'.repeat(34000)}),413);
});

test('disabled installation rejects its reactivated service account, consent caps a wider credential',async t=>{
  const f=await fixture(t);
  const plugin=await f.plugin('dispatch',['read']);
  await f.db.pool.query("UPDATE api_tokens SET scopes=ARRAY['write'] WHERE id=$1",[plugin.token.id]);
  await response(await plugin.request(f.list),200);
  await response(await plugin.request(f.list,'POST',{title:'Изменение вне согласованных областей'}),403);
  await f.db.pool.query('UPDATE plugin_installations SET enabled=false WHERE id=$1',[plugin.id]);
  await response(await plugin.request('/projects'),401);
});

test('bearer and bridge share one queued rate budget across users and token rotation',async t=>{
  for (const [key,value] of Object.entries({TOKEN_RATE_LIMIT:'2',TOKEN_RATE_WINDOW_MS:'3000',TOKEN_RATE_WAIT_MS:'100'})) {
    const old=process.env[key]; process.env[key]=value;
    t.after(()=>{if (old===undefined) delete process.env[key]; else process.env[key]=old;});
  }
  const f=await fixture(t);
  const plugin=await f.plugin('quota');
  await response(await plugin.request('/projects'),200);
  await response(await plugin.request('/projects','GET',undefined,f.member),200);
  const token=await f.db.pool.query<{id:string}>(`INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
    VALUES($1,'Новая версия',ARRAY['write'],now()+interval '1 day',$2) RETURNING id`,[plugin.account.id,tokenHash('trk_'+randomBytes(32).toString('base64url'))]);
  await f.db.pool.query('UPDATE plugin_installations SET token_id=$2 WHERE id=$1',[plugin.id,token.rows[0]!.id]);
  const start=performance.now();
  const exhausted=await plugin.request('/projects','GET',undefined,f.admin);
  await response(exhausted,429);
  assert.ok(performance.now()-start>=85);
  assert.ok(Number(exhausted.headers.get('retry-after'))>0);
  await response(await plugin.request('/projects'),401);
});

test('bridge storage requires proof of a currently visible module bound to its session and version', async t=>{
  const f=await fixture(t);
  const plugin=await f.plugin('inventory');
  const key=plugin.path+'operator';
  await response(await plugin.request(key,'PUT',{value:'Диспетчерская'}),204);
  await response(await plugin.request(key,'GET',undefined,f.member,null),403);
  const proof=await plugin.grant(f.member);
  assert.ok(proof);
  await response(await plugin.request(key,'GET',undefined,f.member,proof),200);
  await response(await plugin.request(key,'GET',undefined,f.admin,proof),403);
  const now=Date.now();
  const clock=t.mock.method(Date,'now',()=>now+301000);
  try {
    await response(await plugin.request(key,'GET',undefined,f.member,proof),403);
  } finally { clock.mock.restore(); }
  const other=await f.plugin('other');
  await response(await other.request(key,'GET',undefined,f.member,proof),403);
  await f.db.pool.query("UPDATE plugin_installations SET manifest=jsonb_set(manifest,'{version}',to_jsonb('2.0.0'::text)) WHERE id=$1",[plugin.id]);
  await response(await plugin.request(key,'GET',undefined,f.member,proof),401);
  const updated=await plugin.grant(f.member);
  assert.ok(updated);
  await response(await plugin.request(key,'GET',undefined,f.member,updated),200);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members/'+f.member.id,'DELETE'),204);
  await response(await plugin.request(key,'GET',undefined,f.member,updated),404);
  await f.db.pool.query("UPDATE plugin_installations SET project_ids=NULL,manifest=jsonb_set(manifest,'{modules}','[]') WHERE id=$1",[plugin.id]);
  await response(await plugin.request(key,'GET',undefined,f.admin,null),403);
});
