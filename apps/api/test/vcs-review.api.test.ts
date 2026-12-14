import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { Issue, IssueComment, Page, Project, SiteSettings, VcsConnection, VcsDeliverySummary, VcsDevelopment, VcsProvider, WorkflowScheme, Worklog } from '@taskcup/shared';
import * as bb from './fixtures/vcs/bitbucket';
import * as gh from './fixtures/vcs/github-payloads';
import { issueFixture, rejected, response } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const secret = 'review-hook-secret';
const token = 'local-review-token';
const email = 'dispatch@example.test';
const admin = '/vcs/connections';
const sha = (digit:string) => digit.repeat(40);
const gitlabDocs = 'https://docs.gitlab.com/user/project/integrations/webhook_events/#push-events';
const gitlabCommitsDocs = 'https://docs.gitlab.com/api/commits/#list-repository-commits';
const actionsRest = 'https://docs.github.com/en/enterprise-server@3.20/rest/actions/workflow-runs#list-workflow-runs-for-a-repository';
const githubDeploymentsRest = 'https://docs.github.com/en/rest/deployments/statuses#list-deployment-statuses';
const giteaActionsRest = 'https://docs.gitea.com/api/1.25/operations/get-workflow-runs/';
const dcBuildsRest = 'https://developer.atlassian.com/server/bitbucket/rest/v1003/api-group-deprecated/';
const glRepo = (origin:string) => ({id:15,name:'Доставка',path_with_namespace:'courier/dispatch',web_url:origin+'/courier/dispatch'});
const linkOrigin = 'https://git.internal.example.test';
const glCommit = (origin:string, hash:string, message:string, address = email) => ({
  id:hash,message,timestamp:'2026-07-12T09:10:11+03:00',url:glRepo(origin).web_url+'/-/commit/'+hash,
  author:{name:'Менеджер Заявок',email:address},
});
const glPush = (origin:string, commits:ReturnType<typeof glCommit>[] = []) => ({
  object_kind:'push',event_name:'push',ref:'refs/heads/main',before:sha('a'),after:commits.at(-1)?.id ?? sha('b'),
  user_id:4,user_name:'Менеджер Заявок',user_username:'carrier',user_email:email,
  project_id:15,project:glRepo(origin),commits,total_commits_count:commits.length,
});

