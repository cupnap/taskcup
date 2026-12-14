import assert from 'node:assert/strict';
import test from 'node:test';
import {Pool} from 'pg';
import {setTimeout as delay} from 'node:timers/promises';
import {AccessService,visibleDocumentIssueRows} from '../src/core';
import {visibleIssues} from '../src/modules/issues';
import {compileTql} from '../src/modules/query/compiler';
import {withQueryLocale} from '../src/modules/query/errors';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['query_documents','query_document_issue_rows','issue_history','issue_comments','issues','projects','users','project_members','issue_statuses'];

const projects = ['FLEET','CARGO','DEPOT','ROUTE'];
const dataset: TestDataset = {name: 'tqlhistory', sources: [__filename, ...perfSources], async build(pool) {
  await disablePerfAutoAnalyze(pool, tables);
  let actor = '';
  for (const key of projects) actor = (await seedPerfIssues(pool,key,50_000,{analyze: false})).ownerId;
  await pool.query("UPDATE issue_statuses SET name='Done' WHERE category='done'");
  const {rows} = await pool.query<{id:string}>(`
    INSERT INTO users(email,name)
      SELECT 'operator-'||n||'@example.test', CASE WHEN n=1 THEN 'Диспетчер Терминала' ELSE 'Экспедитор '||n END
      FROM generate_series(1,200) n RETURNING id`);
  const team = rows.map(r => r.id);
  await pool.query(`INSERT INTO project_members SELECT p.id,u.id,'viewer'
    FROM projects p CROSS JOIN unnest($1::uuid[]) u(id) WHERE p.key='FLEET'`,[team]);
  for (const key of projects) {
    await pool.query(`
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT i.id,$2,v.field,v.previous,v.next,i.created_at + v.delta
      FROM issues i JOIN projects p ON p.id=i.project_id CROSS JOIN LATERAL (VALUES
        ('assigneeId','null'::jsonb,to_jsonb(($1::uuid[])[1+i.number%200]),interval '1 minute'),
        ('assigneeId',to_jsonb(($1::uuid[])[1+i.number%200]),to_jsonb(($1::uuid[])[1+(i.number+13)%200]),interval '1 hour'),
        ('statusId','null',to_jsonb(i.status_id),interval '2 hours'),
        ('dueDate','null',coalesce(to_jsonb(i.due_date),'null'),interval '2 days'),
        ('labels','[]',to_jsonb(i.labels),interval '3 days')
      ) v(field,previous,next,delta)
      WHERE p.key=$3`, [team,actor,key]);
  }
  await pool.query(`
    INSERT INTO issue_comments(issue_id,author_id,body)
      SELECT id,$1,CASE WHEN number%83=0 THEN 'После замены сканера штрихкоды читаются корректно.'
        ELSE 'Проверили архив смены, акт передан диспетчеру.' END
      FROM issues WHERE number%83=0 OR number%5=0`,[actor]);
  await pool.query("UPDATE issues SET title='Сбой сканера при подготовке груза' WHERE number%151=0");
}};

async function prepare(pool:Pool, reader:string, mode: 'stale' | 'fresh') {
  await pool.query("INSERT INTO project_members SELECT id,$1,'viewer' FROM projects WHERE key=ANY($2::text[])",[reader,projects]);
  await pool.query("UPDATE issue_statuses SET name='Done' WHERE category='done' AND name<>'Done'");
  if (mode === 'fresh')
    for (const table of tables) await pool.query('VACUUM ANALYZE '+table);
}

