import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { issueFixture, rejected, response } from './issues-fixture';
import { repository, sha, push, pullWebhook } from './fixtures/vcs/github-payloads';

const gitlabDocs = 'https://docs.gitlab.com/user/project/integrations/webhook_events/';
const githubDocs = 'https://docs.github.com/en/webhooks/webhook-events-and-payloads';
const bitbucketDocs = 'https://support.atlassian.com/bitbucket-cloud/docs/event-payloads/';
const secret = 'test-webhook-secret';
type Item = {kind:string;provider:string;displayName:string;pipelineId:string;externalId:string;status:string;url:string|null;
  lastUpdated:string;environment?:{id:string;name:string;type:string}};

async function fixture(t:TestContext, provider:'github'|'gitlab'|'bitbucket'|'gitea'|'bitbucket-dc', publicUrl:string) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const connection = await response<{id:string;webhookPath:string}>(await f.request(f.admin,'/vcs/connections','POST',{
    provider,name:'Локальный CI',webhookSecret:secret,baseUrl:publicUrl,publicUrl,
  }),201);
  const issue = await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Обновить складскую интеграцию'}),201);
  const other = await f.project('OTHER');
  const foreignIssue = await response<{key:string}>(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',
    {title:'Изолировать проект'}),201);
  const signed = (body:string) => 'sha256='+createHmac('sha256',secret).update(body).digest('hex');
  async function hook(event:string, payload:unknown, statusCode=202) {
    const body = JSON.stringify(payload);
    const key = randomUUID();
    const headers = provider==='github'
      ? {'x-github-event':event,'x-github-delivery':key,'x-hub-signature-256':signed(body)}
      : provider==='gitlab'
        ? {'x-gitlab-event':event,'x-gitlab-event-uuid':key,'x-gitlab-token':secret}
        : provider==='gitea'
          ? {'x-gitea-event':event,'x-gitea-delivery':key,'x-gitea-signature':signed(body).slice(7)}
          : provider==='bitbucket-dc'
            ? {'x-event-key':event,'x-request-id':key,'x-hub-signature':signed(body)}
            : {'x-event-key':event,'x-request-uuid':key,'x-hub-signature':signed(body)};
    const request = await fetch(new URL(connection.webhookPath,f.base),{method:'POST',body,headers:{
      'content-type':'application/json',...Object.fromEntries(Object.entries(headers).filter(([,v])=>typeof v==='string')),
    }});
    if (statusCode===400) {await rejected(request,400,'INVALID_INPUT'); return;}
    await response(request,202);
    const deadline = Date.now()+5000;
    for (;;) {
      const {rows:[row]} = await f.db.pool.query<{status:string;error:string|null}>(
        'SELECT status,error FROM vcs_deliveries WHERE connection_id=$1 AND trim(both \'{}\' from delivery_key)=$2',
        [connection.id,key]);
      if (row && ['processed','ignored'].includes(row.status)) return;
      assert.ok(row?.status!=='failed' && Date.now()<deadline,JSON.stringify(row));
      await delay(30);
    }
  }
  async function map(projectIds:string[] = [f.main.id]) {
    const adminPath = '/vcs/connections/'+connection.id+'/repositories';
    const {items:[repo]} = await response<{items:{id:string}[]}>(await f.request(f.admin,adminPath),200);
    assert.ok(repo);
    await response(await f.request(f.admin,adminPath+'/'+repo.id+'/projects','PUT',{projectIds}),200);
  }
  async function items(key=issue.key) {
    return (await response<{items:Item[]}>(await f.request(f.admin,'/issues/'+key+'/devops'),200)).items;
  }
  const development = async () => response<{branches:{name:string}[];commits:{total:number};pullRequests:{items:{status:string}[]}}>(
    await f.request(f.viewer,'/issues/'+issue.key+'/development'),200);
  const security = async () => (await response<{items:Item[]}>(await f.request(f.admin,
    '/projects/'+f.main.id+'/devops?kind=vulnerability'),200)).items;
  const lifecycleEvents = async () => (await f.db.pool.query<{changes:{kind:string;issueIds:string[]}[]}>(
    `SELECT payload->'changes' AS changes FROM outbox_events WHERE type='vcs.lifecycle.changed'
      AND payload->>'projectId'=$1 ORDER BY position`,[f.main.id])).rows.flatMap(row=>row.changes);
  return {hook,map,items,issue,foreignIssue,development,security,lifecycleEvents};
}

