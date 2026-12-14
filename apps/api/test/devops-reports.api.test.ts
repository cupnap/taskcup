import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Issue, Page, VcsDevelopmentItem} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

async function fixture(t:TestContext) {
  const f = await issueFixture(t);
  const {id:versionId} = await response<{id:string}>(await f.request(f.admin,
    '/projects/'+f.main.id+'/versions','POST',{name:'Отгрузка 2025.04'}),201);
  async function issue(title:string) {
    return response<Issue>(await f.request(f.admin,f.list,'POST',{title,extensions:{fixVersions:[versionId]}}),201);
  }
  const first = await issue('Обновить сверку заказов');
  const second = await issue('Обновить форму отгрузки');
  const hidden = await issue('Внести закрытые тарифы перевозчика');
  const {id:levelId} = await response<{id:string}>(await f.request(f.admin,
    '/projects/'+f.main.id+'/permission-levels','POST',{name:'Договоры',principals:['role:admin']}),201);
  await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId}),204);
  const {rows:[repo]} = await f.db.pool.query<{id:string}>(`WITH connection AS (
    INSERT INTO vcs_connections(name,provider,base_url) VALUES('GitLab склада','gitlab','https://gitlab.example.test') RETURNING id
  ) INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
    SELECT id,'123','Северный склад','delivery/warehouse','https://gitlab.example.test/delivery/warehouse' FROM connection RETURNING id`);
  await f.db.pool.query('INSERT INTO vcs_repository_projects VALUES($1,$2)',[repo!.id,f.main.id]);
  async function commit(issueId:string, ref:string, title:string, date:string, projectId=f.main.id) {
    await f.db.pool.query(`WITH item AS (
      INSERT INTO vcs_items(repository_id,kind,external_id,title,url,happened_at,observed_at)
      VALUES($1,'commit',$2,$3,'https://gitlab.example.test/delivery/warehouse/-/commit/'||$2,$4,now())
      RETURNING id,kind
    ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
    SELECT $5,id,kind,$6 FROM item`,[repo!.id,ref,title,date,issueId,projectId]);
  }
  async function pullRequest(issueId:string, ref:string, title:string, ageDays:number) {
    await f.db.pool.query(`WITH item AS (
      INSERT INTO vcs_items(repository_id,kind,external_id,title,url,happened_at,observed_at,status)
      VALUES($1,'request',$2,$3,'https://gitlab.example.test/delivery/warehouse/-/merge_requests/'||$2,
        now()-$4::int*interval '1 day',now(),'open') RETURNING id,kind
    ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
    SELECT $5,id,kind,$6 FROM item`,[repo!.id,ref,title,ageDays,issueId,f.main.id]);
  }
  const {secret} = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',
    {name:'Выпуск отгрузки',scopes:['write']}),201);
  const base = '/projects/'+f.main.id+'/devops';
  function deployment(externalId:string, issueKeys:string[], lastUpdated:string, type='production', status='successful') {
    return {
      kind:'deployment',provider:'gitlab',pipelineId:'warehouse/deploy',externalId,sequence:1,
      displayName:'Отгрузка '+externalId,lastUpdated,issueKeys,environment:{id:type,name:type,type},status,
    };
  }
  async function upload(records:unknown[]) {
    await response(await fetch(f.base+base+'/bulk',{method:'POST',headers:{
      authorization:'Bearer '+secret,'content-type':'application/json',
    },body:JSON.stringify({records})}),202);
  }
  return {...f,first,second,hidden,base,commit,pullRequest,deployment,upload,versionId};
}

