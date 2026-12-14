import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Pool} from 'pg';
import type {Issue} from '@taskcup/shared';
import {settleBackfills} from '../src/core/backfills';
import {migrate} from '../src/migrate';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

const key = 'MIGR';
const count = 200_000;
const dataset = perfIssues(key,count,25_000);
const resources = [
  'issues','projects','issue_comments','worklog_entries','boards','board_sprints','project_components','release_versions','issue_links',
];

function percentile95(values:number[]) {
  return values.sort((left,right)=>left-right)[Math.ceil(values.length*0.95)-1]!;
}

for (const mode of perfStatsModes()) test('REST ID upgrade keeps 200,000 existing issues readable and writable ('+mode+')',async t=>{
  for (let run=1;run<=3;run++) await t.test('run '+run,async t=>{
    const f = await issueFixture(t,undefined,dataset);
    const {id} = await perfProject(f.db.pool,key);
    await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')",[id,f.member.id]);
    for (const table of resources) await f.db.pool.query(`ALTER TABLE ${table} DROP COLUMN rest_id`);
    // Restore the pending state of the ID upgrade on the pre-existing issue rows.
    // Dropping the columns removes the owned sequences and their dependent indexes.
    await f.db.pool.query(`DELETE FROM taskcup_migrations
      WHERE left(name,4) IN ('2752','2756','2757','2758','2759','2760','2761','2762','2763','2764','2765','2771','2774')`);
    await f.db.pool.query(`DELETE FROM core_backfills
      WHERE name LIKE 'rest.require_numeric_ids.%' OR name LIKE 'rest.numeric_ids.%'`);
    await analyzePerfTables(f.db.pool,mode,['issues']);
    const read = async () => {
      const issue = await response<Issue>(await f.request(f.member,'/issues/'+key+'-'+count),200);
      assert.equal(issue.key,key+'-'+count);
    };
    const write = async (index:number) => {
      const title = 'Проверить строку приёмки '+index;
      const issue = await response<Issue>(await f.request(f.member,'/projects/'+id+'/issues','POST',{title}),201);
      assert.equal(issue.title,title);
      return issue.id;
    };
    await read();
    await write(0);
    const pool = new Pool({connectionString:process.env.DATABASE_URL});
    let completed = false;
    const upgrade = migrate(pool).then(() => settleBackfills(pool)).finally(async ()=>{
      completed = true;
      await pool.end();
    });
    const sample = async (action:(index:number)=>Promise<unknown>)=>{
      const durations = [];
      for (let index=1;!completed;index++) {
        const start = performance.now();
        await action(index);
        durations.push(performance.now()-start);
        await delay(10);
      }
      return durations;
    };
    const [reads,writes] = await Promise.all([sample(read),sample(write),upgrade])
      .finally(()=>upgrade.catch(()=>undefined));
    assert.ok(reads.length>=30 && writes.length>=30,'requests must overlap the active migration');
    const readMs = percentile95(reads);
    const writeMs = percentile95(writes);
    t.diagnostic(mode+' run '+run+' HTTP p95 ms: read='+readMs.toFixed(2)+' ('+reads.length+'), create='+
      writeMs.toFixed(2)+' ('+writes.length+')');
    assert.ok(Math.max(readMs,writeMs)<300);
    const {rows:[result]} = await f.db.pool.query<{total:number;mapped:number}>(`
      SELECT count(*)::int AS total,count(DISTINCT rest_id)::int AS mapped FROM issues WHERE project_id=$1`,[id]);
    assert.equal(result?.total,count+writes.length+1);
    assert.equal(result.mapped,result.total);
  });
});
