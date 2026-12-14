import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { oauthFixture, type Tokens } from './fixtures/oauth';
import { issueFixture, response } from './issues-fixture';

const now = '2024-11-06T15:22:19.000Z';
const source = 'https://developer.atlassian.com/cloud/jira/software/rest/api-group-';
const run = {
  schemaVersion:'1.0',pipelineId:'tidal-gauge-tests',buildNumber:53,updateSequenceNumber:47182,
  displayName:'Сборка измерителя приливов',description:'Gauge calibration checks',label:'calibration-53',
  url:'https://ci.example.test/coast/gauges/runs/53?token=private',state:'failed',lastUpdated:now,
  testInfo:{totalNumber:83,numberPassed:64,numberFailed:10,numberSkipped:9},
  references:[{commit:{id:'2b95001f45d1647d339f2c635f71eb5c312ab23f',repositoryUri:'https://ci.example.test/coast/gauges/source'}}],
};
const deployment = {
  schemaVersion:'1.0',deploymentSequenceNumber:472,updateSequenceNumber:6,
  displayName:'Обновление частоты замеров',url:'https://ci.example.test/coast/gauges/rollouts/472',
  description:'Collect a reading every ten seconds',label:'sensors-2024.11',lastUpdated:now,duration:132,state:'successful',
  pipeline:{id:'gauge-firmware',displayName:'Gauge firmware delivery',url:'https://ci.example.test/coast/gauges/firmware'},
  environment:{id:'north-pier',displayName:'North pier',type:'production'},
};
const flag = {
  schemaVersion:'1.0',id:'tidal-alert-681',key:'tidal-threshold',updateSequenceId:51973,
  displayName:'Сигнал о высоком приливе',
  summary:{url:'https://flags.example.test/gauges/alerts/tide',status:{enabled:true,rollout:{percentage:63}},lastUpdated:now},
  details:[{url:'https://flags.example.test/gauges/alerts/tide/north-pier',lastUpdated:now,
    environment:{name:'north-pier',type:'production'},status:{enabled:true,rollout:{percentage:28}}}],
};
const vulnerability = {
  schemaVersion:'1.0',id:'coastal-firmware-408',updateSequenceNumber:62013,containerId:'coastal-firmware',
  displayName:'Обновление библиотеки чтения датчиков',type:'sca',introducedDate:now,lastUpdated:now,
  url:'https://security.example.test/coast/findings/408',severity:{level:'critical'},status:'open',
};

function post(base:string,path:string,token:string,body:unknown) {
  return fetch(new URL('/rest/'+path,base),{method:'POST',headers:{
    authorization:'Bearer '+token,'content-type':'application/json',
  },body:JSON.stringify(body)});
}

async function fixture(t:TestContext) {
  const f = await issueFixture(t);
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Обновить программу опроса уровнемеров'}),201);
  async function token(actor=f.admin,scope='write') {
    return (await response<{secret:string}>(await f.request(actor,'/profile/tokens','POST',
      {name:'Станция замеров',scopes:[scope]}),201)).secret;
  }
  const secret = await token();
  const panel = '/issues/'+issue.key+'/devops';
  return {...f,issue,token,panel,publish:(path:string,body:unknown,bearer=secret)=>post(f.base,path,bearer,body)};
}