test('Project Code paginates active Git items and recent requests with visible issue and source permissions', async t=>{
  const f = await fixture(t);
  await f.commit(f.first.id,'a123','Подготовить сверку заказов','2025-04-14T10:00:00Z');
  await f.commit(f.second.id,'a124','Подготовить отгрузку','2025-04-14T10:00:00Z');
  await f.commit(f.hidden.id,'a125','Закрытый тариф перевозчика','2025-04-17T10:00:00Z');
  const restricted = await f.project('LEGAL');
  await f.commit(f.first.id,'a126','Работа из закрытого репозитория','2025-04-18T10:00:00Z',restricted.id);
  await f.pullRequest(f.first.id,'710','Сверить новую накладную',1);
  await f.pullRequest(f.first.id,'711','Сверить старую накладную',31);
  const path = f.base+'/code?kind=commit&limit=1';
  const first = await response<Page<VcsDevelopmentItem>>(await f.request(f.viewer,path),200);
  assert.equal(first.items.length,1);
  assert.ok(first.nextCursor);
  const second = await response<Page<VcsDevelopmentItem>>(await f.request(f.viewer,path+'&cursor='+first.nextCursor),200);
  assert.equal(second.nextCursor,null);
  assert.deepEqual([...first.items,...second.items].flatMap(item=>item.kind==='commit'?[item.message]:[]).sort(),
    ['Подготовить отгрузку','Подготовить сверку заказов'].sort());
  const requests = await response<Page<VcsDevelopmentItem>>(await f.request(f.viewer,f.base+'/code?kind=request'),200);
  assert.deepEqual(requests.items.flatMap(item=>item.kind==='request'?[item.title]:[]),['Сверить новую накладную']);
  const missing = '/projects/'+randomUUID()+'/devops/code';
  assert.deepEqual(await response(await f.request(f.outsider,f.base+'/code'),404),await response(await f.request(f.outsider,missing),404));
  await rejected(await f.request(f.viewer,f.base+'/code?kind=anything'),400,'INVALID_INPUT');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='vcs.view'");
  await rejected(await f.request(f.viewer,f.base+'/code'),403,'FORBIDDEN');
});

test('Weekly deployment frequency and cycle time use visible links and only the latest production shipment per issue',async t=>{
  const f = await fixture(t);
  const report = f.base+'/reports';
  await response(await f.request(f.viewer,report+'?week=2025-04-20'),200);
  await f.commit(f.first.id,'a123','Начать сверку','2025-04-14T10:00:00Z');
  await f.commit(f.first.id,'a124','Закончить сверку','2025-04-15T10:00:00Z');
  await f.commit(f.second.id,'a125','Обновить отгрузку','2025-04-16T10:00:00Z');
  await f.commit(f.hidden.id,'a126','Закрытые тарифы','2025-04-14T10:00:00Z');
  await f.upload([
    f.deployment('210',[f.first.key],'2025-04-17T10:00:00Z'),
    f.deployment('211',[f.first.key,f.second.key,f.hidden.key],'2025-04-18T10:00:00Z'),
    f.deployment('212',[f.first.key],'2025-04-18T10:00:00Z','staging'),
    f.deployment('213',[f.hidden.key],'2025-04-19T10:00:00Z'),
    f.deployment('214',[f.first.key],'2025-04-19T10:00:00Z','production','failed'),
  ]);
  type Week = {startDate:string; deployments:number; medianCycleSeconds:number|null;
    issueCount:number; medianBatchSize:number|null; deploymentsByEnvironment:{staging:number}};
  const {weeks} = await response<{weeks:Week[]}>(await f.request(f.viewer,report+'?week=2025-04-20'),200);
  assert.equal(weeks.length,13);
  const week = weeks.at(-1)!;
  assert.equal(week.startDate,'2025-04-14');
  assert.equal(week.deployments,2);
  assert.equal(week.issueCount,2);
  assert.equal(week.medianCycleSeconds,3*86400);
  assert.equal(week.medianBatchSize,1.5);
  assert.equal(week.deploymentsByEnvironment.staging,1);
  const cycle = await response<Page<{key:string;cycleSeconds:number}>>(await f.request(f.viewer,report+'/cycle?week=2025-04-20'),200);
  assert.deepEqual(cycle.items.map(x=>[x.key,x.cycleSeconds]),[[f.first.key,4*86400],[f.second.key,2*86400]]);
  const deployment = await response<Page<{id:string;displayName:string;issueCount:number}>>(
    await f.request(f.viewer,report+'/deployments?week=2025-04-20&environment=production'),200);
  assert.deepEqual(deployment.items.map(x=>[x.displayName,x.issueCount]),[['Отгрузка 211',2],['Отгрузка 210',1]]);
  const deploymentIssues = await response<Page<{key:string}>>(
    await f.request(f.viewer,report+'/deployments/'+deployment.items[0]!.id+'/issues'),200);
  assert.deepEqual(deploymentIssues.items.map(x=>x.key),[f.first.key,f.second.key]);
  const adminDeployments = await response<typeof deployment>(
    await f.request(f.admin,report+'/deployments?week=2025-04-20&environment=production'),200);
  const hidden = adminDeployments.items.find(item=>item.displayName==='Отгрузка 213')!.id;
  assert.deepEqual(
    await response(await f.request(f.viewer,report+'/deployments/'+hidden+'/issues'),404),
    await response(await f.request(f.viewer,report+'/deployments/'+randomUUID()+'/issues'),404),
  );
  await f.upload([f.deployment('215',[f.first.key],'2025-04-21T10:00:00Z')]);
  const previous = await response<typeof cycle>(await f.request(f.viewer,report+'/cycle?week=2025-04-20'),200);
  const current = await response<typeof cycle>(await f.request(f.viewer,report+'/cycle?week=2025-04-21'),200);
  assert.deepEqual(previous.items.map(x=>x.key),[f.second.key]);
  assert.deepEqual(current.items.map(x=>[x.key,x.cycleSeconds]),[[f.first.key,7*86400]]);
  await rejected(await f.request(f.viewer,report+'?week=2025-02-31'),400,'INVALID_INPUT');
  await rejected(await f.request(f.viewer,report+'/deployments?environment=preview'),400,'INVALID_INPUT');
});

