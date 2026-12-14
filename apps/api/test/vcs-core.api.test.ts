import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { issueFixture, rejected, response } from './issues-fixture';

const settings = {
  name: 'Репозитории доставки',
  provider: 'gitlab',
  baseUrl: 'http://127.0.0.1:9',
  apiToken: 'access-token-of-local-fixture',
  webhookSecret: 'hook-secret-of-local-fixture',
  smartCommits: false,
};

test('Git administration restricts mutations, stores secrets separately and records configuration changes', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await rejected(await f.request(f.member,'/vcs/connections','POST',settings),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,'/vcs/connections','POST',{...settings,baseUrl:'file:///etc/example'}),400,'INVALID_INPUT');
  const created = await response<{id:string; webhookPath:string; apiTokenConfigured:boolean; webhookSecretConfigured:boolean}>(
    await f.request(f.admin,'/vcs/connections','POST',settings),201,
  );
  assert.equal(created.webhookPath,'/api/vcs/hooks/'+created.id);
  assert.equal(created.apiTokenConfigured,true);
  assert.equal(created.webhookSecretConfigured,true);
  for (const data of [created, await response(await f.request(f.admin,'/vcs/connections'),200)]) {
    const body = JSON.stringify(data);
    assert.ok(!body.includes(settings.apiToken));
    assert.ok(!body.includes(settings.webhookSecret));
  }
  const {rows} = await f.db.pool.query('SELECT action,object_id FROM audit_entries WHERE object_id=$1',[created.id]);
  assert.deepEqual(rows,[{action:'vcs.manage',object_id:created.id}]);
  await rejected(await f.request(f.admin,`/vcs/connections/${randomUUID()}`),404,'NOT_FOUND');
});

test('Webhook admission rejects untrusted deliveries and links allowed projects durably after duplicate and branch events (https://docs.gitlab.com/user/project/integrations/webhook_events/#push-events)', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {id} = await response<{id:string}>(await f.request(f.admin,'/vcs/connections','POST',settings),201);
  const root = '/vcs/connections/'+id;
  const other = await f.project('HIDE');
  async function issue(project:string) {
    return response<{id:string;key:string}>(await f.request(f.admin,`/projects/${project}/issues`,'POST',{
      title:'Перевозка с отслеживанием',
    }),201);
  }
  const main = await issue(f.main.id), restricted = await issue(other.id);
  const branch = main.key+'-shipment';
  const sha = '2222222222222222222222222222222222222222';
  const payload = {
    object_kind:'push', event_name:'push', before:'0'.repeat(40),after:sha,
    ref:'refs/heads/'+branch, ref_protected:false,checkout_sha:sha,message:null,
    user_id:4,user_name:'Example Contributor',user_username:'example-contributor',user_email:'contributor@example.test',
    project_id:15,project:{id:15,path_with_namespace:'warehouse/carrier',name:'Carrier',
      web_url:'http://127.0.0.1:9/warehouse/carrier'},
    commits:[{id:sha,message:`Deliver ${main.key} alongside ${restricted.key}`,
      timestamp:'2026-06-01T12:34:56+03:00',url:`http://127.0.0.1:9/warehouse/carrier/-/commit/${sha}`,
      author:{name:'Example Contributor',email:'contributor@example.test'}}],total_commits_count:1,
  };
  function push(delivery:string, body:unknown, token?:string) {
    return fetch(f.base+'/vcs/hooks/'+id,{method:'POST',headers:{
      'content-type':'application/json','x-gitlab-event':'Push Hook','x-gitlab-event-uuid':delivery,
      ...(token===undefined ? {} : {'x-gitlab-token':token}),
    },body:typeof body==='string' ? body : JSON.stringify(body)});
  }
  await rejected(await push(randomUUID(),payload),401,'VCS_SIGNATURE');
  await rejected(await push(randomUUID(),payload,'different-length-secret'),401,'VCS_SIGNATURE');
  await rejected(await push(randomUUID(),'{broken',settings.webhookSecret),400,'INVALID_INPUT');
  await rejected(await push(randomUUID(),JSON.stringify('x'.repeat(4*1024*1024)),settings.webhookSecret),413,'PAYLOAD_TOO_LARGE');
  const started = randomUUID();
  await response(await push(started,{...payload,commits:[],total_commits_count:0},settings.webhookSecret),202);
  await rejected(await push(started,payload,settings.webhookSecret),409,'VCS_DUPLICATE');
  await settled(f,started);
  const {items:[repo]} = await response<{items:{id:string;projectIds:string[]}[]}>(await f.request(f.admin,root+'/repositories'),200);
  assert.deepEqual(repo?.projectIds,[]);
  await response(await f.request(f.admin,root+'/repositories/'+repo!.id+'/projects','PUT',{projectIds:[f.main.id]}),200);
  const delivery = randomUUID();
  await response(await push(delivery,payload,settings.webhookSecret),202);
  await settled(f,delivery);
  const {rows:links} = await f.db.pool.query(
    `SELECT l.issue_id FROM vcs_issue_links l JOIN vcs_items i ON i.id=l.item_id WHERE i.kind='commit'`,
  );
  assert.deepEqual(links,[{issue_id:main.id}]);
  const removed = randomUUID();
  await response(await push(removed,{...payload,before:sha,after:'0'.repeat(40),checkout_sha:null,commits:[],total_commits_count:0},settings.webhookSecret),202);
  await settled(f,removed);
  const inventory = await f.db.pool.query('SELECT kind,external_id FROM vcs_items WHERE NOT deleted ORDER BY kind');
  assert.deepEqual(inventory.rows,[{kind:'commit',external_id:sha}]);
});

async function settled(f:Awaited<ReturnType<typeof issueFixture>>, id:string) {
  for (let attempt=0;attempt<100;attempt++) {
    const {rows:[row]} = await f.db.pool.query<{status:string;error:string|null}>('SELECT status,error FROM vcs_deliveries WHERE delivery_key=$1',[id]);
    if (row?.status === 'processed') return;
    assert.notEqual(row?.status,'failed',row?.error ?? undefined);
    await delay(30);
  }
  assert.fail('Durable delivery did not complete');
}
