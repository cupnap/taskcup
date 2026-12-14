import type {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import {perfSources} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';
import {planTables} from './query-plan-dataset';

export const tables = [...planTables, 'projects','project_members','permission_schemes','permission_rules',
  'permission_assignments','permission_levels','issue_counters','project_keys'];
export const dataset = {
  name: 'projectpermissionscale',
  sources: [__filename, ...perfSources],
  async build(pool:Pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await seedPerfIssues(pool, 'NORTH', 100_000, {analyze:false});
    await seedPerfIssues(pool, 'SOUTH', 100_000, {analyze:false});
  },
};

export async function grow(pool: Pool, owner: string, before: number, after: number) {
  await pool.query(`INSERT INTO projects(key,name,lead_id)
    SELECT 'DEP'||n,'Региональный склад '||n,$1 FROM generate_series($2::int,$3::int) n`, [owner,before+1,after]);
  await pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,labels)
    SELECT p.id,n,t.id,s.id,r.id,'Сверка накладных '||n,$1,ARRAY[CASE WHEN n%3=0 THEN 'склад' ELSE 'доставка' END]
    FROM projects p CROSS JOIN generate_series(1,7) n
    JOIN issue_types t ON t.project_id=p.id AND t.position=2
    JOIN issue_statuses s ON s.project_id=p.id AND s.position=1+n%3
    JOIN issue_priorities r ON r.position=1+n%5
    WHERE p.key IN (SELECT 'DEP'||n FROM generate_series($2::int,$3::int) n)`, [owner,before+1,after]);
  await pool.query(`UPDATE issue_counters SET last_number=7
    WHERE project_id IN (SELECT id FROM projects WHERE key IN (SELECT 'DEP'||n FROM generate_series($1::int,$2::int) n))`,
  [before+1,after]);
}
