import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {OAuthWebhookRenewal} from '../src/modules/webhooks/oauth-lease';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';
import {delegated} from './fixtures/oauth';
import {withWebhookEnv,webhookReceiver,createIssue,until,deliveries,webhookIssueId,webhookPath} from './fixtures/webhooks';

test('OAuth bearer intersects current project rights, token scope, admin policy and revocation',async t=>{
  const f=await issueFixture(t);
  const token=await delegated(f,f.member,['read']);
  const url='/projects/'+f.main.id;
  assert.equal((await token.request(url)).status,200);
  await response(await token.request('/projects/'+randomUUID()),404);
  await response(await token.request(f.list,'POST',{title:'Недоступная запись'}),403);
  const sparse=await delegated(f,f.member,['openid','profile']);
  await response(await sparse.request('/projects'),403);
  await f.db.pool.query("UPDATE oauth_policy SET allowed_domains=ARRAY['другой.example.test']");
  await response(await token.request(url),401);
  await f.db.pool.query("UPDATE oauth_policy SET allowed_domains='{}'");
  await f.db.pool.query('UPDATE oauth_grants SET revoked_at=now() WHERE id=$1',[token.grant_id]);
  await response(await token.request(url),401);
});

test('revoking an OAuth client blocks an issue edit already waiting for its row lock',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const issue=await createIssue(f,'Настроить контроль накладных',{description:'Исходный текст'});
  const path='/issues/'+issue.key;
  const token=await delegated(f,f.member,['write']);
  const original=await response<{descriptionVersion:number}>(await f.request(f.admin,path),200);
  const before=await response<{descriptionVersion:number}>(await token.request(path,'PATCH',{
    description:'Уточнить записи об отгрузках',descriptionVersion:original.descriptionVersion,
  }),200);
  const lock=await f.db.pool.connect();
  let pending:Promise<Response>|undefined;
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[issue.id]);
    const {rows:[backend]}=await lock.query<{pid:number}>('SELECT pg_backend_pid() AS pid');
    pending=token.request(path,'PATCH',{description:'Устаревшее согласие',descriptionVersion:before.descriptionVersion});
    await until(async()=> (await f.db.pool.query(`SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`,[backend!.pid])).rowCount || undefined,
    'OAuth issue edit is waiting for the row lock');
    await response(await f.request(f.admin,'/admin/oauth/clients/'+token.client_id+'/revoke-access','POST',{expectedEnabled:true}),200);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  const result=await pending!;
  const current=await response<{description:string}>(await f.request(f.admin,path),200);
  assert.equal(result.status,401);
  assert.equal(current.description,'Уточнить записи об отгрузках');
});

test('OAuth dynamic webhooks deliver to the consenting app and stop retries after consent is withdrawn',async t=>{
  withWebhookEnv(t,{WEBHOOK_RETRY_BASE_MS:'1000'});
  const f=await issueFixture(t);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(503).end());
  const token=await delegated(f,f.member,['read','manage:webhook'],dst.url);
  const path='/oauth/projects/'+f.main.id+'/webhooks';
  const payload={url:dst.url+'/события',events:['issue.created'],tql:''};
  const hook=await response<{id:string;expiresAt:string;secret:string}>(await token.request(path,'POST',payload),201);
  assert.ok(Math.abs(Date.parse(hook.expiresAt)-Date.now()-30*86400000)<60000);
  const list=await response<{items:{id:string}[]}>(await token.request(path),200);
  assert.deepEqual(list.items.map(i=>i.id),[hook.id]);
  assert.ok(!JSON.stringify(list).includes(hook.secret));
  const other=await delegated(f,f.member,['read','manage:webhook'],dst.url);
  await response(await other.request(path+'/'+hook.id,'DELETE'),404);
  await response(await token.request(path+'/'+hook.id+'/refresh','POST'),200);
  await response(await token.request(path,'POST',{...payload,url:'https://elsewhere.test/events'}),400);
  await response(await token.request(path,'POST',{...payload,events:['oauth.policy.changed']}),400);
  const noScope=await delegated(f,f.member,['read']);
  await response(await noScope.request(path),403);
  await createIssue(f,'Поставка из Екатеринбурга');
  await until(()=>dst.requests[0],'first delivery');
  await f.db.pool.query('UPDATE oauth_grants SET revoked_at=now() WHERE id=$1',[token.grant_id]);
  await until(async()=> (await deliveries(f,hook.id)).find(x=>x.status==='cancelled'),'retry cancelled',10000);
  assert.equal(dst.requests.length,1);
});

