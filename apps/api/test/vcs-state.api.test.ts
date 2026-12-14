import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { Issue, IssueComment, Page, VcsConnection, VcsDevelopment, VcsRepositorySummary, WorkflowScheme, Worklog } from '@taskcup/shared';
import { SchedulerLeadership } from '../src/core/scheduler-leadership';
import { VcsJobs } from '../src/modules/vcs/jobs';
import { issueFixture, rejected, response } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const webhookSecret = 'gitlab-local-hook-secret';
const apiToken = 'gitlab-local-api-token';
const actorEmail = 'proof-of-email@example.test';
const gitlabPushDocs = 'https://docs.gitlab.com/user/project/integrations/webhook_events/#push-events';
const endpoint = '/vcs/connections';
const path = 'courier/dispatch';
const repository = (url:string) => {
  const mirror = url.endsWith('/mirror');
  const namespace = mirror ? path + '-mirror' : path;
  return {id:mirror ? 16 : 15,name:mirror ? 'Зеркало маршрутов доставки' : 'Маршруты доставки',
    path_with_namespace:namespace,web_url:url + '/' + namespace};
};
const activeBranch = 'SHIP-1-отгрузка';
const repoPage = (connection:string) => endpoint + '/' + connection + '/repositories';

async function until<T>(probe:()=>Promise<T | undefined>, message:string, waitMs = 8000) {
  const deadline = Date.now()+waitMs;
  do {
    const outcome = await probe();
    if (outcome!==undefined) return outcome;
    await delay(50);
  } while (Date.now()<deadline);
  assert.fail(message);
}