test('GitHub Actions runs and deployment statuses stay scoped and converge ('+githubDocs+'#workflow_run)', async t => {
  const f = await fixture(t,'github','https://github.com');
  await f.hook('push',{...push,commits:push.commits.map(commit=>({...commit,message:f.issue.key+' выпуск отгрузки'}))});
  await f.map();
  const workflow_run = {id:30433642,workflow_id:159038,head_branch:f.issue.key+'-release',
    head_sha:sha,display_title:f.issue.key+' '+f.foreignIssue.key+' Cборка отгрузки',name:'Release',
    updated_at:'2020-01-22T19:33:08Z',status:'completed',conclusion:'success',
    html_url:repository.html_url+'/actions/runs/30433642',head_commit:{message:'Выпуск',id:sha}};
  await f.hook('workflow_run',{action:'completed',repository,workflow_run});
  await f.hook('workflow_run',{action:'requested',repository,workflow_run:{
    ...workflow_run,updated_at:'2020-01-22T19:32:59Z',status:'queued',conclusion:null,
  }});
  await f.hook('workflow_run',{action:'completed',repository,workflow_run:{...workflow_run,workflow_id:'159038'}},400);
  const deploy = {id:42,sha,ref:'main',task:'deploy',production_environment:true,environment:'us-east-1'};
  await f.hook('deployment',{repository,deployment:{...deploy,created_at:'2020-01-22T19:42:08Z'}});
  assert.equal((await f.items())[0]?.status,'pending');
  const deployment_status = {id:792,environment:'us-east-1',state:'success',
    created_at:'2020-01-22T19:47:08Z',updated_at:'2020-01-22T19:47:08Z',
    log_url:repository.html_url+'/actions/runs/30433642?token=private'};
  await f.hook('deployment_status',{action:'created',repository,deployment:deploy,deployment_status});
  const [deployment,build] = await f.items();
  assert.deepEqual([build?.provider,build?.externalId,build?.status],['github','30433642','successful']);
  assert.deepEqual([deployment?.kind,deployment?.environment,deployment?.status,deployment?.url],[
    'deployment',{id:'us-east-1',name:'us-east-1',type:'production'},'successful',workflow_run.html_url,
  ]);
  assert.deepEqual(await f.items(f.foreignIssue.key),[]);
  await f.map([]);
  assert.deepEqual(await f.items(),[]);
});

test('Signed Git lifecycle emits only committed branch, commit and pull request transitions ('+githubDocs+'#pull_request)', async t => {
  const f = await fixture(t,'github','https://github.com');
  await f.hook('create',{repository,ref:'release',ref_type:'branch'});
  await f.map();
  const branch = f.issue.key+'-release';
  const withIssue = {...push,ref:'refs/heads/'+branch};
  await f.hook('push',withIssue);
  await f.hook('push',withIssue);
  const request = {...pullWebhook.pull_request,title:f.issue.key+' Проверить условия доставки',
    state:'open',head:{ref:branch}};
  const opened = {...pullWebhook,pull_request:request,action:'opened'};
  await f.hook('pull_request',opened);
  await f.hook('pull_request',{...opened,action:'closed',pull_request:{...request,state:'closed',merged:true,
    updated_at:'2020-01-22T19:33:08Z',merged_at:'2020-01-22T19:33:08Z'}});
  await f.hook('pull_request',opened);
  const changes = await f.lifecycleEvents();
  assert.deepEqual(changes.map(item=>item.kind).sort(),
    ['branch.created','commit.created','pull-request.merged','pull-request.opened']);
  assert.ok(changes.every(item=>item.issueIds.length===1));
});

test('A GitHub deployment received before the matching push links after the commit arrives ('+githubDocs+'#deployment_status)', async t => {
  const f = await fixture(t,'github','https://github.com');
  await f.hook('create',{repository,ref:'release',ref_type:'branch'});
  await f.map();
  const deployment = {id:43,sha,ref:'main',task:'deploy',production_environment:true,environment:'production'};
  const scheduled = {id:792,environment:'production',state:'queued',created_at:'2020-01-22T19:46:08Z'};
  const complete = {...scheduled,id:793,state:'success',created_at:'2020-01-22T19:47:08Z'};
  await f.hook('deployment_status',{action:'created',repository,deployment,deployment_status:complete});
  await f.hook('deployment_status',{action:'created',repository,deployment,deployment_status:scheduled});
  assert.deepEqual(await f.items(),[]);
  await f.hook('push',{...push,commits:push.commits.map(commit=>({...commit,message:f.issue.key+' Доставить выпуск'}))});
  assert.deepEqual((await f.items()).map(item=>[item.externalId,item.status]),[['43','successful']]);
});

