import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Plan} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';
import {analyzedPlan, captureQueries, planNodes} from './query-plans';

test('a filter-source plan reads its candidate set once with sparse blocking links', async t => {
  const timeout = process.env.QUERY_TIMEOUT_MS;
  process.env.QUERY_TIMEOUT_MS = '5000';
  t.after(() => {
    if (timeout === undefined) delete process.env.QUERY_TIMEOUT_MS;
    else process.env.QUERY_TIMEOUT_MS = timeout;
  });
  const f = await issueFixture(t);
  const depot = await seedPerfIssues(f.db.pool,'DEPOT',4_500,{analyze:false});
  await f.db.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'member')",[depot.id,f.member.id]);
  await f.db.pool.query(
    `INSERT INTO issue_links(source_id,target_id,kind)
     SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.project_id=a.project_id AND b.number=a.number+1
     WHERE a.project_id=$1 AND a.number%9=0`,[depot.id],
  );
  const filter = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
    name:'Вся погрузка',q:'project = DEPOT',
  }),201);
  const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{
    name:'Расписание погрузки',sources:[{kind:'filter',id:filter.id}],
  }),201);
  for (const endpoint of ['/dependencies?limit=50','/summary']) {
    let result:Response|undefined;
    const captured = await captureQueries('taskcup-tql',async () => {
      result = await f.request(f.member,'/plans/' + plan.id + endpoint);
    });
    const queries = captured.filter(({sql}) => sql.includes('visible_endpoints'));
    assert.equal(queries.length,1,endpoint + ' should issue one dependency query');
    const nodes = planNodes(await analyzedPlan(f.db.pool,queries[0]!));
    const repeated = nodes.filter(node => node['Relation Name'] === 'issues' &&
      node['Actual Loops'] > 1 && node['Actual Loops'] * node['Actual Rows'] > 4_500);
    assert.deepEqual(repeated.map(node => [node['Index Name'],node['Actual Loops'],node['Actual Rows']]),[],
      endpoint + ' must not rerun an issue scan for every candidate');
    const candidates = endpoint === '/summary' ? 'scoped' : 'visible_endpoints';
    const reads = nodes.filter(node => node['Subplan Name'] === 'CTE ' + candidates);
    assert.deepEqual(reads.map(node => node['Actual Loops']),[1],endpoint + ' should read the candidate set once');
    await response(result!,200);
  }
});
