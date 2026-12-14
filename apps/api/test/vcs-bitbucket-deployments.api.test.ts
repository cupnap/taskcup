import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { issueFixture, response } from './issues-fixture';
import { branchCreated, commit, repository } from './fixtures/vcs/bitbucket';

const docs = 'https://developer.atlassian.com/cloud/bitbucket/rest/api-group-deployments/#api-repositories-workspace-repo-slug-deployments-get';
const first = '{4445fa31-41de-4784-8ce0-2af8e211c807}';
const second = '{b158aed7-318e-408f-b5a4-d1097979c368}';
const environmentId = '{a4ac31e3-15c0-456f-9b57-01aa8142f796}';
const releaseId = '{70ef7852-008d-45a3-87ee-fbc0563a554c}';
const start = '2026-08-20T12:00:00.000000+00:00';
const completedAt = '2026-08-20T12:10:00.000000+00:00';
const production = 'Production';
const repoPath = '/2.0/repositories/'+repository.full_name;
const forbidden = {...repository,uuid:'{77165bc4-61d1-4cec-a5ed-822e216afb67}',full_name:'yard-logistics/restricted'};
const missing = {...repository,uuid:'{9d5c3609-35d4-45b8-8d2c-2c8fbaabab20}',full_name:'yard-logistics/without-pipelines'};
const unmapped = {...repository,uuid:'{5abed73a-b6f6-4c11-9b67-9a45185ea3c5}',full_name:'yard-logistics/unmapped'};
const fixtureBranch = 'feature/SHIP-1-bitbucket';
type State =
  | {type:'deployment_state_in_progress';name:'IN_PROGRESS';start_date:string;url:string}
  | {type:'deployment_state_completed';name:'COMPLETED';start_date:string;completion_date:string;url:string;
      status:{type:'deployment_state_completed_status_successful'|'deployment_state_completed_status_failed';name:'SUCCESSFUL'|'FAILED'}};
type Deployment = {
  type:'deployment';uuid:string;state:State;
  environment:{type:'deployment_environment';uuid:string;name:string};
  release:{type:'deployment_release';uuid:string;name:string;url:string;created_on:string;
    commit:{type:'commit';hash:string;message:string}};
};
type Item = {id:string;pipelineId:string;provider:string;externalId:string;displayName:string;status:string;url:string;kind:string;lastUpdated:string;
  environment:{id:string;name:string;type:string}};

function deployment(id:string,state:State,message:string,environmentName=production):Deployment {
  return {
    type:'deployment',uuid:id,state,
    environment:{type:'deployment_environment',uuid:environmentId,name:environmentName},
    release:{type:'deployment_release',uuid:releaseId,name:'Отгрузка 2026.08',created_on:start,
      url:repository.links.html.href+'/pipelines/results/128',
      commit:{type:'commit',hash:commit.hash,message}},
  };
}