test('expired dynamic webhook is silent until renewed by its application',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const token=await delegated(f,f.member,['read','manage:webhook'],dst.url);
  const path='/oauth/projects/'+f.main.id+'/webhooks';
  const hook=await response<{id:string}>(await token.request(path,'POST',{url:dst.url,events:['issue.created']}),201);
  await f.db.pool.query("UPDATE webhook_subscriptions SET oauth_expires_at=now()-interval '1 day' WHERE id=$1",[hook.id]);
  await createIssue(f,'До продления');
  const renewed=await response<{deliveryGapSince:string}>(await token.request(path+'/'+hook.id+'/refresh','POST'),200);
  assert.ok(Date.parse(renewed.deliveryGapSince)<Date.now());
  const list=await response<{items:{deliveryGapSince:string}[]}>(await token.request(path),200);
  assert.equal(list.items[0]?.deliveryGapSince,renewed.deliveryGapSince);
  const current=await createIssue(f,'После продления');
  await until(()=>dst.requests[0],'delivery after renewal');
  assert.deepEqual(dst.requests.map(r=>r.body.objects.map(o=>'id' in o?o.id:null)),[[current.id]]);
  await response(await token.request(path+'/'+hook.id,'DELETE'),204);
  await response(await token.request(path+'/'+hook.id+'/refresh','POST'),404);
});

test('all five native connector subscriptions renew without inbound events and keep delivery across expiry',async t=>{
  withWebhookEnv(t,{OAUTH_WEBHOOK_RENEW_INTERVAL_MS:'100'});
  const f=await issueFixture(t);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const token=await delegated(f,f.member,['read','manage:webhook'],dst.url);
  const path='/oauth/projects/'+f.main.id+'/webhooks';
  const names=['zapier','n8n','make','power-automate','workato'];
  const ids:string[]=[];
  for (const name of names) {
    const hook=await response<{id:string}>(await token.request(path,'POST',{
      url:dst.url+'/'+name,events:['issue.created'],autoRenew:true,
    }),201);
    ids.push(hook.id);
  }
  const putExpiry=(interval:string)=>f.db.pool.query(
    'UPDATE webhook_subscriptions SET oauth_expires_at=now()+$2::interval WHERE id=ANY($1::uuid[])',[ids,interval]);
  await putExpiry('1 hour');
  await until(async()=>{
    const {rowCount}=await f.db.pool.query(`SELECT 1 FROM webhook_subscriptions
      WHERE id=ANY($1::uuid[]) AND oauth_expires_at>now()+interval '29 days'`,[ids]);
    return rowCount===ids.length || undefined;
  },'all native subscriptions renew while idle');
  assert.equal(dst.requests.length,0);
  await f.app.get(OAuthWebhookRenewal).onModuleDestroy();
  await putExpiry('-1 day');
  const created=await createIssue(f,'Первое поступление после тихого месяца');
  await until(()=>dst.requests.length===ids.length || undefined,'every native connector receives the first event');
  assert.deepEqual(dst.requests.map(({path})=>path).sort(),names.map(name=>'/'+name).sort());
  assert.ok(dst.requests.every(request=>request.body.objects.some(obj=>'id' in obj && obj.id===created.id)));
});

