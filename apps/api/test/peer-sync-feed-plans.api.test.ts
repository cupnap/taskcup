import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';

test('the first peer feed page keeps both changes when transaction order differs from insertion time',async t=>{
  const f=await issueFixture(t);
  const earlier=await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Расхождение при приёмке груза'}),201);
  const later=await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Запрос накладной от перевозчика'}),201);
  await f.db.pool.query("UPDATE outbox_events SET created_at=now()-interval '2 days'");
  const write=`INSERT INTO outbox_events(type,payload,created_at)
    VALUES('issue.updated',jsonb_build_object('issueId',$1::uuid,'projectId',$2::uuid,'actorId',$3::uuid,'fields',ARRAY['title']),clock_timestamp())
    RETURNING writer_xid::text,created_at`;
  const connection=await f.db.pool.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SELECT pg_current_xact_id()');
    const {rows:[b]}=await f.db.pool.query<{writer_xid:string;created_at:Date}>(write,[later.id,f.main.id,f.member.id]);
    const {rows:[a]}=await connection.query<{writer_xid:string;created_at:Date}>(write,[earlier.id,f.main.id,f.member.id]);
    assert.ok(BigInt(a!.writer_xid)<BigInt(b!.writer_xid));
    assert.ok(a!.created_at>=b!.created_at);
    await connection.query('COMMIT');
  } finally {
    connection.release();
  }
  const page=await response<{items:{key:string}[];cursor:string}>(await f.request(f.member,'/peer-sync/changes'),200);
  assert.deepEqual(page.items.map(row=>row.key),[earlier.key,later.key]);
  const next=await response<{items:{key:string}[]}>(await f.request(f.member,'/peer-sync/changes?cursor='+page.cursor),200);
  assert.deepEqual(next.items,[]);
});

test('the bootstrap cursor keeps changes from writers that could not be delivered on the first poll',async t=>{
  const f=await issueFixture(t);
  const issues:{id:string;key:string}[]=[];
  for (const title of ['Груз принят','Получена накладная','Подтверждена температура']) {
    issues.push(await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title}),201));
  }
  await f.db.pool.query("UPDATE outbox_events SET created_at=now()-interval '2 days'");
  const write=`INSERT INTO outbox_events(type,payload) VALUES('issue.updated',
    jsonb_build_object('issueId',$1::uuid,'projectId',$2::uuid,'actorId',$3::uuid,'fields',ARRAY['title']))`;
  const event=(index:number)=>[issues[index]!.id,f.main.id,f.member.id];
  await f.db.pool.query(write,event(0));
  const connection=await f.db.pool.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SELECT pg_current_xact_id()');
    await f.db.pool.query(write,event(2));
    await connection.query(write,event(1));
    const first=await response<{items:{key:string}[];cursor:string}>(await f.request(f.member,'/peer-sync/changes'),200);
    assert.deepEqual(first.items.map(item=>item.key),[issues[0]!.key]);
    await connection.query('COMMIT');
    const next=await response<{items:{key:string}[]}>(await f.request(f.member,'/peer-sync/changes?cursor='+first.cursor),200);
    assert.deepEqual(next.items.map(item=>item.key),[issues[1]!.key,issues[2]!.key]);
  } finally {
    await connection.query('ROLLBACK');
    connection.release();
  }
});
