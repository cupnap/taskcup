import {seedPerfIssues} from '../src/seed-perf';
import {perfSources} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

export const hierarchyLinkCount = 200_000;
export const hierarchyPerfTables = ['issues','issue_history','issue_types','issue_hierarchy_transfers'];
export const hierarchyLinks = {
  name: 'hierarchylinks200k',
  sources: [__filename,...perfSources],
  async build(pool: Parameters<typeof seedPerfIssues>[0]) {
    await disablePerfAutoAnalyze(pool,hierarchyPerfTables);
    const project = await seedPerfIssues(pool,'MOVE',0,{analyze:false});
    // Keep the stable FK check plan on the import connection. The cloned
    // benchmark sessions still use the default planner and untouched statistics.
    const seed = await pool.connect();
    try {
      await seed.query('SET enable_seqscan=off');
      const {rows: [parent]} = await seed.query<{id: string}>(
        `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
         SELECT p.id,1,t.id,s.id,r.id,'Перестроить сеть доставки',p.lead_id FROM projects p
         JOIN issue_types t ON t.project_id=p.id AND t.epic
         JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
         JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.id=$1 RETURNING id`,[project.id]);
      for (let first=2; first<=hierarchyLinkCount+1; first+=10_000) {
        await seed.query(
          `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id,parent_id)
           SELECT $1,n,t.id,s.id,r.id,'Перепроверить документы рейса ' || n,
             CASE WHEN n%2=0 THEN '' ELSE 'Региональный склад. ' || repeat('Сверить ведомость отправки. ',10) END,
             p.lead_id,$2
           FROM generate_series($3::int,$4::int) n
           JOIN projects p ON p.id=$1 JOIN issue_types t ON t.project_id=p.id AND t.name='История'
           JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
           JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`,
          [project.id,parent!.id,first,Math.min(first+9_999,hierarchyLinkCount+1)]);
      }
    } finally {
      try { await seed.query('RESET enable_seqscan'); } finally { seed.release(); }
    }
    await pool.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1',[project.id,hierarchyLinkCount+1]);
  },
};
