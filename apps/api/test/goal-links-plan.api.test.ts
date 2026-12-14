// @dataset-cache
import assert from 'node:assert/strict';
import test from 'node:test';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {captureStatements, planNodes} from './import-plan-capture';
import {issueFixture, response} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';

const tables = ['issues','projects','project_goals','goal_issue_links'];
const dataset: TestDataset = {
  name: 'goallinkcandidates',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, 'FREIGHT', 200_000, {analyze:false});
    await pool.query(`
      INSERT INTO projects(key,name,lead_id)
      SELECT 'YARD'||n,'Товарный двор '||n,$1 FROM generate_series(1,500) n`, [project.ownerId]);
    await pool.query(`
      INSERT INTO project_goals(project_id,name,owner_id)
      SELECT id,'Сократить простой на складе '||key,lead_id FROM projects WHERE key LIKE 'YARD%'`);
    await pool.query(`
      INSERT INTO goal_issue_links(issue_id,goal_id)
      SELECT i.id,g.id FROM issues i JOIN projects p ON p.key='YARD'||(1+i.number%500)
      JOIN project_goals g ON g.project_id=p.id WHERE i.project_id=$1`, [project.id]);
  },
};

test('issue goal presentation reads only links on the selected issue and checks their project grants', async t => {
  const f = await issueFixture(t,undefined,dataset);
  const {pool} = f.db;
  const mainGoal = await response<{id:string}>(await f.request(f.admin, '/projects/'+f.main.id+'/goals',
    'POST', {name:'Сверить накладные на негабаритные грузы'}),201);
  const hidden = await f.project('SECRET');
  const hiddenGoal = await response<{id:string}>(await f.request(f.admin, '/projects/'+hidden.id+'/goals',
    'POST', {name:'Закрыть договор на хранение'}),201);
  const issue = await response<{key:string}>(await f.request(f.admin, f.list, 'POST', {
    title:'Зарегистрировать акт осмотра', extensions:{goals:[mainGoal.id,hiddenGoal.id]},
  }),201);
  const path = '/issues/'+issue.key;
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool, mode, tables);
    await t.test(mode, async () => {
      const {value,statements} = await captureStatements(() => f.request(f.viewer,path));
      const visible = await response<{extensions:{goals:{id:string}[]}}>(value,200);
      assert.deepEqual(visible.extensions.goals.map(goal => goal.id),[mainGoal.id]);
      const reads = statements.filter(({text}) => text.includes('FROM goal_issue_links'));
      assert.ok(reads.length>0 && reads.length<=2);
      const plans = await Promise.all(reads.map(statement => planNodes(pool,statement)));
      const plan = plans.flat();
      assert.ok(plan.some(node => node['Index Name']==='goal_issue_links_pkey' && node['Actual Loops']));
      assert.ok(!plan.some(node => node['Node Type']==='Seq Scan' && node['Actual Loops'] &&
        ['issues','goal_issue_links'].includes(node['Relation Name']??'')));
      const linkPlan = plans[reads.findIndex(({text}) => !text.includes('AS "selectedExtensions"'))];
      assert.ok(linkPlan);
      const [root] = linkPlan;
      const buffers = (root?.['Shared Hit Blocks']??0)+(root?.['Shared Read Blocks']??0);
      t.diagnostic(mode+' linked goal buffers='+buffers);
      assert.ok(buffers<=1024, 'unrelated goal projects must stay outside the permission check');
    });
  }
});