test('legacy Zapier, Make and Power Automate warn before expiry and show the gap after re-registration',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const token=await delegated(f,f.member,['read','manage:webhook'],dst.url);
  const path='/oauth/projects/'+f.main.id+'/webhooks';
  type Hook={id:string;reconnectRequired:boolean;deliveryGapSince:string|null};
  type Detail={id:string;oauthReconnectRequired:boolean;oauthDeliveryGapSince:string|null;
    oauthDetached:boolean;secretConfigured:boolean;url:string};
  const input=(name:string,autoRenew?:true)=>({url:dst.url+'/'+name,events:['issue.created'],autoRenew});
  const register=async(name:string,autoRenew?:true)=>
    response<Hook>(await token.request(path,'POST',input(name,autoRenew)),201);
  const detail=async(id:string)=>response<Detail>(await f.request(f.admin,webhookPath(f)+'/'+id),200);
  const names=['zapier','make','power-automate'];
  const legacy:Hook[]=[];
  for (const name of names) legacy.push(await register(name));
  const control=await register('control',true);
  const ids=legacy.map(({id})=>id);
  const shift=async(interval:string)=>(await f.db.pool.query<{expires:Date}>(`
    UPDATE webhook_subscriptions SET oauth_expires_at=statement_timestamp()+$2::interval
    WHERE id=ANY($1::uuid[]) RETURNING oauth_expires_at AS expires`,[ids,interval])).rows[0]!.expires.toISOString();
  await shift('1 hour');
  await f.app.get(OAuthWebhookRenewal).purge();
  const before=await response<{items:Hook[]}>(await token.request(path),200);
  assert.deepEqual(before.items.filter(hook=>ids.includes(hook.id)).map(hook=>hook.reconnectRequired),[true,true,true]);
  assert.equal((await detail(legacy[0]!.id)).oauthReconnectRequired,true);
  assert.equal((await detail(control.id)).oauthReconnectRequired,false);
  await response(await f.request(f.viewer,webhookPath(f)+'/'+legacy[0]!.id),403);

  const reached=(id:string)=>dst.requests.filter(r=>r.body.objects.some(obj=>webhookIssueId(obj)===id)).map(r=>r.path).sort();
  const expiredAt=await shift('-1 second');
  const missed=await createIssue(f,'Поступление во время разрыва');
  await until(()=>reached(missed.id).includes('/control') || undefined,'the active connector received the missed event');
  for (const [i,name] of names.entries()) {
    const old=legacy[i]!;
    assert.equal((await detail(old.id)).oauthDeliveryGapSince,expiredAt);
    await response(await token.request(path+'/'+old.id,'DELETE'),204);
    const replacement=await register(name,true);
    assert.equal(replacement.reconnectRequired,false);
    assert.equal(replacement.deliveryGapSince,expiredAt);
    assert.equal((await detail(replacement.id)).oauthDeliveryGapSince,expiredAt);
  }
  const unrelated=await register('unrelated',true);
  assert.equal(unrelated.deliveryGapSince,null);
  const projectSettings=await response<{items:Detail[]}>(await f.request(f.admin,webhookPath(f)),200);
  const detached=projectSettings.items.filter(item=>item.oauthDetached);
  assert.deepEqual(detached.map(({id})=>id).sort(),[...ids].sort());
  assert.ok(detached.every(item=>item.oauthDeliveryGapSince===expiredAt && !item.secretConfigured && item.url===dst.url));
  const final=await createIssue(f,'Поступление после переподключения');
  await until(()=>reached(final.id).length===5 || undefined,'new registrations receive live traffic');
  assert.deepEqual(reached(missed.id),['/control']);
  assert.deepEqual(reached(final.id),['/control','/make','/power-automate','/unrelated','/zapier']);
});

