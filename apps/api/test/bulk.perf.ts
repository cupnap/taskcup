import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {BulkSelectionPreview, BulkTask, Issue, IssueSummary, Page, QueryIssue} from '@taskcup/shared';
import {sessionCookie, tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const taskItems = 1_000;
const samples = 32;
const key = 'BULKPERF';
const seed = perfIssues(key,issueCount);
const dataset = {
  ...seed,sources:[...seed.sources,__filename],
  async build(pool: Parameters<typeof seed.build>[0]) {
    await disablePerfAutoAnalyze(pool,['query_document_issue_rows']);
    await seed.build(pool);
  },
};

function p95(values: number[]) {
  return [...values].sort((a,b) => a-b)[Math.ceil(values.length * 0.95)-1]!;
}

for (const mode of perfStatsModes()) {
  test('200,000 work items keep read and write budgets during a 1000-item bulk edit (' + mode + ')',async t => {
    for (let run=1; run<=3; run++) await t.test('run ' + run,async t => {
      const {db,base,close} = await createTestServer(undefined,dataset);
      t.after(close);
      const project = await perfProject(db.pool,key);
      assert.equal(project.lastNumber,issueCount);
      await analyzePerfTables(db.pool,mode,['issues','query_document_issue_rows']);
      const token = randomBytes(32).toString('hex');
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [project.ownerId,tokenHash(token)],
      );
      const headers = {cookie:sessionCookie+'='+token,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
      const request = (path: string, input?: unknown, method = input === undefined ? 'GET' : 'POST') => fetch(base + path,{
        headers,method,body:input === undefined ? undefined : JSON.stringify(input),
      });
      const {rows} = await db.pool.query<{id:string}>(
        'SELECT id FROM issues WHERE project_id=$1 AND number BETWEEN 1001 AND 2000 ORDER BY number',[project.id],
      );
      const selection = {issues:rows.map(r => r.id)};
      const started = performance.now();
      const preview = await response<BulkSelectionPreview>(await request('/bulk/selection',selection),200);
      const previewMs = performance.now()-started;
      assert.equal(preview.items.length,taskItems);
      const tooWide = await request('/bulk/selection',{tql:'project = ' + key});
      assert.equal(tooWide.status,400);
      await tooWide.json();
      const enqueuedAt = performance.now();
      const task = await response<BulkTask>(await request('/bulk/tasks',{
        selection,operation:{kind:'edit',fields:{labels:['успешная сверка']}},notify:false,
      }),202);
      const path = '/projects/' + project.id + '/issues';
      const durations = {list:[] as number[],card:[] as number[],search:[] as number[],create:[] as number[],edit:[] as number[]};
      const measure = async (sample: keyof typeof durations, work: () => Promise<unknown>) => {
        const start = performance.now();
        await work();
        durations[sample].push(performance.now()-start);
      };
      for (let i=0; i<samples; i++) {
        await measure('list',async () => {
          const page = await response<Page<IssueSummary>>(await request(path+'?limit=50'),200);
          assert.equal(page.items.length,50);
          assert.ok(page.nextCursor);
        });
        await measure('card',async () => {
          const issueKey = key + '-' + (2001+179*i);
          assert.equal((await response<Issue>(await request('/issues/'+issueKey),200)).key,issueKey);
        });
        await measure('search',async () => {
          const q = encodeURIComponent('project = '+key+' ORDER BY created DESC');
          const page = await response<Page<QueryIssue>>(await request('/query/search?q='+q+'&limit=50'),200);
          assert.equal(page.items.length,50);
        });
        await measure('create',async () => {
          await response<Issue>(await request(path,{title:'Принять новую поставку · '+i}),201);
        });
        await measure('edit',async () => {
          await response<Issue>(await request('/issues/'+key+'-'+(100_001+i),{labels:['согласовано']},'PATCH'),200);
        });
      }
      let final = task;
      const deadline = enqueuedAt+240_000;
      while (['queued','running'].includes(final.state) && performance.now()<deadline) {
        final = await response<BulkTask>(await request('/bulk/tasks/'+task.id),200);
        if (['queued','running'].includes(final.state)) await delay(200);
      }
      t.diagnostic('preview '+previewMs.toFixed(1)+' ms; '+Object.entries(durations)
        .map(([name,times]) => name+' p95 '+p95(times).toFixed(1)+' ms').join(', ')+'; bulk '+final.succeeded+'/'+final.total+' in '+((performance.now()-enqueuedAt)/1000).toFixed(1)+' s');
      assert.equal(final.state,'completed');
      assert.equal(final.succeeded,taskItems);
      assert.ok(previewMs<300,'Bulk preview must stay under 300 ms');
      assert.ok(p95(durations.list)<150,'List page must stay under 150 ms p95');
      assert.ok(p95(durations.card)<100,'Card must stay under 100 ms p95');
      assert.ok(p95(durations.search)<300,'Search page must stay under 300 ms p95');
      assert.ok(p95(durations.edit)<300,'Editing in the same project must stay under 300 ms p95');
      assert.ok(p95(durations.create)<300,'Creating in the same project must stay under 300 ms p95');
    });
  });
}
