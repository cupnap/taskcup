import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {person,pullFixture} from './directory-sync-review-fixture';

test('a committed directory page resumes with a fresh worker while the provider is unavailable',async t=>{
  const {createApp} = await import('../src/bootstrap');
  const {DirectorySnapshotStore} = await import('../src/modules/directory-sync/snapshot');
  const {DirectorySyncWorker,DirectoryTransport} = await import('../src/modules/directory-sync/worker');
  const f = await pullFixture(t,100);
  const store = f.app.get(DirectorySnapshotStore);
  const worker = f.app.get(DirectorySyncWorker);
  const apply = store.advance?.bind(store);
  let stopped:Promise<void>|undefined;
  if (apply) store.advance = async(tx,run,source)=>{
    const result = await apply(tx,run,source);
    stopped ??= worker.onModuleDestroy();
    return result;
  };
  const users = Array.from({length:521},(_,index)=>person(index));
  const id = await f.enqueue({users,groups:[]});
  for (let attempt=0;!stopped && attempt<160;attempt++) await wait(25);
  assert.ok(stopped,'worker must reach a committed application page');
  await stopped;
  const partial = await f.runState(id);
  assert.equal(partial.status,'queued');
  assert.equal(partial.created,250);

  const replica = await createApp();
  try {
    let reads = 0;
    replica.get(DirectoryTransport).read = async()=>{reads++;throw Error('Provider is unavailable');};
    await f.db.pool.query(`UPDATE directory_sync_runs SET status='running',ready_at=now(),
      lease=gen_random_uuid(),lease_until=now()-interval '1 second' WHERE id=$1`,[id]);
    await replica.init();
    const run = await f.waitRun(id);
    assert.equal(run.status,'succeeded',JSON.stringify(run));
    assert.equal(run.created,users.length);
    assert.equal(reads,0);
    assert.equal((await f.db.pool.query('SELECT FROM directory_sync_stage WHERE run_id=$1',[id])).rowCount,0);
    assert.equal((await f.db.pool.query(`SELECT FROM outbox_events WHERE type='directory-sync.completed'
      AND payload->>'sourceId'=$1`,[f.sourceId])).rowCount,1);
  } finally {
    await replica.close();
  }
});

test('pull budget counts nested product access loss and rolls back membership changes when the budget is exhausted',async t=>{
  const f = await pullFixture(t,25);
  const users = Array.from({length:4},(_,index)=>person(index));
  const snapshot = (allowed:typeof users)=>({users,groups:[
    {externalId:'root',name:'Допуск к продукту',members:[{type:'Group' as const,externalId:'leaf'}]},
    {externalId:'leaf',name:'Сотрудники',members:allowed.map(user=>({type:'User' as const,externalId:user.externalId}))},
  ]});
  assert.equal((await f.sync(snapshot(users))).status,'succeeded');
  await f.db.pool.query(`UPDATE permission_groups SET directory_product_access=true WHERE name='Допуск к продукту'`);
  await f.db.pool.query('UPDATE directory_policy SET product_access_required=true');
  const first = await f.sync(snapshot(users.slice(1)));
  assert.equal(first.status,'succeeded',JSON.stringify(first));
  assert.equal(first.deactivated,1);
  const second = await f.sync(snapshot(users.slice(2)));
  assert.equal(second.status,'blocked',JSON.stringify(second));
  assert.equal(second.reason,'deactivation-threshold');
  const {rows} = await f.db.pool.query<{active:boolean;allowed:boolean}>(`SELECT active,directory_product_allowed(u) AS allowed
    FROM users u WHERE email LIKE '%@corp.test' ORDER BY email`);
  assert.deepEqual(rows,[{active:true,allowed:false},...Array.from({length:3},()=>({active:true,allowed:true}))]);
});

