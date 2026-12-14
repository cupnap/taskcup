import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {BulkOperation, BulkTask, Issue, IssueOptions} from '@taskcup/shared';
import {sessionCookie, tokenHash} from '../src/core';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const key = 'BULKOPS';
const destinationKey = 'BULKDEST';
const seed = perfIssues(key,issueCount);
const dataset = {
  ...seed,sources:[...seed.sources,__filename],
  async build(pool: Parameters<typeof seed.build>[0]) {
    await disablePerfAutoAnalyze(pool,['query_document_issue_rows']);
    await seed.build(pool);
    await seedPerfIssues(pool,destinationKey,0,{analyze:false});
  },
};

const active = (task: BulkTask) => task.state === 'queued' || task.state === 'running';
const sourceNumber = 1001;

for (const mode of perfStatsModes()) {
  test('200,000 work items keep creation responsive during bulk deletion, archiving, moving and transitions (' + mode + ')',async t => {
    for (let run=1; run<=3; run++) await t.test('run '+run,async t => {
      const {db,base,close} = await createTestServer(undefined,dataset);
      t.after(close);
      const project = await perfProject(db.pool,key);
      const destination = await perfProject(db.pool,destinationKey);
      assert.equal(project.lastNumber,issueCount);
      await analyzePerfTables(db.pool,mode,['issues','query_document_issue_rows']);
      const token = randomBytes(32).toString('hex');
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [project.ownerId,tokenHash(token)],
      );
      const headers = {cookie:sessionCookie+'='+token,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
      const request = (path: string, input?: unknown) => fetch(base+path,{
        headers,method:input === undefined ? 'GET' : 'POST',body:input === undefined ? undefined : JSON.stringify(input),
      });
      const list = '/projects/'+project.id+'/issues';
      const {statuses} = await response<IssueOptions>(await request('/projects/'+project.id+'/issue-options'),200);
      const {types} = await response<IssueOptions>(await request('/projects/'+destination.id+'/issue-options'),200);
      const operations: {operation:BulkOperation; count:number; start:number}[] = [
        {operation:{kind:'delete'},count:1000,start:sourceNumber},
        {operation:{kind:'archive'},count:300,start:2101},
        {operation:{kind:'move',destination:{projectId:destination.id,typeId:types.find(t => t.isDefault)!.id}},count:300,start:2501},
        {operation:{kind:'transition',statusId:statuses.find(s => s.category === 'done')!.id},count:300,start:2901},
      ];
      for (const {operation,count,start} of operations) await t.test(operation.kind,async t => {
        const {rows} = await db.pool.query<{id:string}>(
          'SELECT id FROM issues WHERE project_id=$1 AND number>=$2 AND number<$3 ORDER BY number',
          [project.id,start,start+count],
        );
        assert.equal(rows.length,count);
        const started = performance.now();
        const task = await response<BulkTask>(await request('/bulk/tasks',{
          operation,selection:{issues:rows.map(row => row.id)},notify:false,
        }),202);
        const statusPath = '/bulk/tasks/'+task.id;
        const durations: number[] = [];
        const budget = operation.kind === 'delete' ? 120_000 : 240_000;
        let done = task;
        await Promise.all([
          (async () => {
            try {
              while (active(done) && performance.now()-started<budget) {
                await delay(175);
                done = await response<BulkTask>(await request(statusPath),200);
              }
            } finally {
              if (active(done)) done = await response<BulkTask>(await request(statusPath+'/cancel',{}),200);
            }
          })(),
          (async () => {
            while (active(done) && performance.now()-started<budget) {
              const sampleAt = performance.now();
              await response<Issue>(await request(list,{title:'Ручное создание во время '+operation.kind+' · '+durations.length}),201);
              durations.push(performance.now()-sampleAt);
              await delay(30);
            }
          })(),
        ]);
        const totalMs = performance.now()-started;
        durations.sort((a,b) => a-b);
        const p95 = durations[Math.ceil(durations.length*0.95)-1]!;
        t.diagnostic(operation.kind+' '+done.succeeded+'/'+count+' in '+(totalMs/1000).toFixed(1)+' s; create p95 '+p95.toFixed(1)+' ms (n='+durations.length+')');
        assert.equal(done.state,'completed',JSON.stringify(done.results.find(result => result.errorCode)));
        assert.equal(done.succeeded,count,JSON.stringify(done.results.find(result => result.errorCode)));
        assert.ok(totalMs<budget,operation.kind+' must finish within '+budget/1000+' s');
        assert.ok(durations.length>=24,'Measure at least 24 concurrent creates');
        assert.ok(p95<300,'Concurrent create p95 must stay under 300 ms');
      });
    });
  });
}
