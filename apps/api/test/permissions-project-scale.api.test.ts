// @dataset-cache
import assert from 'node:assert/strict';
import test from 'node:test';
import type {Actor} from '@taskcup/shared';
import type {Pool} from 'pg';
import {AccessService, visibleSearchIssues} from '../src/core';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';
import {planTables} from './query-plan-dataset';
import {dataset, grow, tables} from './permission-scale-dataset';
import {captureStatements, explain, isCountStatement, isPageStatement, nodes, sharedBlocks,
  unboundedPageSorts, type PlanNode} from './query-plan-inspection';

function grantBuffers(plan: PlanNode): number {
  const grant = (node: PlanNode) => {
    const relation = node['Relation Name'];
    const expression = [node.Filter,node['Index Cond'],node['Recheck Cond']].join(' ');
    return relation === 'permission_rules' || relation === 'permission_levels' ||
      relation === 'permission_project_candidates' || /permission_subjects/.test(expression);
  };
  if (grant(plan)) return sharedBlocks(plan) - (plan.Plans ?? [])
    .filter(child => [...nodes(child)].some(node => planTables.some(name => name === node['Relation Name'])))
    .reduce((sum,child) => sum + sharedBlocks(child) - grantBuffers(child),0);
  return (plan.Plans ?? []).reduce((sum,child) => sum + grantBuffers(child),0);
}

async function grantPlan(pool: Pool, sql: string, values: unknown[]) {
  const plan = await pool.query<{'QUERY PLAN': [{Plan: PlanNode}]}>(
    'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) ' + sql, values);
  return plan.rows[0]!['QUERY PLAN'][0].Plan;
}

async function permissionPlans(pool: Pool, access: AccessService, reader: Actor) {
  const search = visibleSearchIssues(access, reader);
  const catalogue = access.accessibleProjects(reader,'project.view','read',true);
  const surfaces = {
    'TQL/board-filter/dashboard-filter': {...search,sql:search.projectSql!},
    'board-directory-view': access.accessibleProjects(reader,'board.view','read'),
    'board-directory-manage': access.accessibleProjects(reader,'board.manage','read'),
    'cross-project-reports': access.accessibleProjects(reader,'report.view','read'),
    'worklog-feed': access.possibleIssueProjects(reader),
    'dashboard-projects': access.accessibleProjects(reader,'project.view','read'),
    'projects': catalogue,
    'project-page-ids': {...catalogue,sql:catalogue.idsSql ?? catalogue.sql},
  };
  const plans = new Map<string,PlanNode>();
  for (const [surface, {sql,values}] of Object.entries(surfaces))
    plans.set(surface,await grantPlan(pool,sql,values));
  return plans;
}