function json(res:ServerResponse, body:unknown, status = 200) {
  res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));
}
async function local(t:TestContext, handler:(url:URL,response:ServerResponse)=>void, timeout?:string) {
  const original = {allow:process.env.OUTBOUND_ALLOWLIST,timeout:process.env.OUTBOUND_TIMEOUT_MS};
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1/32';
  if (timeout) process.env.OUTBOUND_TIMEOUT_MS = timeout;
  const calls:URL[] = [];
  const server = createServer((req,res) => {
    const url = new URL(req.url!, 'http://'+req.headers.host);
    calls.push(url);
    handler(url,res);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    const closed = once(server,'close');
    server.close();
    server.closeAllConnections();
    await closed;
    for (const [key,value] of [['OUTBOUND_ALLOWLIST',original.allow],['OUTBOUND_TIMEOUT_MS',original.timeout]] as const) {
      if (value===undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return {origin:'http://127.0.0.1:'+(server.address() as {port:number}).port,calls};
}
async function until<T>(probe:()=>Promise<T|undefined>, message:string, ms = 5500) {
  const end = performance.now()+ms;
  do {
    const value = await probe();
    if (value!==undefined) return value;
    await delay(25);
  } while (performance.now()<end);
  assert.fail(message);
}
async function connect(f:Fixture, provider:VcsProvider, baseUrl:string, settings:Record<string,unknown> = {}) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const publicUrl = provider==='github' ? 'https://github.com' : provider==='bitbucket' ? 'https://bitbucket.org' : undefined;
  return response<VcsConnection>(await f.request(f.admin,admin,'POST',{
    provider,baseUrl,publicUrl,name:'Репозитории доставки',webhookSecret:secret,apiToken:token,smartCommits:true,...settings,
  }),201);
}
function hook(f:Fixture, provider:VcsProvider, id:string, payload:unknown, event?:string, extra:Record<string,string> = {}) {
  const body = JSON.stringify(payload);
  const key = randomUUID();
  const signature = 'sha256='+createHmac('sha256',secret).update(body).digest('hex');
  const headers:Record<string,string> = provider==='gitlab'
    ? {'x-gitlab-event':event ?? 'Push Hook','x-gitlab-event-uuid':key,'x-gitlab-token':secret}
    : provider==='github'
      ? {'x-github-event':event ?? 'push','x-github-delivery':key,'x-hub-signature-256':signature}
      : {'x-event-key':event ?? 'repo:push','x-request-uuid':key,'x-hub-signature':signature};
  return {key:provider==='bitbucket' ? '{'+key+'}' : key,request:fetch(f.base+'/vcs/hooks/'+id,{
    method:'POST',body,headers:{...headers,'content-type':'application/json',...extra},
  })};
}
async function settled(f:Fixture, key:string) {
  return until(async () => {
    const {rows:[row]} = await f.db.pool.query<Pick<VcsDeliverySummary,'status'|'error'> & {pending:boolean}>(
      `SELECT status,error,EXISTS(SELECT 1 FROM vcs_smart_work w WHERE w.delivery_id=d.id) AS pending
       FROM vcs_deliveries d WHERE delivery_key=$1`,[key],
    );
    if (row && row.status!=='queued' && !row.pending) return row;
  },'Delivery did not finish');
}
async function map(f:Fixture, c:VcsConnection, externalId:string, projects = [f.main.id]) {
  const {rows:[repo]} = await f.db.pool.query<{id:string}>(
    'SELECT id FROM vcs_repositories WHERE connection_id=$1 AND external_id=$2',[c.id,externalId],
  );
  assert.ok(repo);
  await response(await f.request(f.admin,admin+'/'+c.id+'/repositories/'+repo.id+'/projects','PUT',{projectIds:projects}),200);
}
async function job(f:Fixture,c:VcsConnection,kind:'check'|'sync') {
  return until(async () => {
    const state = await response<VcsConnection>(await f.request(f.admin,admin+'/'+c.id),200);
    const current = state.jobs.find(j=>j.kind===kind);
    if (current?.status==='completed') return state;
    assert.notEqual(current?.status,'failed',current?.error ?? undefined);
  },'Provider job did not finish');
}
const create = async (f:Fixture, title:string) => response<Issue>(await f.request(f.member,f.list,'POST',{title}),201);
const comments = async (f:Fixture, issue:Issue) =>
  (await response<Page<IssueComment>>(await f.request(f.admin,'/issues/'+issue.key+'/comments'),200)).items;
const panel = async (f:Fixture, issue:Issue) =>
  response<VcsDevelopment>(await f.request(f.admin,'/issues/'+issue.key+'/development'),200);
const ciPanel = (f:Fixture, issue:Issue) =>
  f.request(f.admin,'/issues/'+issue.key+'/devops').then(result=>response<Page<{
    kind:string;externalId:string;status:string;displayName:string;url:string|null;
  }>>(result,200)).then(result=>result.items);
const activate = async (f:Fixture) => {
  await f.db.pool.query("UPDATE users SET email=$2,password_hash='fixture-password' WHERE id=$1",[f.member.id,email]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[f.member.id,email]);
};

test(`GitHub Enterprise CI history filters, paginates and keeps newer webhooks (${actionsRest}; ${githubDeploymentsRest})`, async t => {
  let issueKey = '';
  const now = new Date();
  const recent = new Date(now.getTime()-3_600_000).toISOString();
  const previous = new Date(now.getTime()-7*86_400_000).toISOString();
  const remote = await local(t,(url,res)=>{
    const prefix = '/api/v3';
    const repo = prefix+'/repos/'+gh.repository.full_name;
    const run = (id:number,created_at:string)=>({
      id,name:'Проверка склада',workflow_id:159038,head_branch:issueKey+'-release',head_sha:gh.sha,
      status:'completed',conclusion:'success',display_title:issueKey+' выпуск',created_at,updated_at:created_at,
      html_url:url.origin+'/'+gh.repository.full_name+'/actions/runs/'+id,
    });
    switch (url.pathname) {
      case prefix+'/user/repos': return json(res,[{...gh.repository,html_url:url.origin+'/'+gh.repository.full_name}]);
      case repo+'/branches': case repo+'/pulls': return json(res,[]);
      case repo+'/actions/runs': case prefix+'/repositories/'+gh.repository.id+'/actions/runs': {
        const next = url.searchParams.has('page');
        if (!next) {
          const link = new URL(url);
          link.pathname = prefix+'/repositories/'+gh.repository.id+'/actions/runs';
          link.searchParams.set('page','2');
          res.setHeader('link','<'+link.href+'>; rel="next"');
        }
        return json(res,{total_count:3,workflow_runs:next ? [run(43,recent)] : [run(42,recent),run(41,previous)]});
      }
      case repo+'/deployments': return json(res,[
        {id:1,sha:gh.sha,ref:issueKey+'-release',task:'deploy',environment:'production',production_environment:true,
          created_at:recent,updated_at:recent,statuses_url:url.origin+repo+'/deployments/1/statuses'},
        {id:2,sha:gh.sha,ref:issueKey+'-release',task:'deploy',environment:'production',production_environment:true,
          created_at:previous,updated_at:previous,statuses_url:url.origin+repo+'/deployments/2/statuses'},
      ]);
      case repo+'/deployments/1/statuses': return json(res,[
        {id:3,state:'inactive',environment:'production',created_at:recent,updated_at:recent},
        {id:2,state:'success',environment:'production',created_at:recent,updated_at:recent,
          log_url:url.origin+'/'+gh.repository.full_name+'/actions/runs/43?token=private'},
        {id:1,state:'queued',environment:'production',created_at:recent,updated_at:recent},
      ]);
      default: return json(res,{},404);
    }
  });
  const f = await issueFixture(t);
  const issue = await create(f,'Проверка склада перед развёртыванием');
  issueKey = issue.key;
  const c = await connect(f,'github',remote.origin+'/api/v3',{publicUrl:remote.origin,smartCommits:false});
  await job(f,c,'sync');
  await map(f,c,String(gh.repository.id));
  const newer = hook(f,'github',c.id,{action:'completed',repository:{...gh.repository,
    html_url:remote.origin+'/'+gh.repository.full_name},workflow_run:{
    id:42,workflow_id:159038,name:'Результат вебхука',display_title:issue.key,head_branch:issue.key+'-release',
    head_sha:gh.sha,status:'completed',conclusion:'failure',updated_at:now.toISOString(),
    html_url:remote.origin+'/'+gh.repository.full_name+'/actions/runs/42',
  }},'workflow_run');
  await response(await newer.request,202);
  assert.equal((await settled(f,newer.key)).status,'processed');
  await rejected(await f.request(f.member,admin+'/'+c.id,'PATCH',{ciHistoryDays:2,expectedCiHistoryDays:0}),403,'FORBIDDEN');
  const changed = await response<{ciHistoryDays:number}>(await f.request(f.admin,admin+'/'+c.id,'PATCH',
    {ciHistoryDays:2,expectedCiHistoryDays:0}),200);
  assert.equal(changed.ciHistoryDays,2);
  await rejected(await f.request(f.admin,admin+'/'+c.id,'PATCH',{ciHistoryDays:3,expectedCiHistoryDays:0}),409,'VCS_HISTORY_STALE');
  await job(f,c,'sync');
  const records = await ciPanel(f,issue);
  assert.deepEqual(records.map(item=>[item.kind,item.externalId,item.status]).sort(),[
    ['build','42','failed'],['build','43','successful'],['deployment','1','successful'],
  ]);
  assert.equal(records.find(item=>item.kind==='deployment')?.url,remote.origin+'/'+gh.repository.full_name+'/actions/runs/43');
  const requests = remote.calls.filter(url=>url.pathname.endsWith('/actions/runs'));
  assert.equal(requests.length,2);
  assert.ok(requests.every(url=>url.pathname.startsWith('/api/v3/') && url.searchParams.has('created')));
  assert.ok(!remote.calls.some(url=>url.pathname.endsWith('/deployments/2/statuses')));
});

test(`Gitea Actions run history contributes builds using the repository API (${giteaActionsRest})`, async t => {
  let issueKey = '';
  const recent = new Date().toISOString();
  const remote = await local(t,(url,res)=>{
    const path = '/api/v1/repos/warehouse/delivery';
    switch (url.pathname) {
      case '/api/v1/user/repos': return json(res,[{id:10,name:'delivery',full_name:'warehouse/delivery',html_url:url.origin+'/warehouse/delivery'}]);
      case path+'/branches': case path+'/pulls': return json(res,[]);
      case path+'/actions/runs': return json(res,{total_count:1,workflow_runs:[{
        id:16,path:'.gitea/workflows/ship.yml',head_branch:'refs/heads/'+issueKey+'-release',head_sha:gh.sha,
        started_at:recent,completed_at:recent,display_title:issueKey+' Проверка склада',
        status:'completed',conclusion:'success',html_url:url.origin+'/warehouse/delivery/actions/runs/16',
      }]});
      default: return json(res,{},404);
    }
  });
  const f = await issueFixture(t);
  const issue = await create(f,'Связать запуск Gitea');
  issueKey = issue.key;
  const c = await connect(f,'gitea',remote.origin,{smartCommits:false});
  await job(f,c,'sync');
  await map(f,c,'10');
  await response(await f.request(f.admin,admin+'/'+c.id,'PATCH',{ciHistoryDays:2,expectedCiHistoryDays:0}),200);
  await job(f,c,'sync');
  assert.deepEqual((await ciPanel(f,issue)).map(item=>[item.kind,item.externalId,item.status]),[['build','16','successful']]);
});

test(`Bitbucket Data Center imports paginated build status for linked commits (${dcBuildsRest})`, async t => {
  const commit = gh.sha;
  const remote = await local(t,(url,res)=>{
    const primary = '/bitbucket/rest/api/1.0';
    const repo = primary+'/projects/PROJ/repos/delivery';
    const list = (values:unknown[])=>({values,isLastPage:true});
    switch (url.pathname) {
      case primary+'/repos': return json(res,list([{id:10,name:'delivery',slug:'delivery',project:{key:'PROJ'}}]));
      case repo+'/branches': case repo+'/pull-requests': return json(res,list([]));
      case '/bitbucket/rest/build-status/latest/commits/'+commit: {
        const record = {createdDate:Date.now()-10_000,updatedDate:Date.now(),name:'Проверка склада',
          key:'TEST-REP3',parent:'TEST-REP',state:'SUCCESSFUL',buildNumber:'3',url:url.origin+repo+'/builds/3'};
        return json(res,url.searchParams.get('start')==='0' ? {values:[record],isLastPage:false,nextPageStart:1}
          : list([{...record,key:'TEST-REP4',name:'Сборка пакета',state:'FAILED',buildNumber:'4'}]));
      }
      default: return json(res,{},404);
    }
  });
  const f = await issueFixture(t);
  const issue = await create(f,'Собрать пакет для склада');
  const c = await connect(f,'bitbucket-dc',remote.origin+'/bitbucket/rest/api/1.0',{smartCommits:false});
  await job(f,c,'sync');
  await map(f,c,'10');
  const body = JSON.stringify({eventKey:'repo:refs_changed',repository:{id:10,name:'delivery',slug:'delivery',project:{key:'PROJ'}},
    changes:[{ref:{type:'BRANCH',id:'refs/heads/'+issue.key,displayId:issue.key},type:'ADD',fromHash:'0'.repeat(40),toHash:commit}],
    commits:[{id:commit,message:issue.key+' Собрать пакет',authorTimestamp:Date.now()}]});
  const key = randomUUID();
  await response(await fetch(f.base+'/vcs/hooks/'+c.id,{method:'POST',body,headers:{
    'content-type':'application/json','x-event-key':'repo:refs_changed','x-request-id':key,
    'x-hub-signature':'sha256='+createHmac('sha256',secret).update(body).digest('hex'),
  }}),202);
  assert.equal((await settled(f,key)).status,'processed');
  await response(await f.request(f.admin,admin+'/'+c.id,'PATCH',{ciHistoryDays:2,expectedCiHistoryDays:0}),200);
  await job(f,c,'sync');
  assert.deepEqual((await ciPanel(f,issue)).map(item=>[item.kind,item.status]).sort(),[['build','failed'],['build','successful']]);
});

test(`Commit message command slots count existing issues under current and grandfathered project-key formats (${gitlabDocs})`, async t => {
  const f = await issueFixture(t);
  await activate(f);
  const c = await connect(f,'gitlab','http://127.0.0.1:9');
  const legacy = await create(f,'Исторический ключ отгрузки');
  const site = await response<SiteSettings>(await f.request(f.admin,'/admin/settings'),200);
  const policy = {projectKeyPattern:'QA_[0-9]{2}',projectKeyMaxLength:5};
  const change = (version:number, projectKeyPattern:string) => f.request(f.admin,'/admin/settings','PATCH',{
    version, advanced:{...site.advanced,...policy,projectKeyPattern},
  });
  const current = await response<SiteSettings>(await change(site.version,policy.projectKeyPattern),200);
  const project = await response<Project>(await f.request(f.admin,'/projects','POST',{
    key:'QA_42', name:'Контроль качества',
  }),201);
  await f.db.pool.query('INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,$3)',[project.id,f.member.id,'member']);
  const issue = await response<Issue>(await f.request(f.admin,'/projects/'+project.id+'/issues','POST',{
    title:'Проверить номер партии',
  }),201);
  const first = hook(f,'gitlab',c.id,glPush(c.baseUrl));
  await response(await first.request,202);
  await settled(f,first.key);
  await map(f,c,'15',[f.main.id,project.id]);

  const missing = ['UNTRACKED-25','QA_99-1',...Array.from({length:20},(_,i)=>'QA_42-'+(i+20))];
  const keys = [...missing,legacy.key,issue.key].join(' ');
  const message = keys+' #comment Принято на складе #time 15m Сверка партии';
  const commits = [glCommit(c.baseUrl,sha('1'),message)];
  const deliver = async () => {
    const delivery = hook(f,'gitlab',c.id,glPush(c.baseUrl,commits));
    await response(await delivery.request,202);
    assert.equal((await settled(f,delivery.key)).error,null);
  };
  await deliver();
  const firstComments = await Promise.all([comments(f,legacy),comments(f,issue)]);
  assert.deepEqual(firstComments.map(items=>items.map(({body})=>body)),[['Принято на складе'],['Принято на складе']]);

  // A second policy change grandfathered QA_42 too. Replaying the same commit cannot duplicate actions.
  await response(await change(current.version,'CQ_[A-Z]{2}'),200);
  await deliver();
  for (const target of [legacy,issue]) {
    assert.deepEqual((await comments(f,target)).map(({body})=>body),['Принято на складе']);
    const worklogs = await response<Page<Worklog>>(await f.request(f.admin,'/issues/'+target.key+'/worklogs'),200);
    assert.deepEqual(worklogs.items.map(({seconds,comment})=>[seconds,comment]),[[900,'Сверка партии']]);
  }
});

test('Unknown connection and bad signature return the same 401 for JSON and text', async t => {
  const f = await issueFixture(t);
  const c = await connect(f,'gitlab','http://127.0.0.1:9');
  for (const type of ['application/json','text/plain']) {
    for (const id of [randomUUID(),'invalid-identifier',c.id]) {
      const hookRequest = hook(f,'gitlab',id,glPush(c.baseUrl),undefined,{'content-type':type,'x-gitlab-token':'wrong'});
      await rejected(await hookRequest.request,401,'VCS_SIGNATURE');
    }
  }
  const unsupported = hook(f,'gitlab',c.id,glPush(c.baseUrl),undefined,{'content-type':'text/plain'});
  await rejected(await unsupported.request,415,'UNSUPPORTED_MEDIA_TYPE');
  assert.equal((await f.db.pool.query('SELECT 1 FROM vcs_deliveries')).rowCount,0);
});

test('GitLab internal API discovers the public project origin and drops foreign links without dropping events', async t => {
  const remote = await local(t,(url,res) => {
    switch (url.pathname) {
      case '/internal/api/v4/user': return json(res,{id:4});
      case '/internal/api/v4/projects': return json(res,[glRepo(linkOrigin)]);
      case '/internal/api/v4/projects/15': return json(res,glRepo(linkOrigin));
      case '/internal/api/v4/projects/15/repository/branches':
        return json(res,[{name:'SHIP-1-sync',web_url:glRepo(linkOrigin).web_url+'/-/tree/SHIP-1-sync'}]);
      case '/internal/api/v4/projects/15/merge_requests': return json(res,[]);
      default: return json(res,{},404);
    }
  });
  const f = await issueFixture(t);
  const c = await connect(f,'gitlab',remote.origin+'/internal',{smartCommits:false});
  await response(await f.request(f.admin,admin+'/'+c.id+'/check','POST'),202);
  const checked = await job(f,c,'check');
  assert.ok(remote.calls.some(url=>url.pathname==='/internal/api/v4/projects/15'));
  assert.equal(checked.publicUrl,linkOrigin);
  const first = hook(f,'gitlab',c.id,glPush(linkOrigin));
  await response(await first.request,202);
  await settled(f,first.key);
  await map(f,c,'15');
  const issue = await create(f,'Ссылки на внешний GitLab');
  const external = hook(f,'gitlab',c.id,glPush(linkOrigin,[
    glCommit(linkOrigin,sha('c'),issue.key+' Исправлена очередь'),
    glCommit('https://foreign.example.test',sha('d'),issue.key+' Обновлена корзина'),
  ]));
  await response(await external.request,202);
  assert.equal((await settled(f,external.key)).error,null);
  await job(f,c,'sync');
  await response(await f.request(f.admin,admin+'/'+c.id+'/sync','POST'),202);
  await job(f,c,'sync');
  const development = await panel(f,issue);
  assert.equal(development.branches[0]?.url,glRepo(linkOrigin).web_url+'/-/tree/SHIP-1-sync');
  assert.equal(development.commits.items.find(item=>item.sha===sha('c'))?.url,glCommit(linkOrigin,sha('c'),'').url);
  assert.equal(development.commits.items.find(item=>item.sha===sha('d'))?.url,null);
  const manual = await connect(f,'gitlab',remote.origin+'/internal',{publicUrl:'https://manual.example.test'});
  await response(await f.request(f.admin,admin+'/'+manual.id+'/check','POST'),202);
  assert.equal((await job(f,manual,'check')).publicUrl,'https://manual.example.test');
  await rejected(await f.request(f.admin,admin+'/'+manual.id,'PATCH',{publicUrl:'https://user:password@example.test'}),
    400,'INVALID_INPUT');
});

test(`Four hanging pushes share one connection slot while another connection logs time from a commit message in under two seconds (${gitlabDocs})`, async t => {
  const remote = await local(t,(url,res) => {
    if (url.pathname.endsWith('/projects')) return json(res,[]);
    if (url.pathname==='/ready/api/v4/users/4') return json(res,{id:4,state:'active',bot:false,email});
    if (url.pathname==='/dead/api/v4/users/4') return;
    return json(res,{},404);
  },'3000');
  const f = await issueFixture(t);
  await activate(f);
  const dead = await connect(f,'gitlab',remote.origin+'/dead');
  const ready = await connect(f,'gitlab',remote.origin+'/ready');
  await job(f,dead,'sync');
  await job(f,ready,'sync');
  const issue = await create(f,'Изоляция зависшего провайдера');
  for (const c of [dead,ready]) {
    const delivery = hook(f,'gitlab',c.id,glPush(c.baseUrl));
    await response(await delivery.request,202);
    await settled(f,delivery.key);
    await map(f,c,'15');
  }
  for (const n of ['1','2','3','4']) {
    const body = glPush(dead.baseUrl,[glCommit(dead.baseUrl,sha(n),issue.key+' #time 2h Задержка '+n)]);
    await response(await hook(f,'gitlab',dead.id,{...body,user_email:null}).request,202);
  }
  await until(async () => remote.calls.some(url=>url.pathname==='/dead/api/v4/users/4') || undefined,'Dead call did not start');
  const start = performance.now();
  const body = glPush(ready.baseUrl,[glCommit(ready.baseUrl,sha('5'),issue.key+' #time 15m Проверка статуса отгрузки')]);
  await response(await hook(f,'gitlab',ready.id,{...body,user_email:null}).request,202);
  await until(async () => {
    const page = await response<Page<Worklog>>(await f.request(f.admin,'/issues/'+issue.key+'/worklogs'),200);
    const item = page.items[0];
    return item?.seconds===900 && item.author.id===f.member.id && item.comment==='Проверка статуса отгрузки' || undefined;
  },'Commit message time entry missed the two-second budget',1800);
  const elapsed = Math.round(performance.now()-start);
  assert.ok(elapsed<2000);
  t.diagnostic('Commit message time entry took '+elapsed+' ms');
  await until(async () => {
    const {rowCount} = await f.db.pool.query('SELECT 1 FROM vcs_provider_backoff WHERE connection_id=$1 AND until_at>now()',[dead.id]);
    return rowCount ? true : undefined;
  },'The timeout did not set connection backoff');
  assert.equal(remote.calls.filter(url=>url.pathname==='/dead/api/v4/users/4').length,1);
});

test(`Signed push webhooks run commit message commands only for the matching author without identity API calls (${gitlabDocs}; ${gh.githubWebhookDocs}#push; ${bb.eventDocs})`, async t => {
  const remote = await local(t,(_url,res)=>json(res,{},404));
  const f = await issueFixture(t);
  await activate(f);
  const issue = await create(f,'Подпись автора коммита');
  const cases = [
    {provider:'gitlab',id:'15',body:glPush(remote.origin),push:(match:boolean,message:string,id:string) => ({
      ...glPush(remote.origin,[glCommit(remote.origin,id,message)]),user_email:match ? email : 'another@example.test',
    })},
    {provider:'github',id:String(gh.repository.id),body:{...gh.push,commits:[]},push:(match:boolean,message:string,id:string) => ({
      ...gh.push,commits:[{...gh.push.commits[0]!,id,message,author:{name:'Марина',email,username:match ? gh.sender.login : 'other'}}],
    })},
    {provider:'bitbucket',id:bb.repository.uuid,body:bb.push,push:(match:boolean,message:string,id:string) => ({
      ...bb.push,push:{changes:[{...bb.push.push.changes[0]!,commits:[{...bb.commit,hash:id,message,
        author:{...bb.commit.author,raw:'Марина <'+email+'>',user:{...bb.author,uuid:match ? bb.author.uuid : '{00000000-0000-4000-8000-000000000003}'}},
      }]}]},
    })},
  ] as const;
  for (const [index,scenario] of cases.entries()) {
    const c = await connect(f,scenario.provider,remote.origin);
    const original = hook(f,scenario.provider,c.id,scenario.body);
    await response(await original.request,202);
    await settled(f,original.key);
    await map(f,c,scenario.id);
    for (const match of [false,true]) {
      const label = scenario.provider+' '+String(match);
      // The provider-specific messages represent different Git commits.
      const hash = sha((index*2+Number(match)+1).toString(16));
      const delivery = hook(f,scenario.provider,c.id,scenario.push(
        match,issue.key+' #comment '+label+' #time 5m '+label,hash,
      ));
      await response(await delivery.request,202);
      assert.equal((await settled(f,delivery.key)).error,null);
    }
  }
  assert.deepEqual((await comments(f,issue)).map(comment=>[comment.authorId,comment.body]).sort(),
    ['bitbucket true','github true','gitlab true'].map(body=>[f.member.id,body]));
  const worklogs = await response<Page<Worklog>>(await f.request(f.admin,'/issues/'+issue.key+'/worklogs'),200);
  assert.deepEqual(worklogs.items.map(row=>[row.author.id,row.seconds,row.comment]).sort(),
    ['bitbucket true','github true','gitlab true'].map(body=>[f.member.id,300,body]));
  assert.ok(!remote.calls.some(url=>/\/(?:users\/\d+|user(?:\/emails)?)$/.test(url.pathname)));
});

test('Commit message commands respect issue-key case and word boundaries and can target multiple issues per line', async t => {
  const remote = await local(t,(url,res) => json(res,url.pathname==='/api/v4/users/4'
    ? {id:4,state:'active',bot:false,public_email:email} : []));
  const f = await issueFixture(t);
  await activate(f);
  const c = await connect(f,'gitlab',remote.origin);
  const projects = await Promise.all(['SHA','UTF','ISO','ABC'].map(key=>f.project(key)));
  const [shaProject,utfProject,isoProject,abcProject] = projects;
  assert.ok(shaProject && utfProject && isoProject && abcProject);
  const {rows:[schemeRow]} = await f.db.pool.query<{live:WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1',[f.main.id],
  );
  const scheme = schemeRow!.live;
  const working = scheme.statuses.find(status=>status.category==='in_progress')!;
  for (const edge of scheme.workflows[0]!.transitions) {
    if (edge.to===working.id) edge.name = 'Resolve review';
  }
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1',[f.main.id,scheme]);
  const issueAt = async (projectId:string) => response<Issue>(
    await f.request(f.admin,'/projects/'+projectId+'/issues','POST',{title:'Проверка границ ключа'}),201,
  );
  const lower = await issueAt(shaProject.id);
  await issueAt(utfProject.id);
  const abc = await issueAt(abcProject.id);
  await f.db.pool.query(
    `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
     SELECT $1,n,i.id,s.id,p.id,'Проверка формата',$2 FROM (VALUES (8601)) AS nums(n)
     CROSS JOIN issue_types i CROSS JOIN issue_statuses s CROSS JOIN issue_priorities p
     WHERE i.project_id=$1 AND i.is_default AND s.project_id=$1 AND s.is_default AND p.is_default`,
    [isoProject.id,f.admin.id],
  );
  const a = await create(f,'Поставка А'), b = await create(f,'Поставка Б');
  const first = hook(f,'gitlab',c.id,glPush(remote.origin));
  await response(await first.request,202);
  await settled(f,first.key);
  await map(f,c,'15',[f.main.id,...projects.map(project=>project.id)]);
  const delivery = hook(f,'gitlab',c.id,glPush(remote.origin,[
    glCommit(remote.origin,sha('6'),'sha-1 utf-8 iso-8601 _ABC-1 xABC-1 ABC-1suffix'),
    glCommit(remote.origin,sha('7'),'See https://taskcup.example.test/browse/ABC-01 and OPS_TEAM-125'),
    glCommit(remote.origin,sha('8'),`Сверка ${a.key}, ${b.key} после разгрузки #comment Сверили #resolve Завершили #time 2h`),
    glCommit(remote.origin,sha('9'),lower.key.toLowerCase()+' #comment Не должно исполниться'),
  ]));
  await response(await delivery.request,202);
  const finished = await settled(f,delivery.key);
  await t.test('Issue keys honor uppercase, URL boundaries and embedded words',async () => {
    assert.equal((await panel(f,lower)).commits.total,0);
    const keyRefs = (await f.db.pool.query<{external_id:string;issue_keys:string[]}>(
      "SELECT external_id,issue_keys FROM vcs_items WHERE kind='commit' ORDER BY external_id",
    )).rows;
    assert.deepEqual(keyRefs.map(row=>row.issue_keys),[[],['ABC-1','OPS_TEAM-125'],[a.key,b.key],[]]);
    assert.deepEqual((await panel(f,abc)).commits.items.map(item=>item.sha),[sha('7')]);
  });
  await t.test('Commit message commands combine multiple keys, comments, transitions and worklogs',async () => {
    for (const issue of [a,b]) {
      assert.deepEqual((await comments(f,issue)).map(item=>item.body).sort(),['Завершили','Сверили']);
      assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+issue.key),200)).statusId,working.id);
      const worklogs = await response<Page<Worklog>>(await f.request(f.admin,'/issues/'+issue.key+'/worklogs'),200);
      assert.deepEqual(worklogs.items.map(row=>[row.author.id,row.seconds]),[[f.member.id,7200]]);
    }
    assert.equal(finished.error,null);
  });
});

