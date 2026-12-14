import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Page, ProjectKeyConflict} from '@taskcup/shared';
import {Client} from 'pg';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';
import {nodes, type PlanNode, type Statement} from './query-plan-inspection';

test('project key preview reads a bounded key page without scanning issue grants', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  await pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[[f.admin.id,f.outsider.id]]);
  await disablePerfAutoAnalyze(pool,['projects']);
  await pool.query(`
    WITH added AS (
      INSERT INTO projects(key,name,lead_id)
      SELECT 'PORT'||lpad(n::text,4,'0'), 'Терминал для контейнеров № '||n, CASE WHEN n%16=0 THEN $1::uuid ELSE $2::uuid END
      FROM generate_series(1,320) n RETURNING id,lead_id
    )
    INSERT INTO project_members SELECT id,lead_id,'admin' FROM added`,[f.admin.id,f.outsider.id]);
  const query = Client.prototype.query;
  const pages: Statement[] = [];
  Client.prototype.query = function(this: Client, ...args: unknown[]) {
    const [sql, values] = args;
    if (typeof sql === 'string' && sql.startsWith('SELECT ') && sql.includes('__taskcup_cursor') && sql.includes('regexp_like'))
      pages.push({sql,values: Array.isArray(values) ? values : []});
    return (query as (...rest: unknown[]) => unknown).apply(this,args);
  } as typeof query;
  t.after(() => {Client.prototype.query = query;});
  const projectKeys = (count: number, ordinal: (i: number) => number) =>
    Array.from({length:count},(_,i) => 'PORT'+String(ordinal(i)).padStart(4,'0'));
  const scenarios = [
    {name:'dense',viewer:f.outsider,limit:5,first:projectKeys(5,i => i+1),second:projectKeys(5,i => i+6),bounds:[20,20]},
    {name:'sparse',viewer:f.admin,limit:20,first:projectKeys(20,i => (i+1)*16),second:['SHIP'],bounds:[321,2]},
  ] as const;
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,['projects','project_members']);
    for (const scenario of scenarios) {
      const label = mode+' '+scenario.name;
      const preview = (cursor?: string) => f.request(scenario.viewer, '/admin/settings/project-keys/preview?' +
        new URLSearchParams({limit:String(scenario.limit),...(cursor && {cursor})}), 'POST', {
        projectKeyFormat:'letters-and-digits',projectKeyPattern:'[A-Z]{2}_[A-Z0-9]{7}',projectKeyMaxLength:10,
      });
      const first = await response<Page<ProjectKeyConflict>>(await preview(),200);
      assert.deepEqual(first.items.map(({key}) => key),scenario.first,label);
      assert.ok(first.nextCursor,label);
      const second = await response<Page<ProjectKeyConflict>>(await preview(first.nextCursor),200);
      assert.deepEqual(second.items.map(({key}) => key),scenario.second,label);
      assert.equal(pages.length,2,label + ' must issue one page query per request');
      for (const [i,{sql,values}] of pages.splice(0).entries()) {
        const {rows:[result]} = await pool.query<{'QUERY PLAN': [{Plan: PlanNode}]}>(
          'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) '+sql,values);
        const plan = result!['QUERY PLAN'][0].Plan;
        const entries = [...nodes(plan)];
        assert.ok(!entries.some(node => node['Relation Name'] === 'issues'), label + ' preview reads issue grants');
        for (const name of ['CTE scope','CTE directory']) {
          assert.equal(entries.find(node => node['Subplan Name'] === name)?.['Actual Loops'],1,label+' '+name);
        }
        const keyPlan = [...nodes(plan,true)];
        const scan = keyPlan.find(node => node['Index Name'] === 'projects_key_key');
        assert.ok(scan,label + ' preview misses the key index');
        const visited = (scan['Actual Rows'] ?? 0) + (scan['Rows Removed by Filter'] ?? 0);
        assert.ok(visited <= scenario.bounds[i]!,label + ' preview reads ' + visited + ' project keys');
        assert.ok(!keyPlan.some(node => node['Node Type'] === 'Sort'), label + ' preview sorts the entire project result');
        t.diagnostic(label + ' preview read ' + visited + ' project keys for one page');
      }
    }
  }
});
