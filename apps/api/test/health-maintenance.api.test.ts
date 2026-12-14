import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Client, type Pool} from 'pg';
import {ClusterMembership} from '../src/core/cluster';
import {issueFixture, rejected, response} from './issues-fixture';
import {until} from './fixtures/webhooks';

for (const enabled of [false,true]) test(`Health versus PostgreSQL and LISTEN with maintenance ${enabled}`,async t=>{
  const query=Client.prototype.query;
  let listeningPid:number|undefined;
  const track=t.mock.method(Client.prototype,'query',function(this:Client,...args:unknown[]) {
    if (args[0]==='LISTEN taskcup_site_maintenance') listeningPid=Reflect.get(this,'processID') as number;
    return Reflect.apply(query,this,args);
  });
  const f=await issueFixture(t);
  track.mock.restore();
  assert.ok(listeningPid);
  const pool=f.db.pool;
  const probePool=Reflect.get(f.app.get(ClusterMembership),'pool') as Pool;
  const original=process.env.DATABASE_URL;
  const maintenance='/admin/site-export/maintenance';
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {revision}=await response<{revision:string}>(await f.request(f.admin,maintenance),200);
  if (enabled) {
    await response(await f.request(f.admin,maintenance,'PUT',{revision,enabled,message:''}),200);
    await until(async ()=>{
      const result=await f.request(f.member,f.list);
      return result.status===503 ? response(result,503) : (await result.body?.cancel(),undefined);
    },'maintenance is active');
  }
  const failures:string[]=[];
  async function check(state:string,database:boolean) {
    for (const method of ['GET','HEAD']) for (const path of ['/health','/health/live','/health/ready']) {
      const result=await fetch(f.base+path,{method,headers:{cookie:f.member.cookie}});
      const body=await result.text();
      const expected=database || path==='/health/live' ? 200 : 503;
      if (result.status!==expected) failures.push(`${state} ${method} ${path}: ${result.status} expected ${expected} ${body}`);
      if (method==='HEAD') assert.equal(body,'');
    }
  }
  const down=async()=>{ throw Object.assign(Error('test connection refused'),{code:'ECONNREFUSED'}); };
  async function withRefusedPool(checkProbes:()=>Promise<void>) {
    const mocks=[t.mock.method(pool,'query',down),t.mock.method(pool,'connect',down),t.mock.method(probePool,'query',down)];
    try { await checkProbes(); } finally { for (const mock of mocks) mock.mock.restore(); }
  }
  await check('healthy',true);
  await withRefusedPool(()=>check('pool refused',false));
  try {
    process.env.DATABASE_URL='postgresql://test:test@127.0.0.1:1/test';
    const connection=await pool.query(`SELECT pg_terminate_backend(pid,1000) AS terminated FROM pg_stat_activity
      WHERE datname=current_database() AND pid=$1`,[listeningPid]);
    assert.equal(connection.rows[0]?.terminated,true);
    await delay(50);
    await check('listener disconnected',true);
    await withRefusedPool(()=>check('pool and listener down',false));
  } finally { process.env.DATABASE_URL=original; }
  await check('recovered',true);
  if (enabled) {
    await rejected(await f.request(f.member,f.list),503,'SITE_MAINTENANCE');
    await rejected(await fetch(f.base+'/health/live-extra'),404,'NOT_FOUND');
    const current=await response<{revision:string}>(await f.request(f.admin,maintenance),200);
    await response(await f.request(f.admin,maintenance,'PUT',{...current,enabled:false,message:''}),200);
  }
  assert.deepEqual(failures,[]);
});