for (const provider of ['gitlab','bitbucket'] as const) {
  test(`${provider} recovers truncated push ranges, retaining a force-push and journaling an absent token (${provider==='gitlab' ? gitlabDocs+'; '+gitlabCommitsDocs : bb.eventDocs})`, async t => {
    const found = sha('b'), before = sha('c'), after = sha('d');
    const hashes = Array.from({length:provider==='gitlab' ? 19 : 4},(_,i)=>(i+1).toString(16).padStart(40,'0')).concat(after);
    const message = 'SHIP-1 Не вошёл в push';
    const remote = await local(t,(url,res) => {
      if (url.pathname==='/api/v4/projects/15/repository/commits') {
        const second = url.searchParams.get('page')==='2';
        if (!second) res.setHeader('x-next-page','2');
        return json(res,(second ? [found] : hashes).map(id=>({
          id,message:id===found ? message : 'Изменён маршрут',author_name:'Марина',
          author_email:email,created_at:'2026-07-12T09:10:11+03:00',
          web_url:glRepo(url.origin).web_url+'/-/commit/'+id,
        })));
      }
      if (url.pathname==='/2.0/repositories/yard-logistics/dispatch-board/commits') {
        const second = url.searchParams.has('cursor');
        const next = new URL(url);
        next.searchParams.set('cursor','remainder');
        const page = second ? [found] : hashes;
        return json(res,{pagelen:20,values:page.map(hash=>({...bb.commit,hash,
          links:{html:{href:bb.repository.links.html.href+'/commits/'+hash}},
          message:hash===found ? message : 'Изменён маршрут',
        })),...(!second && {next:next.href})});
      }
      return json(res,{},404);
    });
    const f = await issueFixture(t);
    const c = await connect(f,provider,remote.origin,{smartCommits:false});
    const original = provider==='gitlab' ? glPush(remote.origin) : bb.push;
    const provision = async (connection:VcsConnection) => {
      const first = hook(f,provider,connection.id,original);
      await response(await first.request,202);
      await settled(f,first.key);
      await map(f,connection,provider==='gitlab' ? '15' : bb.repository.uuid);
    };
    await provision(c);
    const issue = await create(f,'Догрузка обрезанного диапазона');
    const payload = provider==='gitlab'
      ? {...glPush(remote.origin,hashes.map(hash=>glCommit(remote.origin,hash,'Последний из push'))),before,after,total_commits_count:21}
      : {...bb.push,push:{changes:[{...bb.push.push.changes[0]!,truncated:true,forced:true,
        old:{...bb.ref,target:{...bb.commit,hash:before}},new:{...bb.ref,target:{...bb.commit,hash:after}},
        commits:hashes.map(hash=>({...bb.commit,hash,message:'Последний из push'})),
      }]}};
    const rangeCalls = () => remote.calls.filter(url=>url.pathname.endsWith('/commits'));
    await t.test('Provider range is fetched, linked and paginated in the background',async () => {
      const delivery = hook(f,provider,c.id,payload);
      await response(await delivery.request,202);
      assert.equal((await settled(f,delivery.key)).error,null);
      const dev = await panel(f,issue);
      assert.ok(dev.commits.items.some(item=>item.sha===found));
      const [range] = rangeCalls();
      assert.ok(range);
      assert.equal(rangeCalls().length,2);
      if (provider==='gitlab') assert.equal(range.searchParams.get('ref_name'),before+'..'+after);
      else {
        assert.equal(range.searchParams.get('exclude'),before);
        assert.equal(range.searchParams.get('include'),after);
        assert.ok(dev.branches.some(branch=>branch.name===bb.ref.name && branch.url===bb.ref.links.html.href));
      }
    });
    await t.test('A connection without a token processes the delivered commits and records the missing remainder',async () => {
      const noToken = await connect(f,provider,remote.origin,{smartCommits:false,apiToken:undefined});
      await provision(noToken);
      const requested = rangeCalls().length;
      const missing = hook(f,provider,noToken.id,payload);
      await response(await missing.request,202);
      assert.equal((await settled(f,missing.key)).error,'VCS_COMMITS_INCOMPLETE');
      assert.equal(rangeCalls().length,requested);
      const {rows:[row]} = await f.db.pool.query<{total:number}>(
        `SELECT count(*)::int AS total FROM vcs_items i JOIN vcs_repositories r ON r.id=i.repository_id
         WHERE r.connection_id=$1 AND i.kind='commit' AND i.external_id=$2`,[noToken.id,after],
      );
      assert.equal(row?.total,1);
    });
  });
}

