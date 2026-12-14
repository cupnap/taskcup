import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool} from 'pg';
import type {DevopsCycleIssue, DevopsDeploymentReportItem, DevopsReports, Page, VcsDevelopmentItem} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const projectKey = 'RELENG';
const reportWeek = '2025-04-14';
const tables = [
  'issues','permission_levels','vcs_items','vcs_issue_links','vcs_repository_projects',
  'devops_records','devops_issue_links',
] as const;

const dataset = {
  name:'devopsreports',
  sources:[__filename,...perfSources],
  async build(pool:Pool) {
    await disablePerfAutoAnalyze(pool,tables);
    const project = await seedPerfIssues(pool,projectKey,issueCount,{analyze:false});
    const {rows:[level]} = await pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Персональные договоры',ARRAY['role:admin']) RETURNING id`,[project.id]);
    await pool.query('UPDATE issues SET security_level_id=$2 WHERE project_id=$1 AND number%200=0',[project.id,level!.id]);
    const {rows:[repo]} = await pool.query<{id:string}>(`WITH connection AS (
      INSERT INTO vcs_connections(name,provider,base_url) VALUES('Репозиторий отгрузки','gitlab','https://gitlab.example.test') RETURNING id
    ) INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
      SELECT id,'37','Сверка заказов','warehouses/orders','https://gitlab.example.test/warehouses/orders' FROM connection RETURNING id`);
    await pool.query('INSERT INTO vcs_repository_projects VALUES($1,$2)',[repo!.id,project.id]);
    await pool.query(`WITH git AS (
      INSERT INTO vcs_items(repository_id,kind,external_id,title,url,observed_at,happened_at)
      SELECT $2,'commit',i.number::text,'Проверить накладную при отправке груза '||i.number,
        'https://gitlab.example.test/warehouses/orders/-/commit/'||i.number,now(),timestamptz '2025-04-14 07:00Z'
      FROM issues i WHERE i.project_id=$1 AND i.number%40=0 RETURNING id,kind,external_id
    ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
      SELECT i.id,g.id,g.kind,$1 FROM git g JOIN issues i ON i.project_id=$1 AND i.number=g.external_id::int`,[project.id,repo!.id]);
    await pool.query(`WITH deployments AS (
      INSERT INTO devops_records(project_id,publisher_id,provider,pipeline_id,external_id,kind,revision,last_updated,status,environment_type,item)
      SELECT $1,$2,'gitlab','warehouses/orders',n::text,'deployment',1,
        timestamptz '2025-04-15 08:00Z'+n*interval '1 hour','successful','production',
        jsonb_build_object('provider','gitlab','pipelineId','warehouses/orders','externalId',n::text,
          'kind','deployment','status','successful','displayName','Обновить склад '||n,
          'lastUpdated',to_char(timestamp '2025-04-15 08:00'+n*interval '1 hour','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          'environment',jsonb_build_object('id','prod','name','Основной склад','type','production'))
      FROM generate_series(0,79) n RETURNING id,external_id
    ) INSERT INTO devops_issue_links(record_id,issue_id)
      SELECT d.id,i.id FROM deployments d JOIN issues i ON i.project_id=$1
        AND i.number>d.external_id::int*2500 AND i.number<=(d.external_id::int+1)*2500 AND i.number%40=0`,
    [project.id,project.ownerId]);
  },
};

async function p95(read:()=>Promise<void>) {
  const durations:number[] = [];
  for (let i=0;i<35;i++) {
    const start = performance.now();
    await read();
    if (i>=5) durations.push(performance.now()-start);
  }
  return durations.sort((a,b)=>a-b)[Math.ceil(durations.length*.95)-1]!;
}

for (const mode of perfStatsModes()) test('DevOps reports and Code on 200,000 issues ('+mode+' statistics)',async t=>{
  for (let i=1;i<=3;i++) await t.test('sample '+i,async sample=>{
    const f = await issueFixture(sample,undefined,dataset);
    const project = await perfProject(f.db.pool,projectKey);
    assert.equal(project.lastNumber,issueCount);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[project.id,f.viewer.id]);
    await analyzePerfTables(f.db.pool,mode,tables);
    const base = '/projects/'+project.id+'/devops';
    const code = await p95(async ()=>{
      const page = await response<Page<VcsDevelopmentItem>>(await f.request(f.viewer,base+'/code?kind=commit'),200);
      assert.equal(page.items.length,50);
      assert.ok(page.nextCursor);
    });
    const reports = await p95(async ()=>{
      const data = await response<DevopsReports>(await f.request(f.viewer,base+'/reports?week='+reportWeek),200);
      assert.equal(data.weeks.at(-1)?.issueCount,4_000);
      assert.equal(data.weeks.at(-1)?.deployments,80);
    });
    const cycle = await p95(async ()=>{
      const data = await response<Page<DevopsCycleIssue>>(await f.request(f.viewer,base+'/reports/cycle?week='+reportWeek),200);
      assert.equal(data.items.length,50);
      assert.ok(data.nextCursor);
    });
    const deployments = await p95(async ()=>{
      const data = await response<Page<DevopsDeploymentReportItem>>(
        await f.request(f.viewer,base+'/reports/deployments?week='+reportWeek+'&environment=production'),200);
      assert.equal(data.items.length,50);
      assert.ok(data.nextCursor);
    });
    sample.diagnostic(`Code ${code.toFixed(1)} | Overview ${reports.toFixed(1)} | Cycle ${cycle.toFixed(1)} | Deployments ${deployments.toFixed(1)} ms p95`);
    for (const [route,duration] of Object.entries({code,reports,cycle,deployments}))
      assert.ok(duration<300,route+' p95 '+duration.toFixed(1)+' ms');
  });
});