test('Bitbucket sync imports deployment pages for mapped repositories and preserves Git without Pipelines scopes ('+docs+')', async t => {
  const previousAllowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1/32';
  t.after(() => {
    if (previousAllowlist===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previousAllowlist;
  });
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {key} = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Проверка поставки 2026.08'}),201);
  const url = repository.links.html.href+'/pipelines/results/128?access_token=private';
  const started:State = {type:'deployment_state_in_progress',name:'IN_PROGRESS',start_date:start,url};
  const completed:State = {type:'deployment_state_completed',name:'COMPLETED',start_date:start,
    completion_date:completedAt,url,status:{name:'SUCCESSFUL',type:'deployment_state_completed_status_successful'}};
  const calls: {path:string;authorization:string|undefined;page:number;pagelen:number}[] = [];
  let terminal = false;
  const fixture = createServer((req,res)=>{
    const requested = new URL(req.url ?? '/', 'http://'+req.headers.host);
    const {pathname,searchParams} = requested;
    const page = Number(searchParams.get('page') ?? 1);
    calls.push({path:pathname,authorization:req.headers.authorization,page,pagelen:Number(searchParams.get('pagelen'))});
    res.setHeader('content-type','application/json');
    const reply = (body:unknown,status=200) => res.writeHead(status).end(JSON.stringify(body));
    if (pathname==='/2.0/user/workspaces') return reply({values:[{workspace:{slug:'yard-logistics'}}]});
    if (pathname==='/2.0/repositories/yard-logistics') return reply({values:[repository,forbidden,missing,unmapped]});
    if (pathname.endsWith('/refs/branches')) return reply({values:[{
      ...branchCreated.push.changes[0]!.new,name:fixtureBranch,type:'branch',
    }]});
    if (pathname.endsWith('/pullrequests')) return reply({values:[]});
    if (pathname==='/2.0/repositories/'+forbidden.full_name+'/deployments') return reply({type:'error'},403);
    if (pathname==='/2.0/repositories/'+missing.full_name+'/deployments') return reply({type:'error'},404);
    if (pathname!==repoPath+'/deployments') return reply({type:'error'},404);
    requested.searchParams.set('page',String(page+1));
    return reply({
      values:page===1 ? [deployment(first,terminal ? completed : started,key+' Доставка')]
        : page===2 ? [deployment(second,{...completed,completion_date:'2026-08-20T12:20:00+00:00',
          status:{type:'deployment_state_completed_status_failed',name:'FAILED'}},key+' Тестирование','Неизвестное окружение')]
        : [],
      next:requested.href,
    });
  });
  fixture.listen(0,'127.0.0.1');
  await once(fixture,'listening');
  t.after(async () => {
    const closed = once(fixture,'close');
    fixture.close();
    fixture.closeAllConnections();
    await closed;
  });
  const address = fixture.address();
  assert.ok(address && typeof address!=='string');
  const connection = await response<{id:string}>(await f.request(f.admin,'/vcs/connections','POST',{
    name:'Облачный Bitbucket тестового склада',provider:'bitbucket',baseUrl:'http://127.0.0.1:'+address.port,
    publicUrl:'https://bitbucket.org',apiToken:'fixture-pipeline-token',webhookSecret:'fixture-secret',
  }),201);
  const connectionPath = '/vcs/connections/'+connection.id;
  async function settled() {
    const deadline = Date.now()+6000;
    for (;;) {
      const {rows:[job]} = await f.db.pool.query<{status:string;error:string|null}>(
        "SELECT status,error FROM vcs_jobs WHERE connection_id=$1 AND kind='sync'",[connection.id]);
      if (job?.status==='completed') return;
      assert.ok(job?.status!=='failed' && Date.now()<deadline,JSON.stringify(job));
      await delay(30);
    }
  }
  const deployCalls = () => calls.filter(call=>call.path.endsWith('/deployments'));
  const list = async () => (await response<{items:Item[]}>(await f.request(f.viewer,'/issues/'+key+'/devops?kind=deployment'),200)).items;
  await settled();
  assert.deepEqual(deployCalls(),[]);
  const {items:repositories} = await response<{items:{id:string;externalId:string}[]}>(
    await f.request(f.admin,connectionPath+'/repositories'),200);
  for (const repo of repositories.filter(item=>item.externalId!==unmapped.uuid)) {
    await response(await f.request(f.admin,connectionPath+'/repositories/'+repo.id+'/projects','PUT',
      {projectIds:[f.main.id]}),200);
  }
  await response(await f.request(f.admin,connectionPath+'/sync','POST'),202);
  await settled();
  const before = await list();
  assert.deepEqual(before.map(item=>[item.externalId,item.status]),[[second,'failed'],[first,'in_progress']]);
  assert.deepEqual(deployCalls().filter(call=>call.path===repoPath+'/deployments').map(call=>call.page),[1,2,3,4,5]);
  assert.ok(deployCalls().every(call=>call.authorization==='Bearer fixture-pipeline-token' && call.pagelen===20));
  assert.deepEqual(new Set(deployCalls().map(call=>call.path)),new Set([
    repoPath+'/deployments','/2.0/repositories/'+forbidden.full_name+'/deployments','/2.0/repositories/'+missing.full_name+'/deployments',
  ]));

  terminal = true;
  await response(await f.request(f.admin,connectionPath+'/sync','POST'),202);
  await settled();
  const updated = (await list()).find(item=>item.externalId===first);
  assert.deepEqual(updated,{
    kind:'deployment',provider:'bitbucket',pipelineId:'deployment',externalId:first,displayName:'Отгрузка 2026.08',
    status:'successful',lastUpdated:'2026-08-20T12:10:00.000Z',
    url:repository.links.html.href+'/pipelines/results/128',
    environment:{id:environmentId,name:production,type:'production'},
    id:before.find(item=>item.externalId===first)?.id,
  });
  assert.equal((await list()).find(item=>item.externalId===second)?.environment.type,'unmapped');
  const {branches} = await response<{branches:{name:string}[]}>(await f.request(f.viewer,'/issues/'+key+'/development'),200);
  assert.ok(branches.some(branch=>branch.name===fixtureBranch));
});
