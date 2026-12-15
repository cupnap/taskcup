import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test, type TestContext} from 'node:test';
import {Client} from 'pg';
import {demoSessionCookie} from '../src/core/demo-mode';
import {until} from './fixtures/webhooks';
import {createUnconfiguredTestServer} from './harness';
import {issueFixture} from './issues-fixture';

const headers = {origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json','accept-language':'en'};

function demo(t: TestContext, trustedProxy?: string) {
  const previous = {...process.env};
  process.env.TASKCUP_DEMO = '1';
  process.env.DATABASE_POOL_SIZE = '8';
  if (trustedProxy) process.env.TRUSTED_PROXY_HOST = trustedProxy;
  t.after(() => {
    for (const key of ['TASKCUP_DEMO','DATABASE_POOL_SIZE','TRUSTED_PROXY_HOST']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  return createUnconfiguredTestServer();
}

async function enter(base: string) {
  const reply = await fetch(base+'/demo',{method:'POST',headers,body:JSON.stringify({language:'en'})});
  assert.equal(reply.status,200,await reply.clone().text());
  const cookie = reply.headers.get('set-cookie')!.split(';')[0]!;
  const {path} = await reply.json() as {path:string};
  return {cookie,path};
}

async function lockTable(table: 'boards' | 'sessions') {
  const client = new Client({connectionString:process.env.DATABASE_URL});
  await client.connect();
  await client.query('BEGIN');
  await client.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
  return {
    async blocked() {
      const {rows:[row]} = await client.query<{count:number}>(`
        SELECT count(DISTINCT l.pid)::int AS count FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
        WHERE NOT l.granted AND l.locktype='relation' AND a.datname=current_database() AND l.relation=$1::text::regclass
          AND ($1 <> 'sessions' OR a.query LIKE '%FROM sessions s JOIN users u%')`,[table]);
      return row!.count;
    },
    async release() {
      await client.query('ROLLBACK');
      await client.end();
    },
  };
}

function status(response: Response) {
  void response.body?.cancel();
  return response.status;
}

test('demo bounds a visit queue and admits a neighbor on the same address', async t => {
  const {base,close} = await demo(t);
  t.after(close);
  const a = await enter(base);
  const b = await enter(base);
  const lock = await lockTable('boards');
  const flood = Array.from({length:64}, () => fetch(base+a.path+'/cards',{headers:{...headers,cookie:a.cookie}}));
  try {
    await until(async () => await lock.blocked() || undefined,'visit reaches PostgreSQL');
    await delay(120);
    assert.ok(await lock.blocked() <= 3,'one visit may block at most three database requests');
    const neighbor = await fetch(base+'/profile',{headers:{...headers,cookie:b.cookie},signal:AbortSignal.timeout(800)});
    assert.equal(status(neighbor),200);
  } finally {
    await lock.release();
  }
  const replies = await Promise.all(flood);
  assert.ok(replies.some(reply => reply.status===200));
  const rejected = replies.filter(reply => reply.status===429);
  assert.ok(rejected.length>=24,'excess requests get 429');
  assert.ok(rejected.every(reply => reply.headers.get('retry-after')==='1'));
  replies.forEach(status);
  assert.equal(status(await fetch(base+a.path+'/cards',{headers:{...headers,cookie:a.cookie}})),200);
});

test('missing and random demo cookies cannot fill the database queue', async t => {
  const {base,close} = await demo(t);
  t.after(close);
  const lock = await lockTable('sessions');
  const read = (cookie?: string) => fetch(base+'/profile',{headers:{...headers,...cookie && {cookie}}}).then(status);
  const guesses = Array.from({length:40}, () => read(demoSessionCookie()+'='+randomBytes(32).toString('hex')));
  try {
    assert.deepEqual(await Promise.all([read(),read(demoSessionCookie()+'=invalid')]),[401,401]);
    await until(async () => await lock.blocked() || undefined,'a well-formed old credential can be looked up');
    await delay(120);
    assert.ok(await lock.blocked() <= 1,'only one unchecked credential may reach PostgreSQL at a time');
  } finally {
    await lock.release();
  }
  const replies = await Promise.all(guesses);
  assert.ok(replies.includes(401));
  assert.ok(replies.filter(code => code===429).length>=24);
});

test('failed demo writes consume the write rate before resource lookup', async t => {
  const {base,db,close} = await demo(t);
  t.after(close);
  const visit = await enter(base);
  const write = () => fetch(base+'/issues/MOBZZ9-999999',{
    method:'PATCH',headers:{...headers,cookie:visit.cookie},body:JSON.stringify({title:'Проверить накладную'}),
  });
  assert.equal(status(await write()),404);
  let limited = false;
  for (let attempt=0; attempt<40 && !limited; attempt++) {
    const reply = await write();
    if (reply.status===429) {
      assert.equal(reply.headers.get('retry-after'),'1');
      assert.equal(reply.headers.get('ratelimit-reason'),'taskcup-demo-write-rate');
      limited = true;
    } else assert.equal(reply.status,404,await reply.clone().text());
    status(reply);
  }
  assert.ok(limited,'repeated 404s exhaust the write rate');
  const {rows:[row]} = await db.pool.query<{writes_left:number}>('SELECT writes_left FROM demo_visits');
  assert.equal(row!.writes_left,120);
  await delay(1000);
  assert.equal(status(await write()),404);
});

test('ordinary sessions keep their concurrent request behavior', async t => {
  const fixture = await issueFixture(t);
  const responses = await Promise.all(Array.from({length:40}, () => fixture.request(fixture.member,'/profile')));
  assert.deepEqual(responses.map(status),Array(40).fill(200));
});

test('demo shares the wider address queue across trusted IPv6 addresses in one prefix', async t => {
  const {base,close} = await demo(t,'127.0.0.1');
  t.after(close);
  const samePrefix = '2001:db8:31:4::';
  const visitors = [];
  for (let i=0; i<9; i++) visitors.push(await enter(base));
  const neighbor = await enter(base);
  const lock = await lockTable('boards');
  const read = (visit: typeof neighbor, address: string, path = visit.path+'/cards') => fetch(base+path,{
    headers:{...headers,cookie:visit.cookie,'x-forwarded-for':address},
  });
  const flood = visitors.flatMap((visit,index) => Array.from({length:28},() => read(visit,samePrefix+(index+1))));
  let other: Promise<Response> | undefined;
  try {
    const matching = flood.map(async pending => {
      const reply = await pending;
      if (reply.headers.get('ratelimit-reason')==='taskcup-demo-address') return reply;
      throw Error('different admission result');
    });
    const limited = await Promise.race([Promise.any(matching),delay(750)]);
    assert.ok(limited,'the prefix reaches a shared address limit');
    assert.equal(limited.status,429);
    assert.equal(limited.headers.get('retry-after'),'1');
    other = read(neighbor,'2001:db8:31:5::1','/profile');
  } finally {
    await lock.release();
    (await Promise.all(flood)).forEach(status);
  }
  assert.equal(status(await other!),200);
});
