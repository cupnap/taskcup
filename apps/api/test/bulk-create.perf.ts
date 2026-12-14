import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {sessionCookie, tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

const key = 'BULKNEW';
const issueCount = 200_000;
const seed = perfIssues(key,issueCount);
const dataset = {...seed,sources:[...seed.sources,__filename]};

for (const mode of perfStatsModes()) {
  test('creation p95 during eight batches of 50 on 200,000 work items ('+mode+')',async t => {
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
    const post = (path:string,body:unknown) => fetch(base+path,{headers,method:'POST',body:JSON.stringify(body)});
    for (let run=1;run<=3;run++) await t.test('run '+run,async t => {
      const samples: number[] = [];
      const batches: number[] = [];
      let running = true;
      await Promise.all([
        (async () => {
          try {
            for (let batch=0;batch<8;batch++) {
              const started = performance.now();
              const {items} = await response<{items:{issue?:Issue;errorCode?:string}[]}>(await post('/bulk/create',{
                items:Array.from({length:50},(_,i) => ({
                  projectId:project.id,fields:{title:`Заявка склада ${run}/${batch}/${i}`,description:'Сверить документы перед отгрузкой.'},
                })),
                notify:false,
              }),201);
              batches.push(performance.now()-started);
              assert.equal(items.length,50);
              assert.equal(items.filter(item => item.issue).length,50,JSON.stringify(items.filter(item => !item.issue)));
            }
          } finally {
            running = false;
          }
        })(),
        (async () => {
          while (running) {
            const started = performance.now();
            await response<Issue>(await post('/projects/'+project.id+'/issues',{
              title:'Ручная заявка склада '+samples.length,
            }),201);
            samples.push(performance.now()-started);
          }
        })(),
      ]);
      samples.sort((a,b) => a-b);
      const p95 = samples[Math.ceil(samples.length*0.95)-1]!;
      t.diagnostic(`create p95 ${p95.toFixed(1)} ms (n=${samples.length}); batches ${batches.map(ms => ms.toFixed(0)).join(', ')} ms`);
      assert.ok(p95<300,'Creating manually during bulk creation must stay under 300 ms p95');
      assert.ok(samples.length>=24,'Collect at least 24 manual creation samples');
    });
  });
}
