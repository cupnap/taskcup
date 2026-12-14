import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {filterSubscriptionSchema, type FilterSubscription, type Page} from '@taskcup/shared';
import {WebhookProjection} from '../src/modules/webhooks/payload';
import {issueFixture, rejected, response} from './issues-fixture';

const draft = {
  recipient: {kind:'personal'}, schedule: {kind:'weekly',time:'07:45',timeZone:'Europe/Athens',days:[2,6]}, onlyWhenResults: true,
};
const eventType = 'query.filter-subscriptions.changed';

test('filter subscription operations declare token scopes, audit changes and expose allowlisted system webhook objects', async t => {
  const f = await issueFixture(t);
  const {id:filterId} = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
    name:'Проверка документов перед выездом',q:'project = SHIP',
  }),201);
  const root = '/query/filters/'+filterId+'/subscriptions';
  const issueToken = async (scope:string) => response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Сверка маршрутов',scopes:[scope],
  }),201);
  const read = await issueToken('read');
  const write = await issueToken('write');
  const bearer = (token:string, path:string, method='GET', body?:unknown) => fetch(f.base+path,{
    method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),
  });
  assert.deepEqual(await response<Page<FilterSubscription>>(await bearer(read.secret,root),200),{items:[],nextCursor:null});
  await rejected(await bearer(read.secret,root,'POST',draft),403,'FORBIDDEN');
  const sub = filterSubscriptionSchema.parse(await response(await bearer(write.secret,root,'POST',draft),201));
  assert.deepEqual(sub.schedule,draft.schedule);
  assert.deepEqual(await response(await bearer(read.secret,root+'/'+sub.id),200),sub);
  const run = () => bearer(write.secret,root+'/'+sub.id+'/run','POST',{version:sub.version});
  const queued = await response<{runId:string}>(await run(),202);
  assert.deepEqual(await response(await run(),202),queued);
  await response(await bearer(write.secret,root+'/'+sub.id+'?version='+sub.version,'DELETE'),204);
  const audit = await f.db.pool.query<{method:string;via:string;object_id:string}>(
    "SELECT method,via,object_id FROM audit_entries WHERE action='query.subscriptions.write' ORDER BY at");
  assert.ok(audit.rows.some(row => row.method==='POST' && row.object_id===sub.id && row.via==='token'));
  assert.ok(audit.rows.some(row => row.method==='DELETE' && row.object_id===sub.id && row.via==='token'));

  type Operation = {
    'x-token-scopes':string[]; requestBody?:unknown; security:object[];
    parameters:{in:string;name:string;required:boolean}[]; responses:Record<string,unknown>;
  };
  const {paths} = await response<{paths:Record<string,Record<string,Operation>>}>(await fetch(f.base+'/openapi.json'),200);
  const collection = paths['/query/filters/{filterId}/subscriptions']!;
  const item = paths['/query/filters/{filterId}/subscriptions/{subscriptionId}']!;
  const action = paths['/query/filters/{filterId}/subscriptions/{subscriptionId}/run']?.post;
  const restore = paths['/query/subscriptions/received/{subscriptionId}/opt-out']?.delete;
  assert.ok(collection.get!['x-token-scopes'].includes('read'));
  assert.deepEqual(collection.post!['x-token-scopes'],['write']);
  assert.deepEqual(collection.post!.security,[{cookieAuth:[]},{bearerAuth:[]}]);
  assert.ok(collection.post!.requestBody);
  assert.ok(item.patch?.responses['409']);
  assert.ok(item.delete?.parameters.some(parameter=>parameter.in==='query' && parameter.name==='version' && parameter.required));
  assert.ok(action?.responses['202']);
  assert.ok(restore);
  assert.deepEqual(restore['x-token-scopes'],['write']);
  assert.equal(restore.requestBody,undefined);
  assert.ok(restore.responses['204']);

  const events = await f.db.pool.query<{id:string;payload:object}>('SELECT id,payload FROM outbox_events WHERE type=$1 ORDER BY position',[eventType]);
  const operations = ['created','run-requested','deleted'];
  assert.deepEqual(events.rows.map(({payload})=>payload),operations.map(operation=>({filterId,subscriptionId:sub.id,operation})));
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const client = await f.db.pool.connect();
  try {
    const projection = f.app.get(WebhookProjection);
    for (const [i,event] of events.rows.entries()) {
      const reference = await projection.reference(client,event.id,null);
      assert.deepEqual(await projection.visibleObjects(client,{id:f.member.id,sessionId:'',sysadmin:false},reference),[]);
      assert.deepEqual(await projection.visibleObjects(client,{id:f.admin.id,sessionId:'',sysadmin:true},reference),
        [{kind:'filter-subscription',id:sub.id,filterId,operation:operations[i]}]);
    }
  } finally { client.release(); }
});