test('Jira Builds partial acceptance, visibility and numeric issue IDs '+source+'builds/',async t=>{
  const f = await fixture(t);
  const hidden = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Закрытая проверка'}),201);
  const {rows:[level]} = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Закрытый уровень',ARRAY['role:viewer']) RETURNING id`,[f.main.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level!.id,hidden.id]);
  const path = 'builds/0.1/bulk';
  const upload = {builds:[{...run,issueKeys:[f.issue.key]}]};
  await response(await f.publish(path,upload,await f.token(f.admin,'read')),403);
  await response(await f.publish(path,upload,await f.token(f.outsider)),403);
  await response(await f.publish(path,{builds:'invalid'}),400);
  const {id} = await response<{id:string}>(await f.request(f.admin,f.panel+'/jira-id'),200);
  assert.match(id,/^\d+$/);
  const {acceptedBuilds,rejectedBuilds,unknownIssueKeys,unknownAssociations} = await response<{
    acceptedBuilds:unknown[];rejectedBuilds:{key:unknown;errors:unknown[]}[];unknownIssueKeys:string[];unknownAssociations:unknown[];
  }>(await f.publish(path,{
    providerMetadata:{product:'Jenkins'},
    builds:[{...run,issueKeys:[hidden.key,'NEVER-9'],
      associations:[{associationType:'issueIdOrKeys',values:[Number(id),'999999999']}]},
      {...run,buildNumber:54,state:'broken',providerToken:'must never appear'},
    ],
  }),202);
  assert.deepEqual(acceptedBuilds,[{pipelineId:'tidal-gauge-tests',buildNumber:53}]);
  assert.deepEqual(rejectedBuilds.map(row=>row.key),[{pipelineId:'tidal-gauge-tests',buildNumber:54}]);
  assert.ok(rejectedBuilds[0]!.errors.length);
  assert.deepEqual(unknownIssueKeys.sort(),[hidden.key,'NEVER-9'].sort());
  assert.deepEqual(unknownAssociations,[{associationType:'issueIdOrKeys',values:['999999999']}]);
  const {rows:[audit]} = await f.db.pool.query(`SELECT project_id,via FROM audit_entries
    WHERE action='devops.publish' AND route='/rest/builds/0.1/bulk'`);
  assert.deepEqual(audit,{project_id:f.main.id,via:'token'});
  const documentation = await response<{paths:Record<string,{post:{servers:unknown;security:unknown}}>}>(
    await f.request(f.admin,'/openapi.json'),200);
  for (const endpoint of ['builds/0.1','deployments/0.1','devinfo/0.10','featureflags/0.1','security/1.0']) {
    const operation = documentation.paths['/rest/'+endpoint+'/bulk']?.post;
    assert.deepEqual(operation?.servers,[{url:'/'}]);
    assert.deepEqual(operation?.security,[{bearerAuth:[]},{oauth2:['write']}]);
  }
  const {items:[item]} = await response<{items:{url:string;provider:string;status:string}[]}>(await f.request(f.viewer,f.panel),200);
  assert.deepEqual([item?.provider,item?.status,item?.url],['jenkins','failed','https://ci.example.test/coast/gauges/runs/53']);
});

test('Jira Deployments issueKeys associations via OAuth client credentials '+source+'deployments/',async t=>{
  const f = await oauthFixture(t,true);
  await f.db.pool.query("UPDATE oauth_clients SET scopes=ARRAY['write'] WHERE id=$1",[f.clientId]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,f.account]);
  const issue = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Проверить обновление уровнемеров'}),201);
  const {access_token} = await response<Tokens>(await f.form('token',{grant_type:'client_credentials',scope:'write'}),200);
  const {acceptedDeployments} = await response<{acceptedDeployments:unknown[]}>(await post(f.base,'deployments/0.1/bulk',access_token,{
    deployments:[{...deployment,associations:[{associationType:'issueKeys',values:[issue.key]}]}],
  }),202);
  assert.deepEqual(acceptedDeployments,[{pipelineId:'gauge-firmware',environmentId:'north-pier',deploymentSequenceNumber:472}]);
  const {items:[item]} = await response<{items:{status:string;environment:{type:string}}[]}>(await f.request(f.viewer,
    '/issues/'+issue.key+'/devops?kind=deployment'),200);
  assert.deepEqual([item?.status,item?.environment.type],['successful','production']);
});

test('Jira Feature Flags and Security Information payloads '+source+'feature-flags/ '+source+'security-information/',async t=>{
  const f = await fixture(t);
  const associations = [{associationType:'issueIdOrKeys',values:[f.issue.key]}];
  const featureFlags = await response<{acceptedFeatureFlags:string[];failedFeatureFlags:Record<string,unknown>}>(await f.publish('featureflags/0.1/bulk',{
    flags:[{...flag,associations},{...flag,id:'invalid',summary:null}],
  }),202);
  assert.deepEqual(featureFlags.acceptedFeatureFlags,[flag.id]);
  assert.ok(featureFlags.failedFeatureFlags.invalid);
  const scan = (records:unknown[])=>f.publish('security/1.0/bulk',{operationType:'SCAN',vulnerabilities:records});
  const security = await response<{acceptedVulnerabilities:string[];failedVulnerabilities:Record<string,unknown>}>(await scan([
    {...vulnerability,addAssociations:associations},
    {...vulnerability,id:'invalid',severity:null},
  ]),202);
  assert.deepEqual(security.acceptedVulnerabilities,[vulnerability.id]);
  assert.ok(security.failedVulnerabilities.invalid);
  const result = await response<{items:{kind:string}[]}>(await f.request(f.admin,f.panel),200);
  assert.deepEqual(result.items.map(item=>item.kind).sort(),['flag','vulnerability']);
  const publicResult = await response<typeof result>(await f.request(f.viewer,f.panel),200);
  assert.deepEqual(publicResult.items.map(item=>item.kind),['flag']);
});