for (const mode of perfStatsModes('fresh')) test('200k visible issues and 1M history changes meet typical and frequent-word TQL HTTP p95 budgets' + ' (' + mode + ' statistics)',async t => {
  const f = await issueFixture(t, undefined, dataset);
  // Fixture writes, vacuum and diagnostic EXPLAIN use their own connection.
  // Timed requests always use the production HTTP path and its DB timeouts.
  const pool = new Pool({connectionString:process.env.DATABASE_URL});
  const queries = [
    {q:'project = FLEET AND status != Done ORDER BY rank',count:33333},
    {q:'text ~ "сканер"',count:4*(Math.floor(50_000/83)+Math.floor(50_000/151)-Math.floor(50_000/(83*151)))},
    {q:'text ~ "проверили"',count:159880,budget:250},
    {q:'assignee WAS "Диспетчер Терминала"',count:2000},
  ];
  const firstDayOfWeek = 6;
  try {
    await prepare(pool,f.member.id,mode);
    await pool.query(`
      UPDATE users SET time_zone='UTC', regional_formats=$2::jsonb WHERE id=$1
    `, [f.member.id, JSON.stringify({dateFormat:'iso', hourCycle:'h23', firstDayOfWeek})]);
    const {rows:[weekly]} = await pool.query<{count: number}>(`
      SELECT count(*)::int AS count FROM issues
      WHERE created_at < (current_date - ((extract(dow FROM current_date)::int - $1 + 7) % 7) - 56)::timestamp AT TIME ZONE 'UTC'
    `, [firstDayOfWeek]);
    assert.ok(weekly && weekly.count >= 50_000);
    queries.push({q: 'created < startOfWeek("-8w") ORDER BY created DESC', count: weekly.count});
    const volume = await pool.query('SELECT (SELECT count(*)::int FROM issues) AS issues,(SELECT count(*)::int FROM issue_history) AS history');
    assert.deepEqual(volume.rows,[{issues:200000,history:1000000}]);
    const frequent = await pool.query<{ratio:number}>(`SELECT avg((terms @@ plainto_tsquery('russian','проверили'))::int)::float8 AS ratio FROM query_documents`);
    assert.ok(frequent.rows[0]!.ratio>=0.2);
    console.log('Frequent word matches '+(frequent.rows[0]!.ratio*100).toFixed(1)+'% of search documents');

    const actor = {id:f.member.id,sysadmin:false,sessionId:''};
    const access = f.app.get(AccessService);
    const scope = {...visibleIssues(access,actor),documentIssueSql:visibleDocumentIssueRows(access,actor)?.sql};
    for (const {q} of queries) {
      const plan = withQueryLocale({locale:'ru', weekStart:firstDayOfWeek}, () => compileTql(q, scope, actor.id));
      const order = plan.order.map(o => o.column+' '+o.direction+' NULLS '+o.nulls).join(',');
      for (const [kind,sql] of [['page','SELECT q.*,ARRAY[sort0::text,id::text] FROM ('+(plan.pageSql ?? plan.sql)+') q ORDER BY '+order+',id '+plan.order.at(-1)!.direction+' LIMIT 51'],['count',plan.countSql]]) {
        const explain = await pool.query('EXPLAIN (ANALYZE,BUFFERS) '+sql,plan.values);
        console.log(q+' ('+kind+')\n'+explain.rows.map(r => r['QUERY PLAN']).join('\n'));
      }
    }

  } finally {
    await pool.end();
  }

  const budgetFailures: string[] = [];
  for (let run=1;run<=3;run++) {
    const samples = queries.map(() => [] as number[]);
    for (let iteration=0;iteration<23;iteration++) {
      for (const [j,{q,count}] of queries.entries()) {
        const start = performance.now();
        const res = await f.request(f.member,'/query/search?'+new URLSearchParams({q,limit:'50'}));
        const body = await res.json() as {items:unknown[];count:number;nextCursor:string|null};
        const elapsed = performance.now()-start;
        assert.equal(res.status,200,q+': '+JSON.stringify(body));
        assert.equal(body.count,count,q);
        assert.equal(body.items.length,50);
        assert.ok(body.nextCursor);
        if (iteration>=3) samples[j]!.push(elapsed);
      }
    }
    for (const [j,{q,budget = 300}] of queries.entries()) {
      const times = samples[j]!.sort((a,b) => a-b);
      const p95 = times[Math.ceil(times.length*0.95)-1]!;
      console.log('run '+run+' '+q+' HTTP p95 '+p95.toFixed(2)+' ms ('+times.length+' samples)');
      if (p95 >= budget) budgetFailures.push('run '+run+' '+q+' exceeded '+budget+' ms: '+p95.toFixed(2)+' ms');
    }
  }
  assert.deepEqual(budgetFailures, []);
  const was = (count: number) => Array.from({length:count},(_,i) => 'assignee WAS "Экспедитор '+(i+2)+'"').join(' OR ');
  const review = [
    'text ~ "накладная"', 'text ~ "маршрут" ORDER BY summary', 'comment ~ "проверили"',
    'simpleText ~ "сканер"', 'simpleText ~ "маршрута"', 'labels WAS "склад"', 'assignee CHANGED AFTER -7d',
    'status CHANGED', 'status != Done ORDER BY assignee', 'ORDER BY summary','NOT text ~ "сканер"',
    was(60), '('.repeat(30)+was(20)+')'.repeat(30), 'description ~ "накладная" OR summary ~ "сбой" OR comment ~ "акт"',
    'due WAS -3d', 'labels IN ('+Array.from({length:200},(_,i) => 'l'+i).join(',')+')',
    'text ~ "накладная" OR text ~ "маршрут" OR text ~ "номер" OR text ~ "сохранить"',
  ];
  for (let run=1;run<=3;run++) {
    for (const q of review) {
      let cursor: string | null = null;
      for (let page=1;page<=2;page++) {
        const start = performance.now();
        const params = new URLSearchParams({q, limit:'50'});
        if (cursor) params.set('cursor',cursor);
        const res = await f.request(f.member,'/query/search?'+params);
        const body = await res.json() as {nextCursor?:string; error?:{code:string}};
        const elapsed = performance.now()-start;
        console.log('review',run,q.slice(0,72),'page',page,res.status,elapsed.toFixed(1)+' ms');
        assert.ok(elapsed<=2200, 'review request exceeded the 2s deadline plus 200ms: '+q);
        if (q===was(60) || q.startsWith('((((') || q.startsWith('labels IN')) assert.equal(res.status,400);
        else if (res.status!==200) assert.equal(body.error?.code,'TQL_TIMEOUT');
        cursor = body.nextCursor ?? null;
        if (!cursor) break;
      }
    }
  }
  await t.test('40 simultaneous history searches leave another user’s 50k project list under 200 ms', async () => {
    const {rows:[project]} = await f.db.pool.query<{id:string}>("SELECT id FROM projects WHERE key='FLEET'");
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[project!.id,f.viewer.id]);
    const list = '/projects/'+project!.id+'/issues?limit=50';
    const url = '/query/search?'+new URLSearchParams({q:'labels WAS "склад"',limit:'50'});
    const warm = await f.request(f.viewer,list);
    assert.equal(warm.status,200);
    await warm.json();
    for (let run=1;run<=3;run++) {
      const started = performance.now();
      const searches = Array.from({length:40}, async () => {
        const res = await f.request(f.member,url);
        return {res,ms:performance.now()-started};
      });
      try {
        const deadline = performance.now()+1500;
        for (;;) {
          const active = await f.db.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND application_name='taskcup-tql' AND state='active'");
          if (active.rows[0].n>=2) break;
          assert.ok(performance.now()<deadline,'concurrent TQL did not start');
          await delay(5);
        }
        const start = performance.now();
        const res = await f.request(f.viewer,list);
        const body = await res.json() as {items:unknown[]};
        const elapsed = performance.now()-start;
        assert.equal(res.status,200);
        assert.equal(body.items.length,50);
        assert.ok(elapsed<200,'project list took '+elapsed.toFixed(1)+' ms');
        const results = await Promise.all(searches);
        const accepted = results.filter(r=>r.res.status===200);
        const busy = results.filter(r=>r.res.status===429);
        assert.ok(accepted.length>4, 'queued searches should obtain a slot');
        assert.equal(accepted.length+busy.length,40,JSON.stringify(results.map(r=>r.res.status)));
        for (const hit of accepted) assert.equal((await hit.res.json() as {count:number}).count,66664);
        for (const {res,ms} of busy) {
          assert.ok(ms>=5000,'early 429: '+ms);
          assert.ok(Number(res.headers.get('retry-after'))>=1);
          assert.equal((await res.json() as {error:{code:string}}).error.code,'TQL_BUSY');
        }
        console.log('admission',run,accepted.length,'complete,',busy.length,'expired, ordinary GET 200 in',elapsed.toFixed(1),'ms');
      } finally {
        await Promise.allSettled(searches);
      }
    }
  });
  await t.test('all six dashboard counts complete under concurrent full-text load', async () => {
    const url = '/query/count?'+new URLSearchParams({q:'text ~ "проверили"'});
    for (let run=1;run<=3;run++) {
      const start = performance.now();
      const responses = await Promise.all(Array.from({length:6},()=>f.request(f.member,url)));
      for (const res of responses) {
        assert.equal(res.status,200);
        assert.equal((await res.json() as {count:number}).count,159880);
      }
      console.log('dashboard',run,'6/6 counts 200 in',(performance.now()-start).toFixed(1),'ms');
    }
  });
  await t.test('full-text CSV explains the default cap and streams all frequent matches at a raised cap', async () => {
    const url = '/query/export?'+new URLSearchParams({q:'text ~ "проверили"',columns:'key,title'});
    const limited = await f.request(f.member,url);
    assert.equal(limited.status,422);
    assert.equal((await limited.json() as {error:{code:string}}).error.code,'TQL_EXPORT_LIMIT');
    const previous = process.env.QUERY_EXPORT_MAX_ROWS;
    process.env.QUERY_EXPORT_MAX_ROWS = '160000';
    try {
      const start = performance.now();
      const res = await f.request(f.member,url);
      assert.equal(res.status,200);
      let lines = 0;
      for await (const chunk of res.body!) for (const byte of chunk) if (byte===10) lines++;
      assert.equal(lines,159881);
      console.log('CSV frequent full text, 159880 rows in',(performance.now()-start).toFixed(1),'ms');
    } finally {
      if (previous===undefined) delete process.env.QUERY_EXPORT_MAX_ROWS;
      else process.env.QUERY_EXPORT_MAX_ROWS=previous;
    }
  });
  await t.test('CSV exports all 50k project issues in order with the selected list fields', async () => {
    const columns = 'key,title,status,assignee,priority,updatedAt';
    const url = '/query/export?'+new URLSearchParams({q:'project = FLEET ORDER BY rank',columns});
    const start = performance.now();
    const res = await f.request(f.member,url);
    const csv = await res.text();
    assert.equal(res.status,200,csv.slice(0,400));
    const lines = csv.trimEnd().split('\r\n');
    assert.equal(lines.length,50001);
    assert.equal(lines[0],columns);
    assert.match(lines[1]!,/^FLEET-1,/);
    assert.match(lines.at(-1)!,/^FLEET-50000,/);
    console.log('CSV 50000 rows, '+(performance.now()-start).toFixed(1)+' ms');
  });
  await t.test('a broad full-text sort reaches the PostgreSQL deadline and the next search succeeds',async () => {
    const previous = process.env.QUERY_TIMEOUT_MS;
    process.env.QUERY_TIMEOUT_MS = '80';
    try {
      const q = 'text ~ "накладная" OR text ~ "маршрут" ORDER BY summary';
      const started = performance.now();
      const res = await f.request(f.member,'/query/search?'+new URLSearchParams({q}));
      const {error} = await res.json() as {error:{code:string;message:string}};
      assert.equal(res.status,422);
      assert.equal(error.code,'TQL_TIMEOUT');
      assert.match(error.message,/врем/i);
      console.log('PostgreSQL deadline 80 ms, HTTP '+res.status+' '+error.code+', elapsed '+(performance.now()-started).toFixed(2)+' ms');
    } finally {
      if (previous === undefined) delete process.env.QUERY_TIMEOUT_MS;
      else process.env.QUERY_TIMEOUT_MS = previous;
    }
    const res = await f.request(f.member,'/query/search?'+new URLSearchParams({q:'key = FLEET-1'}));
    assert.equal(res.status,200);
    assert.equal((await res.json() as {count:number}).count,1);
  });
});