test('delegated connectors receive version events for visible projects with the webhook scope',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const token=await delegated(f,f.member,['read','manage:webhook'],dst.url);
  const path='/oauth/projects/'+f.main.id+'/webhooks';
  const subscription={url:dst.url,events:['releases.changed'],trigger:'versionCreated'};
  const unscoped=await delegated(f,f.member,['read'],dst.url);
  await response(await unscoped.request(path,'POST',subscription),403);
  const hidden=await f.project('INTERNAL');
  const hiddenPath='/oauth/projects/'+hidden.id+'/webhooks';
  const missingPath='/oauth/projects/'+randomUUID()+'/webhooks';
  assert.deepEqual(await response(await token.request(hiddenPath,'POST',subscription),404),
    await response(await token.request(missingPath,'POST',subscription),404));
  await response(await token.request(path,'POST',{...subscription,events:['issue.created']}),400);
  const registered=await token.request(path,'POST',subscription);
  const {id:hook}=await response<{id:string}>(registered,201);
  assert.equal(registered.headers.get('location'),'http://taskcup.test/api'+path+'/'+hook);
  await response(await f.request(f.admin,'/projects/'+hidden.id+'/versions','POST',{name:'Внутренний релиз'}),201);
  const version=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/versions','POST',{
    name:'Доставка 3.12 — Екатеринбург',releaseDate:'2027-02-15',
  }),201);
  await until(()=>dst.requests[0],'delegated release webhook');
  assert.equal(dst.requests.length,1);
  assert.equal(dst.requests[0]!.body.event,'releases.changed');
  assert.deepEqual(dst.requests[0]!.body.objects,[{kind:'release',id:version.id,projectId:f.main.id,operation:'create'}]);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/versions/'+version.id,'PATCH',{description:'Правка заметок'}),200);
  await until(async()=> (await deliveries(f,hook)).find(row=>row.status==='skipped'),'version edit skipped');
  assert.equal(dst.requests.length,1);
});

test('delegated transition triggers skip field edits, deliver the status delta and detach via Location',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const token=await delegated(f,f.member,['read','manage:webhook'],dst.url);
  const path='/oauth/projects/'+f.main.id+'/webhooks';
  const issue=await createIssue(f,'Согласовать макет пункта выдачи');
  const registered=await token.request(path,'POST',{url:dst.url,events:['issue.updated'],trigger:'issueTransitioned'});
  const {id}=await response<{id:string}>(registered,201);
  const issuePath='/issues/'+issue.key;
  const options=await response<{id:string}[]>(await f.request(f.admin,issuePath+'/transitions'),200);
  const next=options.find(item=>item.id!==issue.statusId)!;
  await response(await f.request(f.admin,issuePath,'PATCH',{title:'Согласовать окончательный макет'}),200);
  await response(await f.request(f.admin,issuePath,'PATCH',{statusId:next.id}),200);
  await until(()=>dst.requests[0],'status change delivered');
  await until(async()=> (await deliveries(f,id)).some(row=>row.status==='skipped')||undefined,'field edit skipped');
  assert.equal(dst.requests.length,1);
  const changed=dst.requests[0]!.body.objects[0];
  assert.equal(changed?.kind,'issue');
  if (changed?.kind==='issue')
    assert.deepEqual(changed.changes?.find(field=>field.field==='statusId'),{field:'statusId',before:issue.statusId,after:next.id});
  const removal=new URL(registered.headers.get('location')!).pathname.slice(4);
  await response(await token.request(removal,'DELETE'),204);
  await response(await token.request(removal,'DELETE'),404);
});