for (const provider of ['gitlab','github','bitbucket'] as const) {
  test(`${provider} periodic requests reconcile one unchanged page and a manual run reads all history`, async t => {
    const stamp = '2025-10-28T10:00:00.000Z';
    const changedAt = '2025-10-28T10:10:00.000Z';
    const description = '### Обновление графика\nСклад принимает поставки по новой схеме.\n'.repeat(420);
    let changed = false;
    let nearLimit = 0;
    const pages = (url:URL,res:ServerResponse) => {
      const incremental = provider==='gitlab' ? url.searchParams.has('updated_after')
        : provider==='bitbucket' ? url.searchParams.has('q') : url.searchParams.get('sort')==='updated';
      const page = Number(url.searchParams.get('page') ?? '1');
      const next = new URL(url);
      next.searchParams.set('page',String(page+1));
      if (page<3 && (!incremental || provider==='github')) {
        if (provider==='gitlab') res.setHeader('x-next-page',String(page+1));
        if (provider==='github') res.setHeader('link','<'+next.href+'>; rel="next"');
      }
      if (provider==='gitlab') return json(res,incremental && !changed ? [] : [{
        iid:page,title:'SHIP-1 Проверка досинхронизации',description:null,state:incremental ? 'merged' : 'opened',
        updated_at:incremental ? changedAt : stamp,web_url:glRepo(url.origin).web_url+'/-/merge_requests/'+page,
      }]);
      if (provider==='github') {
        const item = {...gh.pull,id:page,updated_at:stamp};
        return json(res,incremental && changed && page===1
          ? [{...item,state:'closed',merged_at:changedAt,updated_at:changedAt},{...item,id:2}] : [item]);
      }
      const len = Number(url.searchParams.get('pagelen') ?? 100);
      // The provider honors pagelen and returns PR bodies alongside its nested metadata.
      const values = incremental
        ? changed ? [{...bb.pullRequest,state:'MERGED',updated_on:changedAt}] : []
        : Array.from({length:len},(_,i)=>({...bb.pullRequest,id:bb.pullRequest.id+(page-1)*len+i,updated_on:stamp,description}));
      nearLimit = Math.max(nearLimit,Buffer.byteLength(JSON.stringify({values})));
      return json(res,{values,...(page<3 && !incremental ? {next:next.href} : {})});
    };
    const remote = await local(t,(url,res) => {
      if (/\/(?:merge_requests|pulls|pullrequests)$/.test(url.pathname)) return pages(url,res);
      if (url.pathname==='/api/v4/projects') return json(res,[glRepo(url.origin)]);
      if (url.pathname==='/user/repos') return json(res,[gh.repository]);
      if (url.pathname==='/2.0/user/workspaces') return json(res,{values:[{workspace:{slug:'yard-logistics'}}]});
      if (url.pathname==='/2.0/repositories/yard-logistics') return json(res,{values:[bb.repository]});
      return json(res,provider==='bitbucket' ? {values:[]} : []);
    });
    const f = await issueFixture(t);
    const c = await connect(f,provider,remote.origin,{smartCommits:false});
    await job(f,c,'sync');
    await map(f,c,provider==='gitlab' ? '15' : provider==='github' ? String(gh.repository.id) : bb.repository.uuid);
    const requestPages = () => remote.calls.filter(url=>/\/(?:merge_requests|pulls|pullrequests)$/.test(url.pathname));
    for (const [mode,expected] of [['manual',3],['periodic',1],['manual',3],['updated',1]] as const) {
      const offset = requestPages().length;
      changed = mode==='updated';
      if (mode!=='manual') {
        await f.db.pool.query("UPDATE vcs_jobs SET next_at=clock_timestamp() WHERE connection_id=$1 AND kind='sync'",[c.id]);
        await until(async () => requestPages().length>offset || undefined,'Periodic PR reconciliation did not start');
      } else await response(await f.request(f.admin,admin+'/'+c.id+'/sync','POST'),202);
      await job(f,c,'sync');
      assert.equal(requestPages().length-offset,expected);
      const url = requestPages()[offset];
      if (provider==='bitbucket') assert.ok(Number(url?.searchParams.get('pagelen'))<=20);
      if (mode!=='manual') {
        const tag = provider==='gitlab' ? 'updated_after' : provider==='bitbucket' ? 'q' : 'sort';
        assert.equal(url?.searchParams.get(tag),provider==='gitlab' ? stamp : provider==='bitbucket' ? 'updated_on>'+stamp : 'updated');
        if (provider==='github') assert.equal(url?.searchParams.get('direction'),'desc');
      }
    }
    const merged = await f.db.pool.query("SELECT 1 FROM vcs_items WHERE kind='request' AND external_id=$1 AND status='merged'",
      [provider==='bitbucket' ? String(bb.pullRequest.id) : '1']);
    assert.equal(merged.rowCount,1);
    if (provider==='bitbucket') {
      assert.ok(nearLimit>900000 && nearLimit<1048576,'Fixture should approach the outbound response limit');
      t.diagnostic('Bitbucket PR response bytes: '+nearLimit);
    }
  });
}