async function fakeGitLab(t:TestContext) {
  const old = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1/32';
  t.after(() => {
    if (old===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = old;
  });
  let down = true;
  let throttledProfiles = false;
  const remoteCalls: number[] = [];
  const checks: string[] = [];
  let gate: {path:string;started:()=>void;released:Promise<void>} | undefined;
  const server = createServer(async (req,res) => {
    const base = 'http://' + req.headers.host;
    const url = new URL(req.url ?? '/',base);
    const json = (data:unknown,status=200,headers:Record<string,string>={}) =>
      res.writeHead(status,{'content-type':'application/json',...headers}).end(JSON.stringify(data));
    if (req.headers['private-token']!==apiToken) { json({},401); return; }
    const prefix = '/' + url.pathname.split('/')[1];
    if (prefix==='/down') {
      remoteCalls.push(Date.now());
      if (remoteCalls.length===1) { json({},503); return; }
      if (down) { json({},429,{'retry-after':'3','x-ratelimit-remaining':'0'}); return; }
    }
    if (prefix==='/limited') { json({},429,{'retry-after':'30','x-ratelimit-remaining':'0'}); return; }
    const repo = repository(base+prefix);
    const projectPath = '/api/v4/projects/' + repo.id;
    const apiPath = url.pathname.slice(prefix.length);
    if (throttledProfiles && apiPath==='/api/v4/users/4') { json({},429,{'retry-after':'30'}); return; }
    if (gate?.path===apiPath) {
      gate.started();
      await gate.released;
    }
    switch (apiPath) {
      case '/api/v4/user': checks.push(prefix); json({id:4,username:'carrier'}); break;
      case '/api/v4/users/4':
        json({id:4,state:'active',bot:false,public_email:actorEmail,username:'carrier'}); break;
      case '/api/v4/projects': json([repo]); break;
      case projectPath: json(repo); break;
      case projectPath + '/repository/branches':
        json([{name:activeBranch,web_url:repo.web_url+'/-/tree/'+encodeURIComponent(activeBranch)}]); break;
      case projectPath + '/merge_requests': json([]); break;
      default: json({},404);
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise<void>((resolve,reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const origin = 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
  function pause(path:string) {
    let start!:()=>void, release!:()=>void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    gate = {path,started:start,released};
    return {started,release};
  }
  return {
    origin,remoteCalls,checks,
    recover() { down = false; },
    throttleProfiles() { throttledProfiles = true; },
    pauseVerification: () => pause('/api/v4/users/4'),
    pauseCheck: () => pause('/api/v4/user'),
  };
}

async function connect(f:Fixture, baseUrl:string, name:string, smartCommits = false) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  return response<VcsConnection>(await f.request(f.admin,endpoint,'POST',{
    provider:'gitlab',name,baseUrl,webhookSecret,apiToken,smartCommits,
  }),201);
}

async function job(f:Fixture,id:string, kind:'check'|'sync',status:string,error?:string) {
  let last:unknown;
  try {
    return await until(async () => {
      const row = await response<VcsConnection>(await f.request(f.admin,endpoint+'/'+id),200);
      last = row.jobs.find(item => item.kind===kind);
      return row.jobs.find(item => item.kind===kind && item.status===status && (error===undefined || item.error===error));
    },`Git ${kind} did not become ${status}`);
  } catch (failure) {
    assert.fail(`${(failure as Error).message} ${error ?? ''}; last ${kind}: ${JSON.stringify(last)}`);
  }
}

async function configureRepository(f:Fixture, connection:string) {
  const repo = await until(async () => {
    const page = await response<Page<VcsRepositorySummary>>(await f.request(f.admin,repoPage(connection)),200);
    return page.items[0];
  },'GitLab discovery did not populate the repository');
  assert.deepEqual(repo.projectIds,[]);
  return response<VcsRepositorySummary>(await f.request(f.admin,repoPage(connection)+'/'+repo.id+'/projects','PUT',{
    projectIds:[f.main.id],
  }),200);
}

type Commit = {sha:string;message:string;email:string};
function payload(url:string, ref:string, commits:Commit[]) {
  const repo = repository(url);
  return {
    object_kind:'push',event_name:'push',ref:'refs/heads/'+ref,
    before:'0'.repeat(40),after:commits[0]?.sha ?? 'a'.repeat(40),
    user_id:4,user_name:'Менеджер Заявок',user_username:'carrier',user_email:actorEmail,
    project_id:repo.id,project:repo,
    commits:commits.map(commit => ({
      id:commit.sha,message:commit.message,timestamp:'2026-07-12T09:10:11+03:00',
      url:repo.web_url+'/-/commit/'+commit.sha,author:{name:'Менеджер Заявок',email:commit.email},
    })),total_commits_count:commits.length,
  };
}

function push(f:Fixture,id:string,delivery:string,body:unknown) {
  return fetch(f.base+'/vcs/hooks/'+id,{method:'POST',headers:{
    'content-type':'application/json','x-gitlab-event':'Push Hook','x-gitlab-event-uuid':delivery,
    'x-gitlab-token':webhookSecret,
  },body:JSON.stringify(body)});
}

async function drained(f:Fixture,id:string,error:string | null = null) {
  await until(async () => {
    const {rows:[row]} = await f.db.pool.query<{status:string;pending:boolean;error:string|null}>(
      `SELECT d.status,d.error,EXISTS(SELECT 1 FROM vcs_smart_work w WHERE w.delivery_id=d.id) AS pending
       FROM vcs_deliveries d WHERE delivery_key=$1`,[id],
    );
    assert.notEqual(row?.status,'failed',row?.error ?? undefined);
    if (row?.status==='processed' && !row.pending) { assert.equal(row.error,error); return true; }
  },'Git event and its commit message commands did not finish');
}

test('the same Git scheduler node reacquires a new generation without refunding exhausted attempts', async t => {
  const oldTtl = process.env.TASKCUP_SCHEDULER_LEASE_MS;
  process.env.TASKCUP_SCHEDULER_LEASE_MS = '3000';
  t.after(() => {
    if (oldTtl === undefined) delete process.env.TASKCUP_SCHEDULER_LEASE_MS;
    else process.env.TASKCUP_SCHEDULER_LEASE_MS = oldTtl;
  });
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  const connection = await connect(f,remote.origin+'/ready','Повтор синхронизации склада',true);
  await job(f,connection.id,'sync','completed');
  const repo = await configureRepository(f,connection.id);
  await response(await f.request(f.admin,endpoint+'/'+connection.id+'/check','POST'),202);
  await job(f,connection.id,'check','completed');
  const checks = remote.checks.length;
  const delivery = randomUUID();
  const before = await f.db.transaction(async ({client}) => {
    await client.query(`UPDATE vcs_jobs SET status='running',lease=gen_random_uuid(),attempts=5,
      next_at=clock_timestamp()+interval '2 minutes' WHERE connection_id=$1 AND kind='check'`,[connection.id]);
    await client.query(`WITH received AS (
      INSERT INTO vcs_deliveries(connection_id,delivery_key,status,processed_at)
      VALUES ($1,$2,'processed',clock_timestamp()) RETURNING id,connection_id,credential_version
    ) INSERT INTO vcs_smart_work(delivery_id,repository_id,connection_id,credential_version,payload,lease,available_at,attempts)
    SELECT id,$3,connection_id,credential_version,'{"format":2,"commits":[]}',gen_random_uuid(),
      clock_timestamp()+interval '2 minutes',5 FROM received`,[connection.id,delivery,repo.id]);
    const {rows:[owner]} = await client.query<{node_id:string;generation:string}>(`UPDATE scheduler_leases
      SET expires_at=clock_timestamp() WHERE name='vcs.jobs' RETURNING node_id,generation`);
    assert.ok(owner);
    return owner;
  });
  const after = await until(async () => {
    const {rows:[owner]} = await f.db.pool.query<{node_id:string;generation:string}>(`SELECT node_id,generation
      FROM scheduler_leases WHERE name='vcs.jobs' AND expires_at>clock_timestamp()`);
    return owner?.generation !== before.generation ? owner : undefined;
  },'Git worker did not reacquire its scheduler lease');
  assert.deepEqual(after,{node_id:before.node_id,generation:String(BigInt(before.generation)+1n)});
  await drained(f,delivery,'VCS_SMART_FAILED');
  const state = await until(async () => {
    const {rows:[row]} = await f.db.pool.query(`SELECT status,attempts,error FROM vcs_jobs
      WHERE connection_id=$1 AND kind='check'`,[connection.id]);
    if (row?.status==='failed' || row?.status==='completed') return row;
  },'Interrupted Git check did not settle');
  assert.deepEqual(state,{status:'failed',attempts:5,error:'VCS_INTERRUPTED'});
  assert.equal(remote.checks.length,checks,'an exhausted Git check made another provider call');

  await response(await f.request(f.admin,endpoint+'/'+connection.id+'/check','POST'),202);
  await job(f,connection.id,'check','completed');
  const {rows:[retried]} = await f.db.pool.query(`SELECT attempts FROM vcs_jobs
    WHERE connection_id=$1 AND kind='check'`,[connection.id]);
  assert.deepEqual(retried,{attempts:1});
  assert.equal(remote.checks.length,checks+1);
});

for (const superseded of [false,true]) {
  test(superseded
    ? 'rolling Git shutdown cannot refund a commit message command attempt from a superseded generation'
    : 'rolling Git shutdown refunds the in-flight commit message command attempt while it owns the scheduler lease', async t => {
    const remote = await fakeGitLab(t);
    const f = await issueFixture(t);
    const connection = await connect(f,remote.origin+'/ready','Команды в коммитах во время обновления',true);
    await job(f,connection.id,'sync','completed');
    await configureRepository(f,connection.id);
    const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка накладной при обновлении'}),201);
    const delivery = randomUUID();
    const pending = remote.pauseVerification();
    const readAttempt = async () => (await f.db.pool.query<{attempts:number;lease:string|null;ready:boolean}>(
      `SELECT w.attempts,w.lease,w.available_at<=clock_timestamp() AS ready
       FROM vcs_smart_work w JOIN vcs_deliveries d ON d.id=w.delivery_id WHERE d.delivery_key=$1`,[delivery],
    )).rows[0];
    let stopping:Promise<void>|undefined;
    let claimed:Awaited<ReturnType<typeof readAttempt>>;
    try {
      await response(await push(f,connection.id,delivery,{...payload(connection.baseUrl,issue.key+'-отгрузка',[
        {sha:'7'.repeat(40),email:actorEmail,message:`${issue.key} #comment Накладная проверена`},
      ]),user_email:null}),202);
      await Promise.race([pending.started,delay(5000,undefined,{ref:false}).then(() => assert.fail('Git did not start checking the commit author'))]);
      claimed = await readAttempt();
      assert.equal(claimed?.attempts,1);
      assert.ok(claimed?.lease);
      if (superseded)
        await f.db.pool.query(`UPDATE scheduler_leases SET generation=generation+1,node_id=$1
          WHERE name='vcs.jobs'`,[randomUUID()]);
      stopping = f.app.get(VcsJobs).onModuleDestroy();
    } finally {
      pending.release();
      await stopping;
    }
    assert.deepEqual(await readAttempt(),superseded ? claimed : {attempts:0,lease:null,ready:true});
  });
}

test('a Git check reports interruption when local leadership is lost before its database lease expires', async t => {
  const oldTtl = process.env.TASKCUP_SCHEDULER_LEASE_MS;
  process.env.TASKCUP_SCHEDULER_LEASE_MS = '3000';
  t.after(() => {
    if (oldTtl===undefined) delete process.env.TASKCUP_SCHEDULER_LEASE_MS;
    else process.env.TASKCUP_SCHEDULER_LEASE_MS = oldTtl;
  });
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  const connection = await connect(f,remote.origin+'/ready','Проверка Git при сбое продления');
  await job(f,connection.id,'sync','completed');
  const pending = remote.pauseCheck();
  try {
    await response(await f.request(f.admin,endpoint+'/'+connection.id+'/check','POST'),202);
    await Promise.race([pending.started,delay(5000,undefined,{ref:false}).then(() => assert.fail('Git did not start checking the connection'))]);
    const leader = f.app.get(SchedulerLeadership);
    const localSignal = await leader.tryRun('vcs.jobs',new AbortController().signal,async signal => signal);
    assert.ok(localSignal && !localSignal.aborted);
    const lost = once(localSignal,'abort');
    await f.db.transaction(async ({client}) => {
      // Suppress renewals from the leader while leaving its persisted lease and worker connections healthy.
      await client.query(`CREATE FUNCTION refuse_git_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF current_setting('application_name')='taskcup-schedulers' THEN RETURN NULL; END IF;
          RETURN NEW;
        END $$`);
      await client.query(`CREATE TRIGGER refuse_git_renewal BEFORE UPDATE OF expires_at ON scheduler_leases
        FOR EACH ROW WHEN (OLD.name='vcs.jobs') EXECUTE FUNCTION refuse_git_renewal()`);
      await client.query(`UPDATE scheduler_leases SET expires_at=clock_timestamp()+interval '1 minute'
        WHERE name='vcs.jobs'`);
    });
    await Promise.race([lost,delay(5000,undefined,{ref:false}).then(() => assert.fail('Git did not lose its local scheduler lease'))]);
    const {rows:[lease]} = await f.db.pool.query(`SELECT expires_at>clock_timestamp() AS valid
      FROM scheduler_leases WHERE name='vcs.jobs'`);
    assert.deepEqual(lease,{valid:true});
  } finally {
    pending.release();
  }
  await job(f,connection.id,'check','retrying','VCS_INTERRUPTED');
});

test('Git retries and provider pauses follow the database clock when the node clock lags behind it', async t => {
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  const smart = await connect(f,remote.origin+'/ready','Команды в коммитах на узле с отстающими часами',true);
  await job(f,smart.id,'sync','completed');
  await configureRepository(f,smart.id);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка пломб на отстающем узле'}),201);
  const databaseClock = Date.now.bind(Date);
  t.mock.method(Date,'now',() => databaseClock()-10*60_000);
  const seconds = (sql:string, id:string) => until(async () => {
    const {rows:[row]} = await f.db.pool.query<{wait:number}>(sql,[id]);
    return row ? Number(row.wait) : undefined;
  },'Git did not schedule the retry');
  const inRetryAfter = (wait:number, what:string) => assert.ok(wait>20 && wait<=31,what+' waits '+wait+' s instead of Retry-After');

  const limited = await connect(f,remote.origin+'/limited','GitLab с исчерпанным лимитом');
  await job(f,limited.id,'sync','retrying','VCS_RATE_LIMIT');
  inRetryAfter(await seconds(`SELECT extract(epoch FROM next_at-clock_timestamp()) AS wait FROM vcs_jobs
    WHERE connection_id=$1 AND kind='sync' AND status='retrying'`,limited.id),'Git sync');
  inRetryAfter(await seconds(`SELECT extract(epoch FROM until_at-clock_timestamp()) AS wait FROM vcs_provider_backoff
    WHERE connection_id=$1`,limited.id),'Provider pause');

  remote.throttleProfiles();
  const delivery = randomUUID();
  await response(await push(f,smart.id,delivery,{
    ...payload(smart.baseUrl,issue.key+'-часы',[{sha:'f'.repeat(40),email:actorEmail,message:issue.key+' #comment Сверка пломб'}]),user_email:'',
  }),202);
  inRetryAfter(await seconds(`SELECT extract(epoch FROM w.available_at-clock_timestamp()) AS wait
    FROM vcs_smart_work w JOIN vcs_deliveries d ON d.id=w.delivery_id
    WHERE d.delivery_key=$1 AND w.lease IS NULL AND w.attempts>0`,delivery),'Commit message command');
});

test('Rate-limited reconciliation waits without blocking another connection; late issues link and links survive a project move', async t => {
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  const down = await connect(f,remote.origin+'/down','Региональный GitLab');
  const ready = await connect(f,remote.origin+'/ready','Складской GitLab');

  await job(f,down.id,'sync','retrying','VCS_REMOTE');
  await job(f,ready.id,'sync','completed');
  await job(f,down.id,'sync','retrying','VCS_RATE_LIMIT');
  await response(await f.request(f.admin,endpoint+'/'+down.id+'/check','POST'),202);
  await response(await f.request(f.admin,endpoint+'/'+ready.id+'/check','POST'),202);
  await job(f,ready.id,'check','completed');
  assert.equal(remote.remoteCalls.length,2,'rate limit applies across jobs on one connection');
  remote.recover();

  const repo = await configureRepository(f,ready.id);
  const delivery = randomUUID(), sha = 'c'.repeat(40);
  await response(await push(f,ready.id,delivery,payload(ready.baseUrl,activeBranch,[{
    sha,message:'SHIP-1 Подготовить отгрузку',email:actorEmail,
  }])),202);
  await drained(f,delivery);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Доставка до закрытия склада'}),201);
  const links = () => f.db.pool.query<{issue_id:string;kind:string}>(
    `SELECT l.issue_id,l.kind FROM vcs_issue_links l JOIN vcs_items i ON i.id=l.item_id
     WHERE i.repository_id=$1 ORDER BY l.kind`,[repo.id],
  );
  assert.deepEqual((await links()).rows,[]);
  await response(await f.request(f.admin,endpoint+'/'+ready.id+'/sync','POST'),202);
  await job(f,ready.id,'sync','completed');
  const expected = [{issue_id:issue.id,kind:'branch'},{issue_id:issue.id,kind:'commit'}];
  assert.deepEqual((await links()).rows,expected);

  const destination = await f.project('PORT');
  // A project move keeps the issue ID while replacing its project-local type and status.
  await f.db.pool.query(
    `UPDATE issues SET project_id=$2, number=17,
       type_id=(SELECT id FROM issue_types WHERE project_id=$2 AND is_default),
       status_id=(SELECT id FROM issue_statuses WHERE project_id=$2 AND is_default)
       WHERE id=$1`,[issue.id,destination.id],
  );
  assert.deepEqual((await links()).rows,expected);
  const moved = await response<Issue>(await f.request(f.admin,'/issues/PORT-17'),200);
  assert.equal(moved.id,issue.id);
  await f.db.pool.query('INSERT INTO issue_ops_key_aliases(project_id,number,issue_id) VALUES($1,$2,$3)',
    [f.main.id,issue.number,issue.id]);
  const aliasDelivery = randomUUID(), aliasSha = 'd'.repeat(40);
  await response(await push(f,ready.id,aliasDelivery,payload(ready.baseUrl,activeBranch,[{
    sha:aliasSha,message:'SHIP-1 Сверить реквизиты после переноса',email:actorEmail,
  }])),202);
  await drained(f,aliasDelivery);
  const panel = await response<VcsDevelopment>(await f.request(f.admin,'/issues/PORT-17/development'),200);
  assert.deepEqual(panel.commits.items.map(item=>item.sha).sort(),[sha,aliasSha]);
  await job(f,down.id,'sync','completed');
  assert.ok(remote.remoteCalls[2]! - remote.remoteCalls[1]!>=2900,'the provider was retried before Retry-After');
});

test(`Commit message commands use the verified pusher once per commit, enforce permissions and require manual screen fields (${gitlabPushDocs})`, async t => {
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET email=$2,password_hash='fixture-active-account' WHERE id=$1",[f.member.id,actorEmail]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[f.member.id,actorEmail]);
  const connection = await connect(f,remote.origin+'/ready','Команды в коммитах склада',true);
  await job(f,connection.id,'sync','completed');
  await configureRepository(f,connection.id);
  const {rows:[row]} = await f.db.pool.query<{live:WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1',[f.main.id],
  );
  const scheme = row!.live;
  const working = scheme.statuses.find(status => status.category==='in_progress')!;
  const done = scheme.statuses.find(status => status.category==='done')!;
  for (const edge of scheme.workflows[0]!.transitions) {
    if (edge.to===working.id) edge.name = 'Начать обработку';
    if (edge.to===done.id) {
      edge.name = 'Закрыть поставку';
      edge.screenFields = ['description'];
      edge.requiredFields = ['description'];
    }
  }
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1',[f.main.id,scheme]);
  const create = (title:string) => f.request(f.member,f.list,'POST',{title,description:'Уже заполнено на задаче',extensions:{originalEstimate:'2w'}});
  const first = await response<Issue>(await create('Тест смешанной отгрузки'),201);
  const second = await response<Issue>(await create('Поставка требует экран перехода'),201);
  const third = await response<Issue>(await create('Поставка с выключенной учётной записью'),201);
  await response(await f.request(f.member, '/profile', 'PATCH', {
    name: 'Ведущий Карандашей', language: 'de', theme: 'system',
  }), 200);
  const untrusted = 'Не авторизовано';
  const worklogs = async (issue:Issue) => (await response<Page<Worklog>>(
    await f.request(f.admin,'/issues/'+issue.key+'/worklogs'),200)).items;
  const settings = await response<Record<string,unknown>>(await f.request(f.admin,'/worklog/settings'),200);
  await response(await f.request(f.admin,'/worklog/settings','PUT',{...settings,hoursPerDay:7.5,daysPerWeek:4.5}),200);
  const body = payload(connection.baseUrl,first.key+'-batch',[
    {sha:'1'.repeat(40),email:actorEmail,message:`${first.key} #comment Сверили груз с накладной\n${first.key} #in-bearbeitung\n${first.key} #time 1w 2d 4.5h 30m Сверка штрихкодов`},
    {sha:'2'.repeat(40),email:'other-person@example.test',message:`${first.key} #time 6h ${untrusted} #comment ${untrusted}`},
    {sha:'3'.repeat(40),email:actorEmail,message:`${second.key} #закрыть-поставку`},
  ]);
  const delivery = randomUUID();
  await response(await push(f,connection.id,delivery,body),202);
  await rejected(await push(f,connection.id,delivery,body),409,'VCS_DUPLICATE');
  await drained(f,delivery);
  const secondDelivery = randomUUID();
  await response(await push(f,connection.id,secondDelivery,{...body,ref:'refs/heads/'+first.key+'-rebase'}),202);
  await drained(f,secondDelivery);

  const read = (issue:Issue) => f.request(f.admin,'/issues/'+issue.key);
  const comments = async (issue:Issue) => response<Page<IssueComment>>(await f.request(f.admin,'/issues/'+issue.key+'/comments'),200);
  const tracked = await response<Issue>(await read(first),200);
  assert.equal(tracked.statusId,working.id);
  assert.equal(tracked.extensions?.remainingEstimate,94500);
  assert.deepEqual((await worklogs(first)).map(row=>[row.author.id,row.seconds,row.comment,row.startedAt]),[
    [f.member.id,193500,'Сверка штрихкодов','2026-07-12T06:10:11.000Z'],
  ]);
  assert.equal((await response<Issue>(await read(second),200)).statusId,second.statusId);
  const firstComments = (await comments(first)).items;
  assert.deepEqual(firstComments.map(comment => [comment.authorId,comment.body]),[[f.member.id,'Сверили груз с накладной']]);
  const notes = (await comments(second)).items;
  assert.equal(notes.length,1);
  assert.equal(notes[0]?.authorId,f.member.id);
  assert.match(notes[0]?.body ?? '',/„закрыть-поставку“.{0,180}Pflichtfelder/u);

  const pending = remote.pauseVerification();
  const thirdDelivery = randomUUID();
  try {
    await response(await push(f,connection.id,thirdDelivery,{...payload(connection.baseUrl,third.key+'-batch',[
      {sha:'4'.repeat(40),email:actorEmail,message:`${third.key} #time 1h Учётная запись уже выключена #comment Учётная запись уже выключена`},
    ]),user_email:null}),202);
    await Promise.race([pending.started,delay(5000).then(() => assert.fail('Pusher identity was not requested'))]);
    await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  } finally {
    pending.release();
  }
  await drained(f,thirdDelivery);
  assert.deepEqual((await comments(third)).items,[]);
  assert.deepEqual(await worklogs(third),[]);

  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1',[f.member.id]);
  const rotating = remote.pauseVerification();
  const staleCredential = randomUUID();
  try {
    await response(await push(f,connection.id,staleCredential,{...payload(connection.baseUrl,third.key+'-batch',[
      {sha:'6'.repeat(40),email:actorEmail,message:`${third.key} #time 2h Токен сменили при проверке автора`},
    ]),user_email:null}),202);
    await Promise.race([rotating.started,delay(5000).then(() => assert.fail('Pusher identity was not requested'))]);
    await response(await f.request(f.admin,endpoint+'/'+connection.id,'PATCH',{apiToken:'gitlab-local-rotated-token'}),200);
  } finally {
    rotating.release();
  }
  await drained(f,staleCredential);
  assert.deepEqual(await worklogs(third),[]);

  await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",[f.main.id,f.member.id]);
  const denied = randomUUID();
  await response(await push(f,connection.id,denied,payload(connection.baseUrl,third.key+'-batch',[
    {sha:'5'.repeat(40),email:actorEmail,message:`${third.key} #comment Попытка читателя
${third.key} #time 30m #начать-обработку`},
  ])),202);
  await drained(f,denied);
  assert.deepEqual((await comments(third)).items,[]);
  assert.equal((await response<Issue>(await read(third),200)).statusId,third.statusId);
  assert.deepEqual(await worklogs(third),[]);
});

test('Commit message commands run only for an author address confirmed through Taskcup mail and stop when the address changes', async t => {
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET email=$2,password_hash='fixture-active-account' WHERE id=$1",[f.member.id,actorEmail]);
  const connection = await connect(f,remote.origin+'/ready','Подтверждённые авторы склада',true);
  await job(f,connection.id,'sync','completed');
  await configureRepository(f,connection.id);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка адресов авторов коммитов'}),201);
  const comments = async () => (await response<Page<IssueComment>>(
    await f.request(f.admin,'/issues/'+issue.key+'/comments'),200)).items.map(comment => [comment.authorId,comment.body]);
  const send = async (sha:string, email:string, text:string) => {
    const delivery = randomUUID();
    await response(await push(f,connection.id,delivery,{
      ...payload(connection.baseUrl,issue.key+'-адреса',[{sha,email,message:`${issue.key} #comment ${text}`}]),user_email:email,
    }),202);
    await drained(f,delivery);
  };
  const verify = (email:string) => f.db.pool.query(
    'INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email',[f.member.id,email]);

  await send('a'.repeat(40),actorEmail,'Адрес автора ещё не подтверждён');
  assert.deepEqual(await comments(),[]);

  await verify(actorEmail);
  await send('b'.repeat(40),actorEmail,'Адрес подтверждён в профиле');
  const confirmed = [[f.member.id,'Адрес подтверждён в профиле']];
  assert.deepEqual(await comments(),confirmed);

  const changed = 'novyi-adres.kladovshchika@example.test';
  await f.db.pool.query('UPDATE users SET email=$2 WHERE id=$1',[f.member.id,changed]);
  await send('c'.repeat(40),changed,'Новый адрес без подтверждения');
  await send('d'.repeat(40),actorEmail,'Старый адрес после смены');
  assert.deepEqual(await comments(),confirmed);

  await verify(changed);
  await f.db.pool.query("UPDATE mail_verified_addresses SET email='prezhnii-adres@example.test' WHERE user_id=$1",[f.member.id]);
  await send('e'.repeat(40),changed,'Подтверждение относится к другому адресу');
  assert.deepEqual(await comments(),confirmed);
});

test(`Time commands preserve queued v2 slots and do not replay completed commands after reclaim (${gitlabPushDocs})`, async t => {
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET email=$2,password_hash='fixture-active-account' WHERE id=$1",[f.member.id,actorEmail]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[f.member.id,actorEmail]);
  const connection = await connect(f,remote.origin+'/ready','Склад после обновления',true);
  await job(f,connection.id,'sync','completed');
  const repo = await configureRepository(f,connection.id);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Исправить расхождение по весу'}),201);
  const migratedDelivery = randomUUID();
  const hash = '7'.repeat(40);
  const message = 'Сверили вес после упаковки';
  const worklogPath = '/issues/'+issue.key+'/worklogs';
  const worklogs = async () => (await response<Page<Worklog>>(await f.request(f.admin,worklogPath),200)).items;
  const {rows:[queued]} = await f.db.pool.query<{id:string}>(
    `INSERT INTO vcs_deliveries(connection_id,delivery_key,status,processed_at,credential_version)
      SELECT id,$2,'processed',clock_timestamp(),credential_version FROM vcs_connections WHERE id=$1 RETURNING id`,
    [connection.id,migratedDelivery],
  );
  await f.db.pool.query(
    `INSERT INTO vcs_smart_work(delivery_id,repository_id,connection_id,credential_version,payload,lease,available_at,attempts)
      SELECT id,$2,connection_id,credential_version,$3,gen_random_uuid(),clock_timestamp()-interval '1 second',1
      FROM vcs_deliveries WHERE id=$1`,
    [queued!.id,repo.id,JSON.stringify({
      format:2,pusher:{id:'4',login:'carrier',email:actorEmail},
      commits:[{sha:hash,email:actorEmail,commands:[{kind:'comment',key:issue.key,value:message}],ignoredTime:true}],
    })],
  );
  await drained(f,migratedDelivery,'VCS_SMART_TIME_UNSUPPORTED');
  assert.deepEqual(await worklogs(),[]);

  const fresh = () => payload(connection.baseUrl,issue.key+'-возврат',[
    {sha:hash,email:actorEmail,message:`${issue.key} #time 15m Проверили вес #comment ${message} #time 10m Перепроверили упаковку`},
  ]);
  for (let i = 0; i<2; i++) {
    const delivery = randomUUID();
    await response(await push(f,connection.id,delivery,fresh()),202);
    await drained(f,delivery);
  }
  const comments = await response<Page<IssueComment>>(await f.request(f.admin,'/issues/'+issue.key+'/comments'),200);
  assert.deepEqual(comments.items.map(item=>item.body),[message]);
  assert.deepEqual((await worklogs()).map(item=>[item.seconds,item.comment]).sort(),[
    [600,'Перепроверили упаковку'],[900,'Проверили вес'],
  ]);

  const disabled = {enabled:false,hoursPerDay:8,daysPerWeek:5,format:'pretty',defaultUnit:'minute'};
  await response(await f.request(f.admin,'/worklog/settings','PUT',disabled),200);
  const bad = randomUUID();
  await response(await push(f,connection.id,bad,payload(connection.baseUrl,issue.key+'-возврат',[
    {sha:'8'.repeat(40),email:actorEmail,message:`${issue.key} #time 1h Учёт времени выключен #comment Запись доставки сохранена`},
    {sha:'9'.repeat(40),email:actorEmail,message:`${issue.key} #time неделя`},
  ])),202);
  await drained(f,bad);
  assert.equal((await worklogs()).length,2);
  assert.ok((await response<Page<IssueComment>>(await f.request(f.admin,'/issues/'+issue.key+'/comments'),200)).items
    .some(item=>item.body==='Запись доставки сохранена'));
});

test(`Time tracking deduplicates a commit delivered by two repositories without conflating its issues or distinct commits (${gitlabPushDocs})`, async t => {
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET email=$2,password_hash='fixture-active-account' WHERE id=$1",[f.member.id,actorEmail]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[f.member.id,actorEmail]);
  const original = await connect(f,remote.origin+'/ready','Основной репозиторий склада',true);
  const mirror = await connect(f,remote.origin+'/mirror','Зеркало репозитория склада',true);
  await job(f,original.id,'sync','completed');
  await job(f,mirror.id,'sync','completed');
  const source = await configureRepository(f,original.id);
  await configureRepository(f,mirror.id);
  const create = async (title:string) => response<Issue>(await f.request(f.member,f.list,'POST',{
    title,extensions:{originalEstimate:'2h'},
  }),201);
  const weighing = await create('Уточнить вес партии перед отгрузкой');
  const dispatch = await create('Передать сверенные данные диспетчеру');
  const sha = '0123456789abcdef'.repeat(2)+'01234567';
  const message = `${weighing.key} #time 15m Сверка накладной #time 10m Контрольное взвешивание
${dispatch.key} #time 25m Передача отчёта диспетчеру`;
  const send = async (connection:VcsConnection, commit:Commit) => {
    const delivery = randomUUID();
    await response(await push(f,connection.id,delivery,payload(connection.baseUrl,weighing.key+'-вес',[commit])),202);
    await drained(f,delivery);
  };
  const entries = async (issue:Issue) => (await response<Page<Worklog>>(
    await f.request(f.member,'/issues/'+issue.key+'/worklogs'),200)).items.map(row=>[row.seconds,row.comment]).sort();
  await Promise.all([
    send(original,{sha,email:actorEmail,message}),
    send(mirror,{sha:sha.toUpperCase(),email:actorEmail,message}),
  ]);
  const expected = [[600,'Контрольное взвешивание'],[900,'Сверка накладной']];
  assert.deepEqual(await entries(weighing),expected);
  assert.deepEqual(await entries(dispatch),[[1500,'Передача отчёта диспетчеру']]);
  assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+weighing.key),200)).extensions?.remainingEstimate,5700);

  await send(mirror,{sha,email:actorEmail,message});
  assert.deepEqual(await entries(weighing),expected);
  await send(mirror,{sha:'b'.repeat(40),email:actorEmail,message:weighing.key+' #time 5m Согласование с водителем'});
  assert.deepEqual(await entries(weighing),[[300,'Согласование с водителем'],...expected]);

  const retry = {sha:'d'.repeat(40),email:actorEmail,message:dispatch.key+' #time 10m Исправили номер рейса'};
  const legacy = {sha:'e'.repeat(40),email:actorEmail,message:dispatch.key+' #time 5m Сверка архива'};
  const settings = await response<Record<string,unknown>>(await f.request(f.admin,'/worklog/settings'),200);
  await response(await f.request(f.admin,'/worklog/settings','PUT',{...settings,enabled:false}),200);
  await send(original,retry);
  await send(original,legacy);
  assert.deepEqual(await entries(dispatch),[[1500,'Передача отчёта диспетчеру']]);
  await response(await f.request(f.admin,'/worklog/settings','PUT',settings),200);

  await response(await f.request(f.member,'/issues/'+dispatch.key+'/worklogs','POST',{
    seconds:300,comment:'Сверка архива',startedAt:'2026-07-12T06:10:11Z',
  }),201);
  await f.db.pool.query('INSERT INTO vcs_smart_actions(repository_id,sha,command_index) VALUES($1,$2,-21)',[source.id,legacy.sha]);
  await send(mirror,legacy);
  await send(mirror,retry);
  assert.deepEqual(await entries(dispatch),[
    [1500,'Передача отчёта диспетчеру'],[300,'Сверка архива'],[600,'Исправили номер рейса'],
  ]);
});

test(`Commands in signed GitLab pushes cannot use hidden transitions (${gitlabPushDocs})`, async t => {
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET email=$2,password_hash='fixture-active-account' WHERE id=$1", [f.member.id, actorEmail]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)', [f.member.id, actorEmail]);
  const connection = await connect(f, remote.origin + '/ready', 'Маршрут склада', true);
  await job(f, connection.id, 'sync', 'completed');
  await configureRepository(f, connection.id);
  const {rows: [row]} = await f.db.pool.query<{live: WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id]);
  const working = row!.live.statuses.find(status => status.category === 'in_progress')!;
  const done = row!.live.statuses.find(status => status.category === 'done')!;
  for (const edge of row!.live.workflows[0]!.transitions) {
    if (edge.to === working.id) edge.name = 'Начать обработку';
    if (edge.to === done.id) {
      edge.name = 'Закрыть поставку';
      edge.conditions = [{kind: 'hidden'}];
    }
  }
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, row!.live]);
  const create = async (title: string) => response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  const hidden = await create('Закрытие по коммиту');
  const visible = await create('Обработка по коммиту');
  const delivery = randomUUID();
  await response(await push(f, connection.id, delivery, payload(connection.baseUrl, hidden.key + '-smart', [
    {sha: 'a'.repeat(40), email: actorEmail, message: hidden.key + ' #закрыть-поставку'},
    {sha: 'b'.repeat(40), email: actorEmail, message: visible.key + ' #начать-обработку'},
  ])), 202);
  await drained(f, delivery);
  const status = async (issue: Issue) => (await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200)).statusId;
  assert.equal(await status(hidden), hidden.statusId);
  assert.equal(await status(visible), working.id);
});