test('GitHub alert webhooks project advisory fields and discard scanner internals ('+githubDocs+'#code_scanning_alert)', async t => {
  const f = await fixture(t,'github','https://github.com');
  await f.hook('create',{repository,ref:'release',ref_type:'branch'});
  await f.map();
  const alert = {number:42,state:'open',created_at:'2020-08-25T21:28:36Z',
    html_url:repository.html_url+'/security/code-scanning/42',
    rule:{name:'js/zipslip',security_severity_level:'high',full_description:'scanner private description'},
    most_recent_instance:{ref:'refs/heads/'+f.issue.key+'-review',commit_sha:sha,
      location:{path:'private-path.js'},message:{text:'private diagnostic'}}};
  const scan = {action:'created',repository,alert,commit_oid:sha,ref:alert.most_recent_instance.ref};
  await f.hook('code_scanning_alert',scan);
  await f.hook('code_scanning_alert',{...scan,action:'closed_by_user',commit_oid:'',ref:'',
    alert:{...alert,state:'fixed',fixed_at:'2020-09-02T22:34:56Z',most_recent_instance:null}});
  const dependabot = {action:'created',repository,alert:{number:3,state:'open',created_at:'2023-01-22T18:47:08Z',
    html_url:repository.html_url+'/security/dependabot/3',security_advisory:{summary:'Приложение требует обновления',severity:'high'},
    security_vulnerability:{severity:'critical'},dependency:{package:{name:'private-package'}}}};
  await f.hook('dependabot_alert',dependabot);
  const [dependency,source] = await f.security();
  assert.deepEqual([dependency?.pipelineId,dependency?.status,source?.pipelineId,source?.status],
    ['dependabot','open','code-scanning','resolved']);
  assert.deepEqual((await f.items()).map(item=>item.pipelineId),['code-scanning']);
  assert.ok(!JSON.stringify([dependency,source]).includes('private-'));
});

test('GitLab CI accepts the documented UTC and numeric-offset webhook timestamps ('+gitlabDocs+'#deployment-events)', async t => {
  const f = await fixture(t,'gitlab','http://example.com');
  const project = {id:1,name:'Gitlab Test',path_with_namespace:'gitlab-org/gitlab-test',
    web_url:'http://example.com/gitlab-org/gitlab-test'};
  const pipeline = {object_kind:'pipeline',project,object_attributes:{
    id:31,iid:3,name:'Pipeline for branch: master',ref:f.issue.key+'-release',tag:false,
    sha:'bcbb5ec396a2c0f828686f14fac9b80b780504f2',status:'running',
    created_at:'2016-08-12 15:23:28 UTC',finished_at:null,url:project.web_url+'/-/pipelines/31',
    variables:[{key:'DEPLOY_TOKEN',value:'private'}],
  },commit:{id:'bcbb5ec396a2c0f828686f14fac9b80b780504f2',message:'test\n'},merge_request:null};
  await f.hook('Pipeline Hook',pipeline);
  await f.map();
  await f.hook('Pipeline Hook',{...pipeline,object_attributes:{...pipeline.object_attributes,
    status:'success',finished_at:'2016-08-12T15:26:29.000Z'}});
  await f.hook('Pipeline Hook',pipeline);
  await f.hook('Deployment Hook',{object_kind:'deployment',project,deployment_id:15,deployable_id:null,deployable_url:null,
    status:'success',status_changed_at:'2021-04-28 21:50:00 +0200',environment:'staging',
    environment_tier:'staging',environment_slug:'staging',commit_title:f.issue.key+' Тестовое окружение',
    commit_url:project.web_url+'/-/commit/279484c09fbe69ededfced8c1bb6e6d24616b468'});
  const [deployment,build] = await f.items();
  assert.deepEqual([build?.externalId,build?.status],['31','successful']);
  assert.deepEqual([deployment?.externalId,deployment?.status,deployment?.environment,deployment?.url],[
    '15','successful',{id:'staging',name:'staging',type:'staging'},null,
  ]);
  assert.ok(!JSON.stringify([deployment,build]).includes('DEPLOY_TOKEN'));
  assert.equal(deployment?.lastUpdated,'2021-04-28T19:50:00.000Z');
});

