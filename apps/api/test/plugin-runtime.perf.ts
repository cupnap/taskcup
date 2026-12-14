import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { issueFixture, response } from './issues-fixture';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const allTables=['plugin_runtime_jobs','plugin_runtime_hourly','plugin_installations'];
const key='dispatch-history';

for (const mode of perfStatsModes()) {
  test('plugin runtime history and metrics remain indexed with a year of 500k records ('+mode+')',async t=>{
    const original=process.env.PLUGIN_HISTORY_RETENTION_DAYS;
    process.env.PLUGIN_HISTORY_RETENTION_DAYS='400';
    t.after(()=>{
      if (original===undefined) delete process.env.PLUGIN_HISTORY_RETENTION_DAYS;
      else process.env.PLUGIN_HISTORY_RETENTION_DAYS=original;
    });
    const f=await issueFixture(t);
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
    await disablePerfAutoAnalyze(f.db.pool,allTables);
    const {rows:[account]}=await f.db.pool.query<{id:string}>(`
      INSERT INTO users(name,email,service_account) VALUES('Журнал диспетчера',$1,true) RETURNING id`,
      ['dispatch-'+randomUUID()+'@service.invalid']);
    const id=randomUUID();
    await f.db.pool.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,project_ids)
      VALUES($1,$2,$3,true,$4,ARRAY[$5::uuid])`,[id,key,{
      key,schemaVersion:1,kind:'remote',baseUrl:'https://dispatch.invalid',name:'Журнал диспетчера',version:'1.0.0',
      description:'Год обработки маршрутных листов',author:'Планирование',scopes:['read'],modules:[],events:[],
    },account!.id,f.main.id]);
    for (let offset=0;offset<500_000;offset+=20_000) {
      await f.db.pool.query(`
        INSERT INTO plugin_runtime_jobs(installation_id,generation,kind,module_key,payload,state,attempts,error_code,created_at,finished_at)
        SELECT $1,1,CASE WHEN n%5=0 THEN 'web' WHEN n%5=1 THEN 'scheduled' ELSE 'queues' END,
          CASE WHEN n%3=0 THEN 'restock' ELSE 'follow-up' END,'{}',
          CASE WHEN n%17=0 THEN 'failed' WHEN n%13=0 THEN 'cancelled' ELSE 'done' END,
          1+n%3,CASE WHEN n%17=0 THEN 'PLUGIN_REMOTE_UNAVAILABLE' END,
          now()-(500000-n)*interval '63 seconds'-interval '2 seconds',
          now()-(500000-n)*interval '63 seconds'-interval '1 second'
        FROM generate_series($2::int+1,$2::int+20000) n`,[id,offset]);
    }
    await f.db.pool.query(`
      INSERT INTO plugin_runtime_hourly(installation_id,hour,state,jobs,attempts)
      SELECT installation_id,date_bin(interval '1 hour',finished_at,'2000-01-01 UTC'::timestamptz),state,count(*),sum(attempts)
      FROM plugin_runtime_jobs WHERE installation_id=$1 GROUP BY 1,2,3`,[id]);
    await analyzePerfTables(f.db.pool,mode,allTables);
    const {rows:[size]}=await f.db.pool.query<{total:number}>(
      'SELECT count(*)::int AS total FROM plugin_runtime_jobs WHERE installation_id=$1',[id]);
    assert.equal(size?.total,500_000);
    const route='/admin/plugins/'+key+'/runs';
    const head=await response<{items:{id:string}[];nextCursor:string}>(await f.request(f.admin,route+'?limit=50'),200);
    assert.equal(head.items.length,50);
    assert.ok(head.nextCursor);
    const metrics=await response<{done:number;attempts:number}>(await f.request(f.admin,route+'/metrics'),200);
    assert.ok(metrics.done>1000);
    assert.ok(metrics.attempts>metrics.done);
    const routes=[route+'?limit=50&cursor='+head.nextCursor,route+'/metrics'];
    for (const path of routes) {
      for (let round=1;round<=3;round++) {
        const timings:number[]=[];
        for (let repeat=0;repeat<23;repeat++) {
          const start=performance.now();
          await response(await f.request(f.admin,path),200);
          if (repeat>=3) timings.push(performance.now()-start);
        }
        timings.sort((a,b)=>a-b);
        const p95=timings[18]!;
        console.log(mode,'run',round,path.includes('cursor')?'history':'metrics','p95',p95.toFixed(1),'ms');
        assert.ok(p95<100);
      }
    }
  });
}