test('pull conflict decisions preserve local IDs, apply only on the next run and retain historical reports',async t=>{
  const f = await pullFixture(t,100);
  const remote = person(11);
  await f.db.pool.query('UPDATE users SET email=$2 WHERE id=$1',[f.outsider.id,remote.email]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_groups(name) VALUES('Финансовый отдел') RETURNING id");
  const snapshot = {users:[remote],groups:[{externalId:'fin-289',name:'Финансовый отдел',members:[
    {type:'User' as const,externalId:remote.externalId},
  ]}]};
  type Conflict = {id:string;kind:'user'|'group';resolution:string|null;actionable:boolean;candidate:{id:string}|null};
  const report = async (run:string)=>{
    const result = await f.request(f.admin,f.source+'/runs/'+run+'/conflicts');
    assert.equal(result.status,200);
    return (await result.json() as {items:Conflict[]}).items;
  };
  const resolve = async (entry:Conflict,body:unknown)=>{
    assert.equal((await f.request(f.admin,f.source+'/conflicts/'+entry.id,'PUT',body)).status,200);
  };

  const first = await f.sync(snapshot);
  assert.equal(first.status,'succeeded',JSON.stringify(first));
  assert.equal(first.conflicts,2);
  const occurrences = await report(first.id);
  const account = occurrences.find(entry=>entry.kind==='user')!;
  const team = occurrences.find(entry=>entry.kind==='group')!;
  assert.equal(account.candidate?.id,f.outsider.id);
  assert.equal(team.candidate?.id,group!.id);
  await resolve(account,{resolution:'link',candidateId:f.outsider.id});
  await resolve(team,{resolution:'skip'});
  assert.equal((await f.db.pool.query('SELECT FROM directory_sync_users WHERE source_id=$1',[f.sourceId])).rowCount,0);

  const second = await f.sync(snapshot);
  assert.equal(second.status,'succeeded',JSON.stringify(second));
  assert.equal(second.conflicts,1);
  const {rows:[linked]} = await f.db.pool.query<{user_id:string}>(
    'SELECT user_id FROM directory_sync_users WHERE source_id=$1 AND external_id=$2',[f.sourceId,remote.externalId]);
  assert.equal(linked?.user_id,f.outsider.id);
  assert.equal((await f.request(f.outsider,'/profile')).status,401);
  const [skipped] = await report(second.id);
  assert.equal(skipped?.resolution,'skip');
  assert.equal(skipped?.kind,'group');
  assert.equal((await report(first.id)).length,2);

  await resolve(skipped!,{resolution:'link',candidateId:group!.id});
  const third = await f.sync(snapshot);
  assert.equal(third.status,'succeeded',JSON.stringify(third));
  assert.equal(third.conflicts,0);
  assert.equal((await f.db.pool.query(`SELECT FROM directory_sync_groups d JOIN permission_group_members m USING(group_id)
    WHERE d.source_id=$1 AND d.group_id=$2 AND m.user_id=$3`,[f.sourceId,group!.id,f.outsider.id])).rowCount,1);
});

test('a competing directory binding is reported without blocking the rest of a pull run',async t=>{
  const f = await pullFixture(t,100);
  const remote = person(17);
  await f.db.pool.query('UPDATE users SET email=$2 WHERE id=$1',[f.outsider.id,remote.email]);
  const snapshot = {users:[remote,person(18)],groups:[]};
  const first = await f.sync(snapshot);
  assert.equal(first.status,'succeeded',JSON.stringify(first));
  const {rows:[occurrence]} = await f.db.pool.query<{id:string}>(
    'SELECT id FROM directory_sync_conflicts WHERE run_id=$1',[first.id]);
  assert.ok(occurrence);
  assert.equal((await f.request(f.admin,f.source+'/conflicts/'+occurrence.id,'PUT',
    {resolution:'link',candidateId:f.outsider.id})).status,200);
  const {rows:[competing]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO directory_sync_sources(name,provider,config) VALUES('Другой каталог','crowd','{}') RETURNING id");
  let started!:()=>void;
  let release!:(data:typeof snapshot)=>void;
  const reading = new Promise<void>(resolve=>{started=resolve;});
  const response = new Promise<typeof snapshot>(resolve=>{release=resolve;});
  const next = await f.enqueue(()=>{started();return response;});
  const writer = await f.db.pool.connect();
  try {
    await Promise.race([reading,wait(6000,undefined,{ref:false}).then(()=>assert.fail('provider read did not start'))]);
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[f.outsider.id]);
    release({users:[...snapshot.users,person(19)],groups:[]});
    let waiting = false;
    for (let attempt=0;attempt<100 && !waiting;attempt++) {
      const {rowCount} = await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE 'SELECT u.id,u.name FROM users u WHERE u.id=$1%FOR UPDATE'`);
      waiting = Boolean(rowCount);
      if (!waiting) await wait(20);
    }
    assert.ok(waiting,'the sync should wait to lock the approved local account');
    await writer.query('INSERT INTO directory_sync_users(source_id,user_id,external_id) VALUES($1,$2,$3)',
      [competing!.id,f.outsider.id,'employee-in-other-directory']);
    await writer.query('COMMIT');
  } finally {
    release(snapshot);
    await writer.query('ROLLBACK');
    writer.release();
  }
  const result = await f.waitRun(next);
  assert.equal(result.status,'succeeded',JSON.stringify(result));
  assert.equal(result.conflicts,1);
  assert.equal(result.created,1);
  const {rows:[binding]} = await f.db.pool.query<{source_id:string}>(
    'SELECT source_id FROM directory_sync_users WHERE user_id=$1',[f.outsider.id]);
  assert.equal(binding?.source_id,competing!.id);
});