test(`A GitLab push links a commit and runs its command using a previous project key (${gitlabPushDocs})`, async t => {
  const remote = await fakeGitLab(t);
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET email=$2,password_hash='fixture-active-account' WHERE id=$1",[f.member.id,actorEmail]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[f.member.id,actorEmail]);
  const connection = await connect(f,remote.origin+'/ready','История ключей',true);
  await job(f,connection.id,'sync','completed');
  await configureRepository(f,connection.id);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка температурных датчиков'}),201);
  await response(await f.request(f.admin,'/projects/'+f.main.id,'PATCH',{key:'CARGO'}),200);
  const delivery = randomUUID();
  const sha = '9'.repeat(40);
  const text = 'Проверили журнал перевозки';
  await response(await push(f,connection.id,delivery,payload(connection.baseUrl,issue.key+'-поставка',[
    {sha,email:actorEmail,message:`${issue.key} #comment ${text}`},
  ])),202);
  await drained(f,delivery);
  const canonical = '/issues/CARGO-' + issue.key.split('-').at(-1);
  const comments = await response<Page<IssueComment>>(await f.request(f.admin,canonical+'/comments'),200);
  assert.ok(comments.items.some(comment=>comment.body===text), 'commit message command uses the reserved previous project key');
  const panel = await response<VcsDevelopment>(await f.request(f.admin,canonical+'/development'),200);
  assert.ok(panel.commits.items.some(commit=>commit.sha===sha));
});
