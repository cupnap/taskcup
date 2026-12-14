import type {TestDataset} from '../harness';
import {perfIssues, perfProject} from '../perf-datasets';
import {disablePerfAutoAnalyze} from '../perf-stats';

export const worklogPerfKey = 'WTIME';
const count = 200_000;
const batch = 20_000;
export const worklogPerfTables = ['issues', 'worklog_entries', 'worklog_estimates', 'worklog_subtask_totals', 'release_issue_versions'];
const base = perfIssues(worklogPerfKey, count);
export const worklogPerfDataset: TestDataset = {
  name: 'worklog200000review',
  sources: [...base.sources, __filename],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, worklogPerfTables);
    await base.build(pool);
    const {id} = await perfProject(pool, worklogPerfKey);
    await pool.query(`UPDATE issues i SET parent_id=parent.id,type_id=t.id
      FROM issues parent JOIN issue_types t ON t.project_id=parent.project_id AND t.subtask
      WHERE i.project_id=$1 AND parent.project_id=i.project_id AND i.number%40=0 AND parent.number=i.number-39`, [id]);
    // Keep each import within the database transaction budget. Autoanalyze
    // stays off, so the clone for stale measurements has no post-import stats.
    for (let first = 1; first <= count; first += batch) {
      const values = [id, first, first + batch - 1];
      await pool.query(`INSERT INTO worklog_estimates(issue_id,original_seconds,remaining_seconds)
        SELECT i.id,3600+(i.number%72)*1800,1800+(i.number%48)*1800 FROM issues i
        WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND i.number%3=0`, values);
      await pool.query(`INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment,restriction)
        SELECT i.id,i.author_id,1800+(i.number%16)*300,'2026-03-16 09:00Z'::timestamptz+(i.number%90)*interval '1 day',
          CASE WHEN i.number%113=0 THEN 'Проверили термодатчик за закрытыми воротами' ELSE 'Сверили отчёт по автомобильным накладным' END,
          CASE WHEN i.number%7=0 THEN 'role:admin' END
        FROM issues i WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND i.number%5=0`, values);
    }
    await pool.query(`WITH version AS (
        INSERT INTO release_versions(project_id,name,position) VALUES($1,'Осенняя поставка',1) RETURNING id,project_id
      ) INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
        SELECT i.project_id,i.id,'fixVersions',v.id FROM version v JOIN issues i USING(project_id) WHERE i.number%5=0`, [id]);
  },
};
