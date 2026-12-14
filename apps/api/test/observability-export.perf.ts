import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ObservabilityExport } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';
import { perfIssues, perfProject } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const issueCount = 200_000;
const key = 'BIPERF';
const route = '/admin/observability/exports';

for (const mode of perfStatsModes()) test('BI export stages and streams 200,000 issues while foreground CRUD stays responsive ('+mode+')',async t => {
  for (let run = 1; run <= 3; run++) await t.test('run '+run,async t => {
    const f = await issueFixture(t,undefined,perfIssues(key,issueCount));
    const p = await perfProject(f.db.pool,key);
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
    await f.db.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'admin')",[p.id,f.admin.id]);
    await disablePerfAutoAnalyze(f.db.pool,['observability_export_issues']);
    await analyzePerfTables(f.db.pool,mode,['issues']);

    const start = performance.now();
    const job = await response<ObservabilityExport>(await f.request(f.admin,route,'POST',{projectIds:[p.id]}),201);
    const read = async () => response<ObservabilityExport>(await f.request(f.admin,route+'/'+job.id),200);
    let running = await read();
    while (running.state === 'queued' && performance.now()-start<10_000) {
      await delay(20);
      running = await read();
    }
    assert.equal(running.state,'running',JSON.stringify(running));
    const issuePath = '/projects/'+p.id+'/issues';
    const probes = [
      () => f.request(f.admin,issuePath+'?limit=50').then(r=>response(r,200)),
      () => f.request(f.admin,'/issues/'+key+'-100000').then(r=>response(r,200)),
      () => f.request(f.admin,issuePath,'POST',{title:'Проверить сводку отправлений в ходе выгрузки'}).then(r=>response(r,201)),
    ];
    const times: number[][] = [[],[],[]];
    for (let sample = 0; sample < 30; sample++) for (const [index,probe] of probes.entries()) {
      const began = performance.now();
      await probe();
      if (sample >= 5) times[index]!.push(performance.now()-began);
    }
    assert.equal((await read()).state,'running','Foreground probes must finish while export batches are still running');
    let done = await read();
    while (done.state === 'running' && performance.now()-start<180_000) {
      await delay(100);
      done = await read();
    }
    assert.equal(done.state,'completed',JSON.stringify(done));
    assert.equal(done.rowCount,issueCount,'New issues created after the export starts must stay outside the batch');
    const stagedMs = performance.now()-start;
    const p95 = times.map(values=>values.sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1]!);
    t.diagnostic(`${mode} run ${run}: staged ${done.rowCount} in ${(stagedMs/1000).toFixed(2)} s, list/card/create p95 ${p95.map(v=>v.toFixed(2)).join(' / ')} ms`);
    for (const [index,budget] of [300,100,300].entries()) assert.ok(p95[index]!<budget,'Foreground request p95 exceeded '+budget+' ms');

    if (run === 1) {
      const downloadStart = performance.now();
      const csv = await f.request(f.admin,route+'/'+job.id+'/download');
      assert.equal(csv.status,200);
      const stream = csv.body!.getReader();
      let rows = 0;
      let bytes = 0;
      for (;;) {
        const {done,value} = await stream.read();
        if (done) break;
        bytes += value.byteLength;
        for (const byte of value) if (byte === 10) rows++;
      }
      assert.equal(rows,issueCount+1);
      t.diagnostic(`${mode} streamed ${rows-1} rows (${bytes} bytes) in ${((performance.now()-downloadStart)/1000).toFixed(2)} s`);
    }
  });
});