test('A first scheduled PR reconciliation uses a time filter before any manual full scan',async t => {
  const remote = await local(t,(url,res) => {
    if (url.pathname==='/api/v4/projects') return json(res,[glRepo(url.origin)]);
    if (url.pathname.endsWith('/merge_requests') && !url.searchParams.has('updated_after')) {
      const page = Number(url.searchParams.get('page') ?? '1');
      if (page===1) res.setHeader('x-next-page','2');
      return json(res,[{iid:page,title:'Исторический merge request',state:'closed',
        updated_at:'2024-06-01T08:00:00Z',web_url:glRepo(url.origin).web_url+'/-/merge_requests/'+page}]);
    }
    return json(res,[]);
  });
  const f = await issueFixture(t);
  const c = await connect(f,'gitlab',remote.origin,{smartCommits:false});
  await job(f,c,'sync');
  await map(f,c,'15');
  const requestPages = () => remote.calls.filter(url=>url.pathname.endsWith('/merge_requests'));
  await f.db.pool.query("UPDATE vcs_jobs SET next_at=clock_timestamp() WHERE connection_id=$1 AND kind='sync'",[c.id]);
  await until(async () => requestPages()[0],'Initial scheduled reconciliation did not run');
  await job(f,c,'sync');
  assert.equal(requestPages().length,1);
  assert.ok(requestPages()[0]?.searchParams.get('updated_after'));
});