test('GitHub webhook accepts long workflow names and control characters in environment ('+githubDocs+'#deployment_status)', async t => {
  const f = await fixture(t,'github','https://github.com');
  await f.hook('create',{repository,ref:'release',ref_type:'branch'});
  await f.map();
  const ref = f.issue.key+'-release';
  const name = 'Проверка '.repeat(37)+'🔷'.repeat(119);
  await f.hook('workflow_run',{action:'completed',repository,workflow_run:{
    id:30433642,workflow_id:159038,name,display_title:ref,head_branch:ref,head_sha:sha,
    status:'completed',conclusion:'success',updated_at:'2020-01-22T19:33:08Z',
    html_url:repository.html_url+'/actions/runs/30433642',
  }});
  const environment = ' prod\tblue\u0000\n data ';
  await f.hook('deployment_status',{action:'created',repository,
    deployment:{id:1,sha,ref,task:'deploy',environment,production_environment:true},
    deployment_status:{id:2,state:'success',environment,created_at:'2020-01-22T19:44:08Z'}});
  const [deployment,build] = await f.items();
  assert.deepEqual(deployment?.environment,{id:'prod blue data',name:'prod blue data',type:'production'});
  assert.ok(build?.displayName.startsWith('Проверка'));
  assert.ok(build && build.displayName.length<=350 && !/\p{Cs}/u.test(build.displayName));
});

test('Bitbucket Cloud commit build status parses provider revisions and commit links ('+bitbucketDocs+'#Build-status-updated)', async t => {
  const f = await fixture(t,'bitbucket','https://bitbucket.org');
  const repo = {uuid:'{632d3969-85df-499a-8ec2-2f4d0ea970da}',name:'dispatch-board',full_name:'yard-logistics/dispatch-board',
    links:{html:{href:'https://bitbucket.org/yard-logistics/dispatch-board'}}};
  const hash = '1a237b65f09582bb6f08dd5f9335c0122365e388';
  const payload = {repository:repo,commit_status:{name:'Loading lane simulation',description:f.issue.key+' Simulate a shift change',
    state:'INPROGRESS',key:'lane-simulation',url:'https://ci.example.test/yard/simulations/62',type:'build',
    created_on:'2024-06-08T03:21:29.702249+00:00',updated_on:'2024-06-08T03:21:29.702249+00:00',
    links:{commit:{href:'http://api.bitbucket.org/2.0/repositories/yard-logistics/dispatch-board/commit/'+hash}},
  }};
  await f.hook('repo:commit_status_created',payload);
  await f.map();
  await f.hook('repo:commit_status_updated',{...payload,commit_status:{...payload.commit_status,
    state:'SUCCESSFUL',updated_on:'2024-06-08T03:45:16.322401+00:00'}});
  const [build] = await f.items();
  assert.deepEqual([build?.kind,build?.provider,build?.status,build?.url],['build','bitbucket','successful',null]);
  assert.equal((await f.items()).length,1);
});

