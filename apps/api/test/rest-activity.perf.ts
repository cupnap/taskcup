import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issue_comments','issue_history','worklog_entries','query_documents'];

for (const mode of perfStatsModes()) test('REST activity p95 under 100 ms with 9000 restricted entries (' + mode + ')', async t => {
  for (let cycle = 1; cycle <= 3; cycle++) await t.test('run ' + cycle, async sub => {
    const f = await issueFixture(sub);
    const issue = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Ревизия контейнера в Новгороде'}),201);
    await disablePerfAutoAnalyze(f.db.pool,tables);
    await f.db.pool.query(`INSERT INTO issue_comments(issue_id,author_id,body,created_at,visibility_kind,visibility_target,visibility_project_id)
      SELECT $1,$2,'Акт осмотра коробки ' || n || ' принят в обработку',
        timestamptz '2025-11-10T12:00Z' + make_interval(secs=>n),
        CASE WHEN n%10<>0 THEN 'role' ELSE 'public' END,CASE WHEN n%10<>0 THEN 'member' END,
        CASE WHEN n%10<>0 THEN (SELECT project_id FROM issues WHERE id=$1) END FROM generate_series(1,10000) n`,[issue.id,f.member.id]);
    await f.db.pool.query(`INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment,created_at,restriction)
      SELECT $1,$2,1800,stamp,'Сверка номера пломбы ' || n,stamp,CASE WHEN n%10<>0 THEN 'role:member' END
      FROM (SELECT n,timestamptz '2025-11-10T12:00Z' + make_interval(secs=>n) AS stamp FROM generate_series(1,10000) n) times`,[issue.id,f.member.id]);
    await f.db.pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at,worklog_restriction)
      SELECT $1,$2,'remainingEstimate',to_jsonb(n*60),to_jsonb((n+1)*60),
        timestamptz '2025-11-10T12:00Z' + make_interval(secs=>n),
        CASE WHEN n%10<>0 THEN 'role:member' END FROM generate_series(1,10000) n`,[issue.id,f.member.id]);
    await analyzePerfTables(f.db.pool,mode,tables);
    const budgetFailures: string[] = [];
    const restIssue = '/../rest/api/3/issue/' + issue.key;
    for (const [name,url,collection] of [
      ['comments',restIssue + '/comment?maxResults=50','comments'],
      ['embedded comments',restIssue + '?fields=comment','comments'],
      ['worklog',restIssue + '/worklog?maxResults=50','worklogs'],
      ['activity','/issues/' + issue.key + '/activity?limit=50','items'],
      ['history','/issues/' + issue.key + '/history?limit=50','items'],
    ] as const) {
      const samples = [];
      for (let i = 0; i < 24; i++) {
        const start = performance.now();
        const result = await response<Record<string,unknown>>(await f.request(f.viewer,url),200);
        const page = name === 'embedded comments'
          ? (result.fields as {comment:Record<string,unknown>}).comment : result;
        assert.equal((page[collection] as unknown[]).length,50);
        assert.equal(page.total,collection === 'items' ? undefined : 1000);
        if (i >= 4) samples.push(performance.now()-start);
      }
      samples.sort((a,b) => a-b);
      const p95 = samples[Math.ceil(samples.length*.95)-1]!;
      sub.diagnostic(name + ' p95=' + p95.toFixed(1) + 'ms');
      if (p95 >= 100) budgetFailures.push(name + ' p95 ' + p95.toFixed(1) + 'ms exceeds 100ms');
    }
    assert.deepEqual(budgetFailures,[]);
  });
});
