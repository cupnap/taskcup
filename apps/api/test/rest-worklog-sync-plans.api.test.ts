// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {PoolClient} from 'pg';
import {issueFixture,response} from './issues-fixture';
import {analyzePerfTables} from './perf-stats';
import {dataset,keys,tables} from './worklog-sync-plan-fixture';

type Capture = {sql:string;values:unknown[]};

test('Jira updated worklog feed seeks through a stable index in both statistics modes',async t=>{
  const f = await issueFixture(t,undefined,dataset);
  await f.db.pool.query(`INSERT INTO project_members
    SELECT id,$1,'admin' FROM projects WHERE key=ANY($2::text[])`,[f.admin.id,keys]);
  const captured:Capture[] = [];
  const queries = new Map<PoolClient,PoolClient['query']>();
  const instrument = (client:PoolClient) => {
    if (queries.has(client)) return;
    queries.set(client,client.query);
    client.query = new Proxy(client.query,{
      apply(query,receiver,args:unknown[]) {
        const [sql,values] = args;
        if (typeof sql==='string' && Array.isArray(values) && !sql.startsWith('EXPLAIN') &&
          (/FROM worklog_entries w/.test(sql) && sql.includes('__taskcup_cursor') ||
           sql.includes('FROM worklog_entries WHERE id=ANY($1::uuid[])'))) captured.push({sql,values});
        return Reflect.apply(query,receiver,args);
      },
    });
  };
  f.db.pool.on('acquire',instrument);
  t.after(()=>{
    f.db.pool.off('acquire',instrument);
    for (const [client,query] of queries) client.query=query;
  });
  const path = '/../rest/api/3/worklog/updated?since=0';
  type Page = {values:{worklogId:number;updatedTime:number}[];nextPage:string;lastPage:boolean};
  const explain = async ({sql,values}:Capture) => {
    const {rows} = await f.db.pool.query<{'QUERY PLAN':string}>('EXPLAIN '+sql,values);
    return rows.map(row=>row['QUERY PLAN']).join('\n');
  };
  const page = async (target:string) => {
    const result = await f.request(f.admin,target);
    if (result.status!==200) {
      for (const statement of captured) t.diagnostic(await explain(statement));
    }
    return response<Page>(result,200);
  };
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(f.db.pool,mode,tables);
    const first = await page(path);
    assert.equal(first.values.length,1000,mode);
    assert.ok(first.values.every(({worklogId})=>Number.isInteger(worklogId) && worklogId>0),mode);
    const next = new URL(first.nextPage);
    const continuation = await page('/..'+next.pathname+next.search);
    assert.equal(continuation.values.length,1000,mode);
    const previousIds = new Set(first.values.map(({worklogId})=>worklogId));
    assert.ok(continuation.values.every(({worklogId})=>!previousIds.has(worklogId)),mode);
    const calls = captured.splice(0);
    assert.ok(calls.length<=6,mode+' worklog page and assignment statement count');
    const scans = calls.filter(({sql})=>sql.includes('__taskcup_cursor'));
    assert.equal(scans.length,2,mode);
    const [opening,seek] = [await explain(scans[0]!),await explain(scans[1]!)];
    t.diagnostic(mode+' first\n'+opening+'\ncontinuation\n'+seek);
    for (const plan of [opening,seek]) {
      assert.match(plan,/Index Scan using worklog_entries_sync_idx on worklog_entries/,mode);
      assert.match(plan,/Index Scan using issues_pkey on issues/,mode);
      assert.doesNotMatch(plan,/Seq Scan on (?:worklog_entries|issues)\b/,mode);
      assert.doesNotMatch(plan,/Sort Key: .*updated_at.*\bid\b/,mode);
    }
    assert.match(seek,/Index Cond: .*ROW\((?:w\.)?updated_at, (?:w\.)?id\) >/i,mode);
    for (const statement of calls.filter(({sql})=>sql.includes('UPDATE worklog_entries r'))) {
      const plan = await explain(statement);
      assert.match(plan,/Index (?:Only )?Scan using worklog_entries_pkey/,mode);
      assert.doesNotMatch(plan,/Seq Scan on worklog_entries\b/,mode);
    }
  }
});