test('Bitbucket Cloud OTLP pipeline run resolves its existing repository and discards command spans ('+bitbucketDocs+'#OpenTelemetry-OTel-traces)', async t => {
  const f = await fixture(t,'bitbucket','https://bitbucket.org');
  const uuid = '{e4072863-eccf-4040-8354-d43f05d9bb49}';
  const repo = {uuid,name:'dispatch-board',full_name:'yard-logistics/dispatch-board',links:{html:{href:'https://bitbucket.org/yard-logistics/dispatch-board'}}};
  await f.hook('repo:commit_status_created',{repository:repo,commit_status:{
    type:'build',key:'pipeline',state:'INPROGRESS',name:'Verify the gate schedule',updated_on:'2024-02-29T04:53:06Z',
    links:{commit:{href:'https://api.bitbucket.org/2.0/repositories/yard-logistics/dispatch-board/commit/'+sha}},
  }});
  await f.map();
  const run = '{e2f1755f-3a4b-419d-8372-a9ce950304fc}';
  const attributes = Object.entries({'pipeline.uuid':'{0f6f65d3-6a5a-449e-87c9-e0ee7e533022}',
    'pipeline_run.uuid':run,'pipeline.repository.uuid':uuid,'pipeline.target.ref_name':f.issue.key+'-release',
    'pipeline.state.result.name':'SUCCESSFUL','pipeline_run.run_number':'286',
  }).map(([key,stringValue])=>({key,value:{stringValue}}));
  await f.hook('pipeline:span_created',{resourceSpans:[{scopeSpans:[{spans:[
    {name:'bbc.pipeline_run',endTimeUnixNano:'1709184221000000000',attributes},
    {name:'bbc.step.command',attributes:[{key:'command.command',value:{stringValue:'private command'}}]},
  ]}]}]});
  const [item] = await f.items();
  assert.deepEqual([item?.externalId,item?.displayName,item?.status,item?.lastUpdated],
    [run,'Pipeline #286','successful','2024-02-29T05:23:41.000Z']);
});

test('Gitea accepts its signed push and pull request payloads (https://docs.gitea.com/usage/repository/webhooks/#push)', async t => {
  const f = await fixture(t,'gitea','https://git.example.test');
  const repo = {id:42,name:'delivery',full_name:'warehouse/delivery',html_url:'https://git.example.test/warehouse/delivery'};
  const branch = f.issue.key+'-график';
  const payload = {repository:repo,ref:'refs/heads/'+branch,before:'0'.repeat(40),after:sha,
    commits:[{id:sha,message:f.issue.key+' Актуализировать график',url:repo.html_url+'/commit/'+sha,
      timestamp:'2025-03-08T13:14:15Z',author:{name:'Инженер',email:'private@example.test'}}]};
  await f.hook('push',payload);
  await f.map();
  await f.hook('push',payload);
  const pull_request = {id:4,number:3,state:'closed',merged:true,title:f.issue.key+' Выпуск',body:null,
    updated_at:'2025-03-08T15:14:15Z',html_url:repo.html_url+'/pulls/3',head:{ref:branch},user:{login:'engineer'}};
  await f.hook('pull_request',{action:'closed',repository:repo,pull_request});
  const data = await f.development();
  assert.deepEqual(data.branches.map(item=>item.name),[branch]);
  assert.equal(data.commits.total,1);
  assert.equal(data.pullRequests.items[0]?.status,'merged');
});

test('Bitbucket Data Center signs repository pushes and uses the target repository for pull requests (https://confluence.atlassian.com/bitbucketserver/event-payload-938025882.html)', async t => {
  const f = await fixture(t,'bitbucket-dc','https://git.example.test/bitbucket');
  const repo = {id:153,slug:'tide-gauges',name:'Tide gauges',project:{key:'COAST',type:'NORMAL'}};
  const branch = f.issue.key+'-приливомер';
  const commit = 'fe2ec011c66897e5d646ccf679d6f947a08cf8a5';
  const from = '75c09c079a155a60d3485865f0c55e57f2a366ea';
  const payload = {eventKey:'repo:refs_changed',repository:repo,changes:[{
    ref:{id:'refs/heads/'+branch,displayId:branch,type:'BRANCH'},fromHash:from,toHash:commit,type:'UPDATE',
  }],commits:[{id:commit,message:f.issue.key+' Уточнить высоту нулевой отметки',
    author:{name:'Mina Rosas',emailAddress:'private@example.test'},authorTimestamp:1730906539000}]};
  await f.hook('repo:refs_changed',payload);
  await f.map();
  await f.hook('repo:refs_changed',payload);
  const pullRequest = {id:64,version:3,title:f.issue.key+' Перенастройка приливомеров',state:'MERGED',draft:false,
    updatedDate:1730906825000,fromRef:{displayId:branch,repository:{...repo,id:174}},
    toRef:{displayId:'main',repository:repo},author:{user:{displayName:'Mina Rosas'}},reviewers:[],links:{self:[null]}};
  await f.hook('pr:merged',{eventKey:'pr:merged',pullRequest});
  const data = await f.development();
  assert.deepEqual(data.branches.map(item=>item.name),[branch]);
  assert.equal(data.commits.total,1);
  assert.equal(data.pullRequests.items[0]?.status,'merged');
});