test('permission plans scale with the actor project grants in stale and fresh statistics', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const {pool} = f.db;
  const access = f.app.get(AccessService);
  const capture = captureStatements(t);
  const allUser = await f.user('Участник всех складов');
  await pool.query("INSERT INTO project_members SELECT id,$1,'member' FROM projects WHERE key='NORTH'", [f.member.id]);
  await pool.query('INSERT INTO policy_guests VALUES($1,$2)', [f.outsider.id,f.main.id]);
  const actor = (id: string, extra?: Partial<Actor>): Actor => ({id, sessionId:'',sysadmin:false,...extra});
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const profiles = [
    ['member2', actor(f.member.id), 2],
    ['all', actor(allUser.id), 0],
    ['viewer', actor(f.viewer.id), 1],
    ['guest', actor(f.outsider.id,{guest:true}), 1],
    ['admin', actor(f.admin.id,{sysadmin:true}), 0],
    ['oauth2', actor(allUser.id,{token:{id:allUser.id,scopes:['read'],serviceAccount:false,oauthClientId:allUser.id,
      pluginProjectIds:[f.main.id,(await pool.query<{id:string}>("SELECT id FROM projects WHERE key='NORTH'")).rows[0]!.id]}}), 2],
  ] as const;
  const baselines = new Map<string,number>();
  const regression: string[] = [];
  let previous = 3;
  for (const size of [5,100,900]) {
    await grow(pool, f.admin.id, previous-3, size-3);
    previous = size;
    await pool.query(`INSERT INTO project_members SELECT id,$1,'member' FROM projects
      ON CONFLICT(project_id,user_id) DO NOTHING`, [allUser.id]);
    for (const mode of ['stale','fresh'] as const) {
      await analyzePerfTables(pool, mode, tables);
      for (const [label, reader, expected] of profiles) {
        for (const [surface, plan] of await permissionPlans(pool, access, reader)) {
          if (surface === 'TQL/board-filter/dashboard-filter' && (expected || label === 'all'))
            assert.equal(plan['Actual Rows'], expected || size);
          const value = sharedBlocks(plan);
          t.diagnostic(`GRANTS|${mode}|${size}|${label}|${surface}|${value}`);
          if (label === 'all' && surface === 'TQL/board-filter/dashboard-filter' && size === 900 && value > 27_017)
            regression.push(`${mode} grants for all projects: ${value} > half of the 54,034-buffer base plan`);
          if (label !== 'member2') continue;
          const key = mode+':'+surface;
          // Up to 64 projects every project is a candidate, so the first resolved size is the reference.
          if (size === 100) baselines.set(key,value);
          if (size === 900 && value > 2 * baselines.get(key)!)
            regression.push(`${key}: ${value} > 2 × ${baselines.get(key)}`);
        }
      }
      await t.test(`TQL uses bounded plan work at ${size} projects (${mode})`, async tql => {
        const q = new URLSearchParams({q:'created > "2000-01-01" ORDER BY created DESC'});
        const page = await capture(() => f.request(f.member, '/query/search?' + q + '&limit=20'),true);
        const count = await capture(() => f.request(f.member, '/query/count?' + q),true);
        await response(page.result,200);
        await response(count.result,200);
        const plans = await explain(pool, [...page.statements,...count.statements], true,
          sql => isPageStatement(sql) || isCountStatement(sql));
        assert.ok(plans.some(({statement}) => isPageStatement(statement.sql)));
        assert.ok(plans.some(({statement}) => isCountStatement(statement.sql)));
        assert.ok(page.statements.length<=30 && count.statements.length<=30,'bounded number of search statements');
        const failures = [];
        for (const {statement, plan} of plans) {
          const part = isPageStatement(statement.sql) ? 'page' : 'count';
          tql.diagnostic(`TQL|${mode}|${size}|member2|${part}|${sharedBlocks(plan)}|${grantBuffers(plan)}`);
          const issueReads = [...nodes(plan)].filter(node => node['Actual Loops'] &&
            planTables.some(name => name===node['Relation Name']));
          for (const scan of issueReads.filter(node => node['Node Type']==='Seq Scan'))
            failures.push(part+' scans '+scan['Relation Name']);
          const indexRead = issueReads.some(node => node['Index Name'] || node['Node Type']==='Bitmap Heap Scan' &&
            [...nodes(node)].some(input => input['Node Type']==='Bitmap Index Scan' && input['Index Name']));
          if (!indexRead) failures.push(part+' has no issue index');
          if (part === 'page' && unboundedPageSorts(plan,100_000,20).length) failures.push('page sorts unbounded input');
        }
        assert.deepEqual(failures,[]);
      });
    }
  }
  assert.deepEqual(regression, []);
});

test('public scheme principals do not scan private team projects', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const related = ['projects','permission_rules','project_members'];
  await disablePerfAutoAnalyze(pool,related);
  await pool.query("UPDATE permission_rules SET principals=principals||ARRAY['anyone'] WHERE action='issue.view'");
  await f.project('DEPOT');
  const scope = visibleSearchIssues(f.app.get(AccessService),{id:f.member.id,sysadmin:false,sessionId:''});
  const baselines = new Map<string,number>();
  const failures = [];
  for (const [first,last] of [[1,98],[99,898]] as const) {
    await pool.query(`INSERT INTO projects(key,name,lead_id,management,access_mode)
      SELECT 'TEAM'||n,'Закрытая рабочая группа '||n,$1,'team','private' FROM generate_series($2::int,$3::int) n`,
    [f.admin.id,first,last]);
    for (const mode of ['stale','fresh'] as const) {
      await analyzePerfTables(pool,mode,related);
      const plan = await grantPlan(pool,scope.projectSql!,scope.values);
      assert.equal(plan['Actual Rows'],2);
      const buffers = sharedBlocks(plan);
      t.diagnostic(`TEAM|${mode}|${last+2}|${buffers}`);
      if (first===1) baselines.set(mode,buffers);
      else if (buffers > 2 * baselines.get(mode)!)
        failures.push(`${mode} public scheme: ${buffers} > 2 × ${baselines.get(mode)}`);
    }
  }
  assert.deepEqual(failures,[]);
});