test('system OAuth events expose only ids to authorized webhook readers',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const input={name:'Аудит согласий',url:dst.url,events:['oauth.client.changed','oauth.grant.changed','oauth.policy.changed']};
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/webhooks','POST',input),400);
  const hook=await response<{item:{id:string}}>(await f.request(f.admin,'/admin/webhooks','POST',input),201);
  const app=await response<{id:string;secret:string}>(await f.request(f.member,'/oauth/clients','POST',{
    name:'Складской приход',redirectUris:['https://inventory.test/authorize'],scopes:['read'],
  }),201);
  await until(async()=> (await deliveries(f,hook.item.id)).some(d=>d.status==='delivered')||undefined,'OAuth event delivered');
  assert.deepEqual(dst.requests[0]?.body.objects,[{kind:'oauth-client',id:app.id}]);
  const list='/admin/webhooks/'+hook.item.id+'/deliveries';
  const entries=await response<{items:{id:string}[]}>(await f.request(f.admin,list),200);
  assert.equal(entries.items.length,1);
  const detail=await response(await f.request(f.admin,list+'/'+entries.items[0]!.id),200);
  for(const value of [app.secret,'inventory.test','Складской приход']) assert.ok(!JSON.stringify(detail).includes(value));
  await response(await f.request(f.member,list),403);
});

test('app data policy hides project cards and search results for OAuth including after policy changes',async t=>{
  const f=await issueFixture(t);
  const token=await delegated(f,f.member,['read']);
  const issue=await createIssue(f,'Тендер на поставку');
  const rule={name:'Только сотрудники',blocks:['apps'],projectIds:[f.main.id],classifications:[],exceptProjectIds:[],appKeys:[token.client_id]};
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([rule])]);
  await response(await token.request('/issues/'+issue.key),404);
  const page=await response<{items:unknown[]}>(await token.request('/query/search'),200);
  assert.deepEqual(page.items,[]);
  await f.db.pool.query("UPDATE policy_settings SET data_rules='[]'");
  await response(await token.request('/issues/'+issue.key),200);
});

test('concurrent dynamic registrations respect the five-hook quota and only consented projects are available',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const token=await delegated(f,f.member,['read','manage:webhook']);
  const path='/oauth/projects/'+f.main.id+'/webhooks';
  const create=()=>token.request(path,'POST',{url:'https://127.0.0.1/events',events:['issue.created']});
  const results=await Promise.all(Array.from({length:6},create));
  assert.deepEqual(results.map(r=>r.status).sort(),[201,201,201,201,201,409]);
  await response(await token.request(path+'/not-a-uuid','DELETE'),400);
  const other=await f.project('PRIVATE');
  const hidden=await response(await token.request('/oauth/projects/'+other.id+'/webhooks'),404);
  assert.deepEqual(await response(await token.request('/oauth/projects/'+randomUUID()+'/webhooks'),404),hidden);
});