test('Release readiness counts visible issues with a successful production deployment after retries and deletion',async t=>{
  const f = await fixture(t);
  const path = f.base+'/releases/'+f.versionId;
  assert.deepEqual(await response(await f.request(f.viewer,path),200),{
    visibleIssues:2,deployedIssues:0,undeliveredIssues:2,latestDeploymentAt:null,
  });
  const existing = f.deployment('210',[f.first.key],'2025-04-17T10:00:00Z');
  await f.upload([existing,
    f.deployment('211',[f.second.key],'2025-04-18T10:00:00Z','staging'),
    f.deployment('214',[f.second.key],'2025-04-19T10:00:00Z','production','failed'),
    f.deployment('215',[f.hidden.key],'2025-04-19T11:00:00Z'),
  ]);
  assert.deepEqual(await response(await f.request(f.viewer,path),200),{
    visibleIssues:2,deployedIssues:1,undeliveredIssues:1,latestDeploymentAt:'2025-04-17T10:00:00.000Z',
  });
  assert.deepEqual(await response(await f.request(f.admin,path),200),{
    visibleIssues:3,deployedIssues:2,undeliveredIssues:1,latestDeploymentAt:'2025-04-19T11:00:00.000Z',
  });
  await f.upload([{kind:existing.kind,provider:existing.provider,pipelineId:existing.pipelineId,
    externalId:existing.externalId,sequence:2,deleted:true}]);
  await f.upload([existing]);
  assert.deepEqual(await response(await f.request(f.viewer,path),200),{
    visibleIssues:2,deployedIssues:0,undeliveredIssues:2,latestDeploymentAt:null,
  });
  const absent = '/projects/'+randomUUID()+'/devops/releases/'+f.versionId;
  assert.deepEqual(await response(await f.request(f.outsider,path),404),await response(await f.request(f.outsider,absent),404));
  await response(await f.request(f.viewer,f.base+'/releases/'+randomUUID()),404);
  await rejected(await f.request(f.viewer,f.base+'/releases/bad'),400,'INVALID_INPUT');
});
