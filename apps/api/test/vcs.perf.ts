import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import type { VcsConnection, VcsDevelopment } from '@taskcup/shared';
import { sessionCookie, tokenHash } from '../src/core';
import { createTestServer } from './harness';
import { perfIssues, perfProject } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';
import { response } from './issues-fixture';

const tables = ['issues','vcs_items','vcs_issue_links'];
const secret = 'performance-webhook-secret';
const url = 'http://127.0.0.1:9';
const repository = {id:15,name:'Реестр маршрутов',path_with_namespace:'dispatch/routes',web_url:url+'/dispatch/routes'};
const samples = 60;
const warmup = 10;

async function p95(run:()=>Promise<void>) {
  const timing:number[] = [];
  for (let index=0;index<samples+warmup;index++) {
    const start = performance.now();
    await run();
    if (index>=warmup) timing.push(performance.now()-start);
  }
  timing.sort((a,b) => a-b);
  return timing[Math.ceil(samples*0.95)-1]!;
}

for (const mode of perfStatsModes()) test('Git performance budgets for 200,000 issues ('+mode+' statistics)',async t => {
  for (let index=1;index<=3;index++) await t.test('sample '+index,async sample => {
    const server = await createTestServer(undefined, perfIssues('PERF', 200_000));
    const {db,base} = server;
    const seed = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      await disablePerfAutoAnalyze(seed,tables);
      const project = await perfProject(seed,'PERF');
      const token = randomBytes(32).toString('hex');
      await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[project.ownerId]);
      await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [project.ownerId,tokenHash(token)]);
      const headers = {cookie:sessionCookie+'='+token};
      const settings = await response<VcsConnection>(await fetch(base+'/vcs/connections',{method:'POST',headers:{
        ...headers,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json',
      },body:JSON.stringify({name:'Производительность Git',provider:'gitlab',baseUrl:url,webhookSecret:secret,apiToken:'local-fixture'})}),201);

      const {rows:[repo]} = await seed.query<{id:string}>(
        'INSERT INTO vcs_repositories(connection_id,external_id,name,path,url) VALUES($1,$2,$3,$4,$5) RETURNING id',
        [settings.id,String(repository.id),repository.name,repository.path_with_namespace,repository.web_url],
      );
      await seed.query('INSERT INTO vcs_repository_projects VALUES($1,$2)',[repo!.id,project.id]);
      await seed.query(
        `WITH added AS (
           INSERT INTO vcs_items(repository_id,kind,external_id,title,url,author,happened_at,observed_at,status,reviewers)
           SELECT $1,'request',i.number::text,'Сверка поставки '||i.number,$3||'/-/merge_requests/'||i.number,'Илья Марков',
             now()-(i.number%30)*interval '1 day',now(),CASE WHEN i.number%3=0 THEN 'closed' WHEN i.number%7=0 THEN 'draft' ELSE 'open' END,
             '["Ольга Новикова","Элина Карпова"]'::jsonb
           FROM issues i WHERE i.project_id=$2 AND i.number%50=0
           RETURNING id,kind,external_id
         ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
         SELECT i.id,a.id,a.kind,i.project_id FROM added a JOIN issues i ON i.project_id=$2 AND i.number=a.external_id::integer`,
        [repo!.id,project.id,repository.web_url],
      );
      await seed.query(
        `WITH added AS (
          INSERT INTO vcs_items(repository_id,kind,external_id,title,url,author,happened_at,observed_at,status,reviewers)
          SELECT $1,CASE WHEN n<=500 THEN 'commit' ELSE 'request' END,
             CASE WHEN n<=500 THEN lpad(to_hex(n),40,'0') ELSE (200000+n)::text END,
             'Сверить накладную с ведомостью и сохранить историю '||n,
             $3||CASE WHEN n<=500 THEN '/-/commit/'||lpad(to_hex(n),40,'0') ELSE '/-/merge_requests/'||(200000+n) END,
             'Артур Корнилов',now()-n*interval '1 minute',now(),
             CASE WHEN n<=500 THEN NULL WHEN n%7=0 THEN 'merged' ELSE 'open' END,
             CASE WHEN n<=500 THEN '[]'::jsonb ELSE '["Ксения Тодорова"]'::jsonb END
          FROM generate_series(1,550) n
          RETURNING id,kind
        ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
          SELECT i.id,a.id,a.kind,i.project_id FROM added a CROSS JOIN issues i WHERE i.project_id=$2 AND i.number=1`,
        [repo!.id,project.id,repository.web_url],
      );
      await analyzePerfTables(seed,mode,tables);
      assert.equal(project.lastNumber,200_000);

      const filter = base+'/query/search?'+new URLSearchParams({q:'development[pullrequests].open > 0',limit:'50'});
      const queryMs = await p95(async () => {
        const hits = await response<{items:unknown[]; count:number}>(await fetch(filter,{headers}),200);
        assert.equal(hits.items.length,50);
        assert.equal(hits.count,2668);
      });
      const card = base+'/issues/PERF-1/development';
      const cardMs = await p95(async () => {
        const panel = await response<VcsDevelopment>(await fetch(card,{headers}),200);
        assert.equal(panel.commits.total,500);
        assert.equal(panel.pullRequests.total,50);
        assert.equal(panel.commits.items.length,20);
      });
      sample.diagnostic(`panel p95: ${cardMs.toFixed(1)} ms | TQL p95: ${queryMs.toFixed(1)} ms`);

      const inputs = Array.from({length:1000},(_,n) => {
        const sha = (n+5000).toString(16).padStart(40,'0');
        return {id:sha,message:`PERF-2 Сверить номера отправления и дату поступления партии ${n}`,
          timestamp:'2026-11-21T09:12:33+02:00', url:repository.web_url+'/-/commit/'+sha,
          author:{name:'Эльвира Кузнецова',email:'reviewer@example.test'}};
      });
      async function timedPush(commits:typeof inputs,branch:string,label:string) {
        const delivery = randomUUID();
        const start = performance.now();
        await response(await fetch(base+'/vcs/hooks/'+settings.id,{method:'POST',headers:{
          'content-type':'application/json','x-gitlab-event':'Push Hook','x-gitlab-event-uuid':delivery,'x-gitlab-token':secret,
        },body:JSON.stringify({
          object_kind:'push',event_name:'push',ref:'refs/heads/'+branch,before:'0'.repeat(40),
          after:commits.at(-1)!.id,project_id:repository.id,project:repository,user_id:4,commits,
          total_commits_count:commits.length,
        })}),202);
        let processed = false;
        while (performance.now()-start < 5000) {
          const {rows:[entry]} = await db.pool.query<{status:string;error:string|null}>(
            'SELECT status,error FROM vcs_deliveries WHERE delivery_key=$1',[delivery],
          );
          assert.notEqual(entry?.status,'failed',entry?.error ?? undefined);
          if (entry?.status==='processed') { processed = true; break; }
          await delay(15);
        }
        const pushMs = performance.now()-start;
        sample.diagnostic(`${label}: ${pushMs.toFixed(1)} ms`);
        assert.ok(processed,`${label} delivery did not process`);
        assert.ok(pushMs<2000,`${label} delivery took ${pushMs.toFixed(1)} ms`);
      }
      await timedPush(inputs,'PERF-2-check-inventory','1000-commit');
      const panel = await response<VcsDevelopment>(await fetch(base+'/issues/PERF-2/development',{headers}),200);
      assert.equal(panel.commits.total,1000);

      const firstDistinct = 199_001;
      const acrossIssues = inputs.map((input,n) => ({...input,message:input.message.replace(/^PERF-2 /,`PERF-${firstDistinct+n} `)}));
      await timedPush(acrossIssues,'check-distinct-shipments','1000 distinct issue keys');
      const {rows:[links]} = await seed.query<{total:number}>(
        `SELECT count(DISTINCT i.id)::int AS total FROM issues i JOIN vcs_issue_links l ON l.issue_id=i.id
         WHERE i.project_id=$1 AND i.number>=$2 AND l.kind='commit'`,[project.id,firstDistinct],
      );
      assert.equal(links?.total,1000);
      assert.ok(cardMs<100,`panel p95 was ${cardMs.toFixed(1)} ms`);
      assert.ok(queryMs<300,`TQL p95 was ${queryMs.toFixed(1)} ms`);
    } finally {
      await seed.end();
      await server.close();
    }
  });
});
