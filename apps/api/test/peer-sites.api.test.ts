import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {IssueRemoteLink} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

type Site = {id:string;name:string;baseUrl:string;available:boolean;version:number};

test('connected Jira sites support project-scoped issue links (https://support.atlassian.com/jira/kb/how-to-link-user-stories-from-one-jira-instance-with-the-user-stories-of-another-jira-instance/)',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/peer-sites';
  const options=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const issue=await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{
    typeId:options.types.find(type=>!type.subtask)!.id,title:'Сверить журналы отгрузки между площадками',
  }),201);
  const links='/issues/'+issue.key+'/peer-site-links';
  const remote='/issues/'+issue.key+'/remote-links';
  const input={provider:'jira-data-center',name:'Склад и доставка',baseUrl:'https://warehouse.example.test/jira/'};
  await response(await f.request(f.viewer,path,'POST',input),403);
  await response(await f.request(f.admin,path,'POST',{...input,baseUrl:'https://user:secret@warehouse.example.test/'}),400);
  await response(await f.request(f.admin,path,'POST',{...input,baseUrl:'https://warehouse.example.test/#secret'}),400);
  const site=await response<Site>(await f.request(f.admin,path,'POST',input),201);
  assert.equal(site.version,1);
  assert.equal(site.baseUrl,'https://warehouse.example.test/jira');
  await response(await f.request(f.admin,path,'POST',{...input,baseUrl:site.baseUrl}),409);
  await response(await f.request(f.viewer,path),403);
  const availableSite={...site,projectSync:false,projectSyncSetup:false};
  assert.deepEqual((await response<{items:Site[]}>(await f.request(f.viewer,path+'/available'),200)).items,[availableSite]);
  async function token(scopes:string[]) {
    const {secret}=await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
      name:'Подключение площадок '+scopes.join(', '),scopes,
    }),201);
    return {authorization:'Bearer '+secret,'content-type':'application/json'};
  }
  const read=await token(['read']);
  assert.deepEqual((await response<{items:Site[]}>(await fetch(f.base+path+'/available',{headers:read}),200)).items,[availableSite]);
  await response(await fetch(f.base+path+'/'+site.id,{method:'PATCH',headers:read,body:'{"version":1,"enabled":false}'}),403);

  const binding={siteId:site.id,remoteKey:'ops-392'};
  await response(await f.request(f.viewer,links,'POST',binding),403);
  const hidden=await response(await f.request(f.outsider,links,'POST',binding),404);
  const absent=await response(await f.request(f.outsider,'/issues/SHIP-993/peer-site-links','POST',binding),404);
  assert.deepEqual(hidden,absent);
  await response(await f.request(f.member,links,'POST',{...binding,remoteKey:'../admin'}),400);
  await response(await f.request(f.member,links,'POST',{...binding,siteId:'мусор'}),400);
  const other=await f.project('OPS');
  const foreign=await response<Site>(await f.request(f.admin,'/projects/'+other.id+'/peer-sites','POST',input),201);
  assert.deepEqual(
    await response(await f.request(f.member,links,'POST',{...binding,siteId:foreign.id}),404),
    await response(await f.request(f.member,links,'POST',{...binding,siteId:randomUUID()}),404),
  );
  const result=await response<IssueRemoteLink>(await f.request(f.member,links,'POST',binding),201);
  assert.equal(result.object.url,'https://warehouse.example.test/jira/browse/OPS-392');
  assert.equal(result.object.title,'OPS-392');
  assert.equal(result.application?.type,'com.atlassian.jira');
  assert.equal((await response<IssueRemoteLink>(await f.request(f.member,links,'POST',binding),200)).id,result.id);
  assert.deepEqual((await response<{items:IssueRemoteLink[]}>(await f.request(f.viewer,remote),200)).items,[result]);
  const history=JSON.stringify(await response(await f.request(f.viewer,'/issues/'+issue.key+'/history'),200));
  assert.match(history,/remoteLink/);
  assert.doesNotMatch(history,/warehouse\.example\.test/);

  const manage=await token(['project:admin']);
  const edited=await response<Site>(await fetch(f.base+path+'/'+site.id,{
    method:'PATCH',headers:manage,body:'{"version":1,"enabled":false}',
  }),200);
  assert.equal(edited.version,2);
  await response(await f.request(f.admin,path+'/'+site.id,'PATCH',{version:1,name:'Устаревшая правка'}),409);
  await response(await f.request(f.admin,path+'/мусор','PATCH',{version:2,enabled:true}),400);
  await response(await f.request(f.member,links,'POST',binding),404);
  assert.deepEqual((await response<{items:Site[]}>(await f.request(f.viewer,path+'/available'),200)).items,[]);
  assert.equal((await response<{items:IssueRemoteLink[]}>(await f.request(f.viewer,remote),200)).items[0]?.id,result.id);
  await response(await f.request(f.admin,path+'/'+site.id+'?version=1','DELETE'),409);
  await response(await f.request(f.admin,path+'/'+site.id+'?version=2','DELETE'),204);
  const {rows:audit}=await f.db.pool.query<{method:string;via:string}>(`SELECT method,via FROM audit_entries
    WHERE action='peer-sync.manage' AND object_id=$1 ORDER BY at,id`,[site.id]);
  assert.deepEqual(audit,[{method:'POST',via:'session'},{method:'PATCH',via:'token'},{method:'DELETE',via:'session'}]);
  const {rows:events}=await f.db.pool.query<{payload:unknown}>(`SELECT payload FROM outbox_events WHERE type='peer-sync.site.changed'
    AND payload->>'siteId'=$1 ORDER BY created_at,id`,[site.id]);
  assert.deepEqual(events.map(row=>row.payload),['created','updated','deleted'].map(operation=>({
    projectId:f.main.id,siteId:site.id,operation,
  })));
});

test('Taskcup app links reuse configured OAuth peers and stop accepting associations when OAuth peers are disabled',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/peer-sites';
  const {rows:[peer]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO oauth_peers(name,origin,client_id,scopes)
    VALUES('Taskcup команды архитектуры','https://architecture.example.test',$1,ARRAY['read']) RETURNING id`,[randomUUID()]);
  const peers=await response<{items:{id:string;name:string;origin:string}[]}>(await f.request(f.admin,path+'/oauth-peers'),200);
  assert.deepEqual(peers.items,[{id:peer!.id,name:'Taskcup команды архитектуры',origin:'https://architecture.example.test'}]);
  const site=await response<Site>(await f.request(f.admin,path,'POST',{provider:'taskcup',name:'Архитектура',oauthPeerId:peer!.id}),201);
  const options=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const issue=await response<{key:string}>(await f.request(f.member,f.list,'POST',{
    typeId:options.types.find(type=>!type.subtask)!.id,title:'Зависимость от команды архитектуры',
  }),201);
  const links='/issues/'+issue.key+'/peer-site-links',binding={siteId:site.id,remoteKey:'arch-2107'};
  assert.equal((await response<IssueRemoteLink>(await f.request(f.member,links,'POST',binding),201)).object.url,
    'https://architecture.example.test/browse/ARCH-2107');
  await f.db.pool.query('UPDATE oauth_peers SET enabled=false WHERE id=$1',[peer!.id]);
  const settings=await response<{items:Site[]}>(await f.request(f.admin,path),200);
  assert.equal(settings.items[0]?.available,false);
  await response(await f.request(f.member,links,'POST',{...binding,remoteKey:'arch-2108'}),404);
});
