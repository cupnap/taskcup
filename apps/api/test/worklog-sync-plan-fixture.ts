import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {perfSources} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

export const tables = ['issues','worklog_entries'];
export const keys = ['CHECKIN','CLEAR','DELIVERY','RETURNS'];
export const dataset:TestDataset = {
  name:'restworklogsyncplans',
  sources:[__filename,...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    await pool.query('ALTER TABLE worklog_entries ALTER COLUMN rest_id DROP NOT NULL');
    for (const key of keys) {
      await seedPerfIssues(pool,key,50_000,{analyze:false});
      for (let batch=0;batch<5;batch++) {
        await pool.query(`
          INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,updated_at,comment,restriction,rest_id)
          SELECT i.id,i.author_id,900+(i.number%120)*60,stamp,stamp,'Сверка маркировки отправления №'||i.number,
            CASE WHEN i.number%11=0 THEN 'role:member' END,
            CASE WHEN i.number%83<>0 THEN nextval('worklog_entries_rest_id_seq') END
          FROM issues i JOIN projects p ON p.id=i.project_id
          CROSS JOIN generate_series(1,$4) n
          CROSS JOIN LATERAL (SELECT date_trunc('year',now(),'UTC')-interval '1 year' +
            make_interval(days=>i.number%350,secs=>i.number/60+n*2000) AS stamp) time
          WHERE p.key=$1 AND i.number>$2 AND i.number<=$3`,
        [key,batch*10_000,(batch+1)*10_000,key===keys[0] ? 10 : 1]);
      }
    }
  },
};
