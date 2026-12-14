import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

type Card = {id:string;key:string};
type IssuePage = {issues:Card[];nextPageToken:string|null;startAt:number;total:number};
const key = 'AGLP';
const issueCount = 200_000;

async function latency(call: () => Promise<unknown>) {
  const samples = [];
  for (let index=0;index<35;index++) {
    const started = performance.now();
    await call();
    if (index >= 5) samples.push(performance.now()-started);
  }
  samples.sort((a,b) => a-b);
  return samples[Math.ceil(samples.length*0.95)-1]!;
}

async function rankProbePlans(db: Awaited<ReturnType<typeof issueFixture>>['db'], projectId: string) {
  return db.transaction(async ({client}) => {
    await client.query('SET LOCAL enable_sort=off');
    const plans = [];
    for (const after of [null, '000186a00000000000000000']) {
      const {rows} = await client.query<{'QUERY PLAN':string}>(
        'EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) SELECT id,board_rank FROM issues ' +
        'WHERE project_id=$1 AND deleted_at IS NULL AND archived_at IS NULL AND board_rank IS NOT NULL ' +
        (after ? 'AND board_rank>$2 ' : '') +
        'ORDER BY board_rank ASC NULLS LAST LIMIT 513', after ? [projectId,after] : [projectId],
      );
      const plan = rows.map(row=>row['QUERY PLAN']).join('\n');
      assert.match(plan,/Index Scan using issues_board_rank_unique .*actual rows=513/,plan);
      assert.doesNotMatch(plan,/\bSort\b/,plan);
      if (after) assert.match(plan,/Index Cond: .*board_rank.*>/,plan);
      plans.push(plan);
    }
    return plans;
  });
}

for (const mode of perfStatsModes()) test('Jira Agile, search and worklog sync p95 on 200,000 issues (' + mode + ')', async t => {
  for (let run=1;run<=3;run++) await t.test('run ' + run, async t => {
    const f = await issueFixture(t,undefined,perfIssues(key,issueCount,25_000));
    const {id} = await perfProject(f.db.pool,key);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[id,f.member.id]);
    const {rows:[board]} = await f.db.pool.query<{id:string}>("SELECT id FROM boards WHERE project_id=$1 AND kind='scrum'",[id]);
    const base = '/../rest/agile/1.0';
    const sprint = await response<{id:string}>(await f.request(f.member,base + '/sprint','POST',{
      originBoardId:board!.id,name:'Инвентаризация оборудования склада',
    }),201);
    await f.db.pool.query(`UPDATE issues SET board_sprint_id=(SELECT id FROM board_sprints WHERE rest_id=$2)
      WHERE project_id=$1 AND number BETWEEN 70000 AND 74000`,[id,sprint.id]);
    await f.db.pool.query(`INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,updated_at,restriction,comment)
      SELECT id,$2,1200,statement_timestamp()-interval '3 hours',statement_timestamp()-interval '2 hours',
        CASE WHEN number%10=0 THEN 'role:admin' END,'Ревизия пломб и накладных'
      FROM issues WHERE project_id=$1 AND number BETWEEN 1 AND 2500`,[id,f.member.id]);
    const {rows:removed} = await f.db.pool.query<{rest_id:string}>(`WITH removed AS (
      DELETE FROM worklog_entries WHERE issue_id IN (
        SELECT id FROM issues WHERE project_id=$1 AND number BETWEEN 1001 AND 1500
      ) RETURNING rest_id,issue_id,project_id,restriction
    ) INSERT INTO worklog_tombstones(rest_id,issue_id,project_id,restriction,deleted_at)
      SELECT rest_id,issue_id,project_id,restriction,statement_timestamp()-interval '2 hours'
      FROM removed RETURNING rest_id`,[id]);
    assert.equal(removed.length,500);
    await analyzePerfTables(f.db.pool,mode,['issues','board_sprint_history','worklog_entries','worklog_tombstones']);
    const path = base + '/board/' + board!.id;
    const boardPage = async (relative: string) => {
      const result = await response<IssuePage>(await f.request(f.member,relative),200);
      assert.equal(result.issues.length,50);
      assert.ok(result.nextPageToken);
      return result;
    };
    const page = await boardPage(path + '/backlog');
    const next = path + '/backlog?nextPageToken=' + page.nextPageToken;
    const nextPage = await boardPage(next);
    assert.equal(nextPage.startAt,page.issues.length);
    assert.equal(nextPage.total,page.total);
    assert.notEqual(nextPage.issues[0]?.id,page.issues[0]?.id);
    const cardPath = base + '/issue/' + page.issues[0]!.id;
    const filtered = path + '/backlog?' + new URLSearchParams({jql:'labels = "доставка" AND project = "AGLP"'});
    const boardMs = await latency(() => boardPage(path + '/issue'));
    const backlogMs = await latency(() => boardPage(path + '/backlog'));
    const backlogNextMs = await latency(() => boardPage(next));
    const sprintMs = await latency(() => boardPage(base + '/sprint/' + sprint.id + '/issue'));
    const filteredMs = await latency(() => boardPage(filtered));
    const cardMs = await latency(async () => {
      const card = await response<Card>(await f.request(f.member,cardPath),200);
      assert.equal(card.id,page.issues[0]!.id);
    });
    const rest = '/../rest/api/3';
    const search = rest+'/search?'+new URLSearchParams({jql:'project = AGLP AND labels = "доставка"',maxResults:'50',fields:'summary'});
    const searchMs = await latency(async ()=>{
      const result = await response<{issues:Card[];total:number}>(await f.request(f.member,search),200);
      assert.equal(result.issues.length,50);
      assert.ok(result.total > 50);
    });
    const updated = rest+'/worklog/updated?since=0';
    const deleted = rest+'/worklog/deleted?since=0';
    const updateRows = await response<{values:{worklogId:number}[];nextPage:string}>(await f.request(f.member,updated),200);
    assert.equal(updateRows.values.length,1000);
    assert.ok(updateRows.nextPage);
    const updatedMs = await latency(async ()=>{
      const page = await response<{values:unknown[]}>(await f.request(f.member,updated),200);
      assert.equal(page.values.length,1000);
    });
    const deletedMs = await latency(async ()=>{
      const page = await response<{values:unknown[]}>(await f.request(f.member,deleted),200);
      assert.equal(page.values.length,450);
    });
    const listMs = await latency(async ()=>{
      const rows = await response<unknown[]>(await f.request(f.member,rest+'/worklog/list','POST',{
        ids:updateRows.values.map(({worklogId})=>worklogId),
      }),200);
      assert.equal(rows.length,1000);
    });
    t.diagnostic(mode + ' run ' + run + ', HTTP p95 ms: board=' + boardMs.toFixed(2) + ', backlog=' + backlogMs.toFixed(2) +
      ', backlog next=' + backlogNextMs.toFixed(2) + ', sprint=' + sprintMs.toFixed(2) +
      ', filtered=' + filteredMs.toFixed(2) + ', card=' + cardMs.toFixed(2) +
      ', search=' + searchMs.toFixed(2) + ', worklog updated/deleted/list=' +
      [updatedMs,deletedMs,listMs].map(ms=>ms.toFixed(2)).join('/'));
    assert.ok(Math.max(boardMs,backlogMs,backlogNextMs,filteredMs)<250);
    assert.ok(Math.max(sprintMs,searchMs,updatedMs,deletedMs,listMs)<300);
    assert.ok(cardMs<100);
    if (run === 1) for (const plan of await rankProbePlans(f.db,id)) t.diagnostic(plan);
  });
});