test('audit retains the application ID of a delegated mutation after the client is removed',async t=>{
  const f=await issueFixture(t);
  const app=await delegated(f,f.member,['write']);
  const issue=await response<{id:string}>(await app.request(f.list,'POST',{title:'Заказ на отправку в Тверь'}),201);
  await f.db.pool.query('DELETE FROM oauth_clients WHERE id=$1',[app.client_id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const page=await response<{items:{objectId:string;oauthClientId?:string;credentialId:string}[]}>(
    await f.request(f.admin,'/admin/audit?action=issue.create'),200);
  const row=page.items.find(item=>item.objectId===issue.id);
  assert.ok(row?.credentialId);
  assert.equal(row.oauthClientId,app.client_id);
});

test('OAuth policy write rechecks a demoted administrator after waiting for the security policy lock',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const lock=await f.db.pool.connect();
  let pending:Promise<Response>|undefined;
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT FROM account_security_policy FOR UPDATE');
    pending=f.request(f.admin,'/admin/oauth/policy','PUT',{approvalRequired:true,allowedDomains:[]});
    await until(async()=> (await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query LIKE '%CROSS JOIN policy_settings FOR SHARE%'`)).rowCount || undefined,'policy authorization reached');
    await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  assert.equal((await pending!).status,403);
  assert.equal((await f.db.pool.query('SELECT approval_required FROM oauth_policy')).rows[0].approval_required,false);
});

test('configurable webhook permissions intersect the delegated scope and the current project role',async t=>{
  const f=await issueFixture(t);
  const token=await delegated(f,f.member,['read','manage:webhook']);
  const path='/oauth/projects/'+f.main.id+'/webhooks';
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin'] WHERE action='oauth.webhooks'");
  await response(await token.request(path),403);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:member'] WHERE action='oauth.webhooks'");
  await response(await token.request(path),200);
  await response(await f.request(f.member,path),403);
});

test('OAuth access follows removal and restoration of product access for the consenting user',async t=>{
  const f=await issueFixture(t);
  const token=await delegated(f,f.member,['read']);
  await response(await token.request('/projects'),200);
  await f.db.pool.query('UPDATE directory_policy SET product_access_required=true');
  await response(await token.request('/projects'),401);
  await f.db.pool.query('UPDATE directory_policy SET product_access_required=false');
  await response(await token.request('/projects'),200);
});

test('filtered Kanban releases recheck OAuth consent when the background worker takes the job',async t=>{
  const f=await issueFixture(t);
  const filter=await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Выдача со склада',q:'project = '+f.main.key,share:{kind:'all'},
  }),201);
  const board=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/boards','POST',{
    name:'Отправка со склада',kind:'kanban',filterId:filter.id,
  }),201);
  const options=await response<{statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
  for (const revoked of [false,true]) {
    const token=await delegated(f,f.admin,['project:admin']);
    const item=await createIssue(f,'Отправить контейнер');
    await response(await f.request(f.admin,'/issues/'+item.key,'PATCH',{
      statusId:options.statuses.find(status=>status.category==='done')!.id,
    }),200);
    const gate=await f.db.pool.connect();
    let release:{id:string;transferId:string};
    try {
      await gate.query("SELECT pg_advisory_lock(hashtext('releases.transfers'))");
      release=await response(await token.request('/boards/'+board.id+'/release','POST',{
        name:revoked?'Отозванное согласие':'Согласованная отправка',
      }),202);
      await f.db.pool.query('UPDATE release_version_transfers SET attempts=7 WHERE id=$1',[release.transferId]);
      if (revoked) await f.db.pool.query('UPDATE oauth_grants SET revoked_at=now() WHERE id=$1',[token.grant_id]);
    } finally {
      await gate.query("SELECT pg_advisory_unlock(hashtext('releases.transfers'))");
      gate.release();
    }
    const state=await until(async()=>{
      const {rows:[job]}=await f.db.pool.query<{state:string}>('SELECT state FROM release_version_transfers WHERE id=$1',[release.transferId]);
      return job && ['completed','failed'].includes(job.state) ? job.state : undefined;
    },'filtered release after consent check');
    assert.equal(state,revoked?'failed':'completed');
    const result=await f.db.pool.query('SELECT FROM release_issue_versions WHERE issue_id=$1 AND version_id=$2',[item.id,release.id]);
    assert.equal(result.rowCount,revoked?0:1);
  }
});

test('OAuth webhooks receive standard bulk creation, archive, restore and source move notices',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const token=await delegated(f,f.member,['read','manage:webhook'],dst.url);
  const path='/oauth/projects/'+f.main.id+'/webhooks';
  await response(await token.request(path,'POST',{url:dst.url,tql:'project = SHIP',events:['issue.created','issue.updated','issue.deleted']}),201);
  const {items}=await response<{items:{id:string;key:string}[]}>(await f.request(f.admin,
    '/projects/'+f.main.id+'/issue-ops/bulk-create','POST',{titles:['Учесть остатки склада','Сверить справочник']}),201);
  await until(()=>dst.requests.length===2||undefined,'OAuth per-item issue.created');
  const [item]=items;
  const issue='/issues/'+item!.key;
  await response(await f.request(f.admin,issue+'/archive','POST'),204);
  await until(()=>dst.requests.length===3||undefined,'OAuth archive issue.updated');
  await response(await f.request(f.admin,issue+'/restore-archive','POST'),204);
  await until(()=>dst.requests.length===4||undefined,'OAuth restore issue.updated');
  const destination=await f.project('DEPOT');
  const options=await response<{types:{id:string;isDefault:boolean}[]}>(await f.request(f.admin,
    '/projects/'+destination.id+'/issue-options'),200);
  const moved=await response<{key:string;id:string}>(await f.request(f.admin,issue+'/move','POST',{
    projectId:destination.id,typeId:options.types.find(type=>type.isDefault)!.id,
  }),200);
  const departed=await until(()=>dst.requests.find(r=>r.body.event==='issue.deleted'),'OAuth source issue.deleted');
  assert.deepEqual(departed.body.objects,[{kind:'issue',id:moved.id,key:item!.key,projectId:f.main.id}]);
  assert.ok(!JSON.stringify(dst.requests.map(r=>r.body)).includes(moved.key));
});

test('move webhooks recheck source issue security without exposing source data in the destination',async t=>{
  withWebhookEnv(t,{WEBHOOK_RETRY_BASE_MS:'1000'});
  const f=await issueFixture(t);
  const origin=await webhookReceiver(t,r=>r.reply.writeHead(503).end());
  const arrival=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const destination=await f.project('DEPOT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')",[destination.id,f.outsider.id]);
  const departing=await delegated(f,f.member,['read','manage:webhook'],origin.url);
  const arriving=await delegated(f,f.outsider,['read','manage:webhook'],arrival.url);
  const departure=await response<{id:string}>(await departing.request('/oauth/projects/'+f.main.id+'/webhooks','POST',{
    url:origin.url,events:['issue.deleted'],
  }),201);
  await response(await arriving.request('/oauth/projects/'+destination.id+'/webhooks','POST',{
    url:arrival.url,events:['issue.updated'],
  }),201);
  const level=(await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Комиссия по потерям',ARRAY['role:admin','role:member']) RETURNING id`,[f.main.id])).rows[0]!;
  const issue=await createIssue(f,'Потеря доступа в промежутке между доставками',{securityLevelId:level.id});
  const options=await response<{types:{id:string;isDefault:boolean}[]}>(await f.request(f.admin,
    '/projects/'+destination.id+'/issue-options'),200);
  const movedIssue=await response<{key:string}>(await f.request(f.admin,'/issues/'+issue.key+'/move','POST',{
    projectId:destination.id,typeId:options.types.find(type=>type.isDefault)!.id,securityLevelId:null,
  }),200);
  const history=async (reader:IssueTestUser) => response<{items:{field:string;before:unknown}[]}>(
    await f.request(reader,'/issues/'+movedIssue.key+'/history'),200);
  assert.deepEqual((await history(f.outsider)).items.find(change=>change.field==='key')?.before,{deleted:true});
  assert.equal((await history(f.admin)).items.find(change=>change.field==='key')?.before,issue.key);
  const moved=await until(()=>arrival.requests[0]?.body.objects[0],'destination move delivery');
  assert.ok(moved.kind==='issue');
  for (const field of ['projectId','key'])
    assert.equal(moved.changes?.find(entry=>entry.field===field)?.before,null);
  assert.ok(!JSON.stringify(moved).includes(issue.key));
  const first=await until(()=>origin.requests[0]?.body.objects[0],'authorized source move delivery');
  assert.deepEqual(first,{kind:'issue',id:issue.id,key:issue.key,projectId:f.main.id});
  await f.db.pool.query("UPDATE permission_levels SET principals=ARRAY['role:admin'] WHERE id=$1",[level.id]);
  await until(async()=> (await deliveries(f,departure.id)).some(row=>row.status==='skipped')||undefined,
    'delivery skipped after ACL loss',10000);
  assert.equal(origin.requests.length,1);
});