test('legacy subscribed flag reflects personal schedules and preserves favorite and group subscriptions', async t => {
  const f = await issueFixture(t);
  const {id:filterId} = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
    name:'Сводка диспетчера',q:'project = SHIP',
  }),201);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES ('Утренняя смена') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2)',[group!.id,f.member.id]);
  await f.db.pool.query("UPDATE directory_global_grants SET all_users=true WHERE action='permission-directory.subscriptions.manage'");
  const filter = '/query/filters/'+filterId;
  const root = filter+'/subscriptions';
  const patch = async (body:object) => response<{favorite:boolean;subscribed:boolean}>(await f.request(f.member,filter,'PATCH',body),200);
  const list = async () => (await response<Page<FilterSubscription>>(await f.request(f.member,root),200)).items;
  const team = await response<FilterSubscription>(await f.request(f.member,root,'POST',{...draft,recipient:{kind:'group',id:group!.id}}),201);
  const initial = await patch({favorite:true,subscribed:true});
  assert.ok(initial.favorite && initial.subscribed);
  const entries = await list();
  const personal = entries.find(entry=>entry.recipient.kind==='personal');
  assert.equal(entries.length,2);
  assert.equal(personal?.schedule.kind,'daily');
  assert.equal(personal?.onlyWhenResults,true);
  await patch({subscribed:true});
  assert.deepEqual(await list(),entries);
  const flags = await patch({subscribed:false});
  assert.equal(flags.favorite,true);
  assert.equal(flags.subscribed,false);
  assert.deepEqual(await list(),[team]);
});

test('revoking a token while the filter is locked cancels a waiting subscription mutation', async t => {
  const f = await issueFixture(t);
  const {id:filterId} = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
    name:'Сверка под отзыв записи',q:'project = SHIP',
  }),201);
  const {id:tokenId,secret} = await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Временная подписка',scopes:['write'],
  }),201);
  const endpoint = '/query/filters/'+filterId+'/subscriptions';
  const lock = await f.db.pool.connect();
  let requested: Promise<Response> | undefined;
  try {
    await lock.query('BEGIN');
    const {rows:[holder]} = await lock.query<{pid:number}>(
      'SELECT pg_backend_pid() AS pid FROM query_saved_filters WHERE id=$1 FOR UPDATE',[filterId]);
    requested = fetch(f.base+endpoint,{
      method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(draft),
    });
    const until = Date.now()+3000;
    while (!(await f.db.pool.query(`SELECT FROM pg_stat_activity
      WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`,[holder!.pid])).rowCount) {
      assert.ok(Date.now()<until,'subscription mutation must be waiting on the filter');
      await delay(10);
    }
    await response(await f.request(f.member,'/profile/tokens/'+tokenId,'DELETE'),204);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  await rejected(await requested!,401,'UNAUTHENTICATED');
  assert.deepEqual(await response(await f.request(f.member,endpoint),200),{items:[],nextCursor:null});
});
