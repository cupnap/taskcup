import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Board, BoardIssue, BoardSummary, Page} from '@taskcup/shared';
import {sessionCookie, tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

const key = 'BOARDLOAD';
const issueCount = 200_000;
const seed = perfIssues(key,issueCount);
const dataset = {...seed,sources:[...seed.sources,__filename]};

for (const mode of perfStatsModes()) {
  test('Board and backlog card pages keep their latency at 200,000 work items ('+mode+')',async t => {
    for (let run=1; run<=3; run++) await t.test('run '+run,async t => {
      const {db,base,close} = await createTestServer(undefined,dataset);
      t.after(close);
      const project = await perfProject(db.pool,key);
      assert.equal(project.lastNumber,issueCount);
      await analyzePerfTables(db.pool,mode,['issues']);
      const token = randomBytes(32).toString('hex');
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [project.ownerId,tokenHash(token)],
      );
      const headers = {cookie:sessionCookie+'='+token,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
      const boards = '/projects/'+project.id+'/boards';
      const defaultBoard = await response<Page<BoardSummary>>(await fetch(base+boards,{headers}),200);
      assert.ok(defaultBoard.items[0]);
      const kanban = await response<Board>(await fetch(base+boards,{
        headers,method:'POST',body:JSON.stringify({kind:'kanban',name:'Входящие поставки'}),
      }),201);
      for (const [mode,path] of [
        ['board','/boards/'+kanban.id+'/cards?columnId='+kanban.columns[0]!.id+'&limit=50'],
        ['backlog','/boards/'+defaultBoard.items[0].id+'/cards?view=backlog&limit=50'],
      ] as const) {
        const times: number[] = [];
        for (let sample=0; sample<37; sample++) {
          const start = performance.now();
          const page = await response<Page<BoardIssue>>(await fetch(base+path,{headers}),200);
          if (sample>=5) times.push(performance.now()-start);
          assert.equal(page.items.length,50);
          assert.ok(page.nextCursor);
        }
        times.sort((a,b) => a-b);
        const p95 = times[Math.ceil(times.length*0.95)-1]!;
        t.diagnostic(mode+' p95 '+p95.toFixed(2)+' ms');
        assert.ok(p95<300,mode+' cards must stay under 300 ms p95');
      }
    });
  });
}