test('Jira Security metadata revisions and association deltas advance independently '+source+'security-information/',async t=>{
  const f = await fixture(t);
  const another = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Проверить закрытие уязвимости'}),201);
  const refs = (key:string)=>[{associationType:'issueKeys',values:[key]}];
  const upload = async (record:Record<string,unknown>)=>response(await f.publish('security/1.0/bulk',{
    vulnerabilities:[{...vulnerability,...record}],
  }),202);
  const issues = async (key:string)=>{
    const {items} = await response<{items:{status:string}[]}>(await f.request(f.admin,'/issues/'+key+'/devops?kind=vulnerability'),200);
    return items.map(item=>item.status);
  };
  await upload({updateSequenceNumber:10,associationsUpdateSequenceNumber:20,addAssociations:refs(f.issue.key)});
  await upload({updateSequenceNumber:11,associationsUpdateSequenceNumber:21,addAssociations:refs(another.key),status:'closed'});
  assert.deepEqual(await issues(f.issue.key),['resolved']);
  assert.deepEqual(await issues(another.key),['resolved']);
  await upload({updateSequenceNumber:9,associationsUpdateSequenceNumber:22,removeAssociations:refs(f.issue.key)});
  await upload({updateSequenceNumber:9,associationsUpdateSequenceNumber:21,addAssociations:refs(f.issue.key)});
  assert.deepEqual(await issues(f.issue.key),[]);
  assert.deepEqual(await issues(another.key),['resolved']);
});

test('Jira Development Information stores entities independently and honors updateSequenceId '+source+'development-information/',async t=>{
  const f = await fixture(t);
  const {id} = await response<{id:string}>(await f.request(f.admin,f.panel+'/jira-id'),200);
  const shared = {updateSequenceId:41866,
    associations:[{associationType:'issueIdOrKeys',values:[id]}]};
  const commit = {
    ...shared,id:'db2994a35a0878f8c08359352dccbf93255dbc7b',hash:'db2994a35a0878f8c08359352dccbf93255dbc7b',
    message:'Добавить поправку на температуру воды',authorTimestamp:now,
    author:{name:'Mina Rosas',email:'mina@example.test'},url:'https://git.example.test/coast/gauges/commit/db2994a',
  };
  const repository = {id:'gauge-source-12',name:'coast-gauges',url:'https://git.example.test/coast/gauges',
    updateSequenceId:41866,
    commits:[commit],branches:[{...shared,id:'temperature-calibration',name:'temperature-calibration',lastCommit:commit,
      url:'https://git.example.test/coast/gauges/branch/temperature-calibration'}],
    pullRequests:[{...shared,id:'73',title:'Обновить поправку для зимних замеров',status:'OPEN',lastUpdate:now,
      url:'https://git.example.test/coast/gauges/pull/73'},{...shared,id:'invalid',status:'broken'}],
  };
  const {acceptedDevinfoEntities,failedDevinfoEntities} = await response<{
    acceptedDevinfoEntities:Record<string,unknown>;failedDevinfoEntities:Record<string,unknown>;
  }>(await f.publish('devinfo/0.10/bulk',{repositories:[repository],preventTransitions:true}),202);
  assert.ok(acceptedDevinfoEntities[repository.id]);
  assert.ok(failedDevinfoEntities[repository.id]);
  await response(await f.publish('devinfo/0.10/bulk',{repositories:[{...repository,
    commits:[{...commit,updateSequenceId:1,message:'Убрать поправку'}],branches:[],pullRequests:[],
  }]}),202);
  const panel = await response<{branches:{name:string}[];commits:{items:{message:string}[]};pullRequests:{items:{title:string}[]}}>(
    await f.request(f.viewer,'/issues/'+f.issue.key+'/development'),200);
  assert.deepEqual(panel.branches.map(item=>item.name),['temperature-calibration']);
  assert.deepEqual(panel.commits.items.map(item=>item.message),[commit.message]);
  assert.deepEqual(panel.pullRequests.items.map(item=>item.title),['Обновить поправку для зимних замеров']);
});
