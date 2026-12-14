// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isolateBackfillReadiness,observeCompletedBackfill} from '../src/core/backfill-readiness';
import {commentSearchBackfill} from '../src/core/comment-audience';
import {liveRestrictedComments} from '../src/modules/query/comment-search';
import {legacySearchBackfills} from '../src/modules/query/document-backfill';
import {textPredicate} from '../src/modules/query/fulltext';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer,type TestDataset} from './harness';
import {perfProject,perfSources,seedPortion} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze} from './perf-stats';

const tables = ['issues','issue_comments','query_documents','query_document_issue_rows'];
const dataset:TestDataset = {
  name:'commentupgradeplans',sources:[__filename,...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    for (let count=seedPortion; count<=200_000; count+=seedPortion)
      await seedPerfIssues(pool,'DEPOT',count,{analyze:false});
    const project = await perfProject(pool,'DEPOT');
    await pool.query(`
      INSERT INTO issue_comments(issue_id,author_id,body,visibility_kind,visibility_project_id)
      SELECT id,$2,CASE WHEN number%127=0 THEN 'Проверили каскадный термостат'
        WHEN number%3=0 THEN 'Перенести приход на вечернюю смену'
        ELSE 'Уточнили время выдачи товара №'||number END,
        CASE WHEN number%23=0 THEN 'internal' ELSE 'public' END,
        CASE WHEN number%23=0 THEN project_id END
      FROM issues WHERE project_id=$1 AND number%4=0`,[project.id,project.ownerId]);
  },
};

test('comment upgrade preserves indexed text matches and number cursor on 200,000 issues before and after ANALYZE',async t=>{
  const {db,close} = await createTestServer(undefined,dataset);
  t.after(close);
  const project = await perfProject(db.pool,'DEPOT');
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(db.pool,mode,tables);
    for (const ready of [false,true]) {
      isolateBackfillReadiness();
      for (const name of legacySearchBackfills) observeCompletedBackfill(name);
      if (ready) observeCompletedBackfill(commentSearchBackfill);
      const predicate = textPredicate('comment','$1',false,true,'$2');
      const {rows} = await db.pool.query<{ 'QUERY PLAN':string }>(
        `EXPLAIN SELECT i.id FROM issues i WHERE i.project_id=$3 AND ${predicate} ORDER BY i.number LIMIT 51`,
        ['термостат',project.ownerId,project.id],
      );
      const plan = rows.map(row=>row['QUERY PLAN']).join('\n');
      t.diagnostic(mode+' projection '+(ready ? 'ready' : 'pending')+'\n'+plan);
      assert.match(plan,/query_documents_(comment_terms|terms)/);
      if (!ready) assert.match(plan,/Index Scan using issue_comments_pkey/);
      assert.doesNotMatch(plan,/Seq Scan on (issues|issue_comments|query_documents)\b/);
      assert.doesNotMatch(plan,/Sort\s+\(.*rows=(?:[2-9]\d{4,}|1\d{5,})\b/);
    }

    const restricted = await db.pool.query<{ 'QUERY PLAN':string }>('EXPLAIN ' + liveRestrictedComments);
    const restrictedPlan = restricted.rows.map(row=>row['QUERY PLAN']).join('\n');
    t.diagnostic(mode+' restricted comments\n'+restrictedPlan);
    assert.match(restrictedPlan,/Index Only Scan using issue_comments_restricted/);
    assert.doesNotMatch(restrictedPlan,/Seq Scan on (issues|issue_comments)\b/);

    const {rows:[cursor]} = await db.pool.query<{id:string}>('SELECT id FROM issues ORDER BY id LIMIT 1');
    const {rows} = await db.pool.query<{ 'QUERY PLAN':string }>(
      'EXPLAIN SELECT id,number FROM issues WHERE ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT $2 FOR SHARE',
      [cursor!.id,500],
    );
    const plan = rows.map(row=>row['QUERY PLAN']).join('\n');
    t.diagnostic(mode+' number cursor\n'+plan);
    assert.match(plan,/Index Scan using issues_pkey/);
    assert.doesNotMatch(plan,/Seq Scan|Sort/);
  }
});
