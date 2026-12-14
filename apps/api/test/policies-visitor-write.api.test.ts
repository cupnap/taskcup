import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import type {Issue, IssueComment} from '@taskcup/shared';
import {issuedChallenge, solveChallenge} from './fixtures/login-proof';
import {issueFixture, rejected, response} from './issues-fixture';

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title:'Проверить остановку рейса'}),201);
  const comments = '/issues/' + issue.key + '/comments';
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('project.view','issue.view','issue.create','issue.comment')");
  const previousProxy = process.env.TRUSTED_PROXY_HOST;
  process.env.TRUSTED_PROXY_HOST = 'localhost';
  t.after(() => {
    if (previousProxy === undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST = previousProxy;
  });
  function post(path: string, body: unknown, ip = '192.0.2.10') {
    return fetch(f.base + path, {method:'POST',headers:{
      'content-type':'application/json', origin:'http://taskcup.test', 'x-taskcup-request':'1','x-forwarded-for':ip,
    },body:JSON.stringify(body)});
  }
  const solve = async (path: string) => solveChallenge(await issuedChallenge(await post(path + '/captcha', {})));
  return {...f, issue, comments, post, solve};
}

test('anonymous writes share a cluster-wide IP budget: the 61st unsolved attempt waits and receives 429', async t => {
  const f = await fixture(t);
  const statuses = [];
  for (let i=0; i<60; i++) {
    const res = i%2 ? await f.post(f.comments,{body:'Расписание ' + i}) : await f.post(f.list,{title:'Рейс ' + i});
    statuses.push(res.status);
    await res.body?.cancel();
  }
  const start = performance.now();
  const overflow = await f.post(f.list,{title:'Рейс 61'});
  await rejected(overflow,429,'RATE_LIMITED');
  assert.ok(Number(overflow.headers.get('retry-after')) >= 1);
  assert.ok(performance.now()-start >= 900,'queue waited for the admission deadline');
  assert.deepEqual([...new Set(statuses)],[400]);
  await rejected(await f.post(f.comments,{body:'Новый адрес'},'192.0.2.11'),400,'CAPTCHA_REQUIRED');
  const captcha = await f.solve(f.comments);
  const comment = {body:'Квитанция за доставку',captcha};
  await rejected(await f.post(f.comments,comment),429,'RATE_LIMITED');
  await f.db.pool.query("UPDATE login_limits SET expires_at=clock_timestamp()+interval '250 milliseconds' WHERE attempts>60");
  await response(await f.post(f.comments,comment),201);
  await response(await f.request(f.member,f.comments,'POST',{body:'Проверено диспетчером'}),201);
  assert.equal((await f.db.pool.query('SELECT FROM issues')).rowCount,1);
});

test('anonymous issue and comment submissions require a single-use proof for that IP and destination', async t => {
  const f = await fixture(t);
  await rejected(await f.post(f.list,{title:'Запрос из терминала'}),400,'CAPTCHA_REQUIRED');
  await rejected(await f.post(f.comments,{body:'Требуется проверка'}),400,'CAPTCHA_REQUIRED');
  await rejected(await f.post(f.list+'/captcha',{email:'private@example.test'}),400,'INVALID_INPUT');
  const captcha = await f.solve(f.list);
  const data = {title:'Не работает считыватель на входе',captcha};
  await rejected(await f.post(f.list,data,'192.0.2.11'),400,'CAPTCHA_REQUIRED');
  await rejected(await f.post(f.comments,{body:'Чужая проверка',captcha}),400,'CAPTCHA_REQUIRED');
  const parallel = await Promise.all([f.post(f.list,data),f.post(f.list,data)]);
  assert.deepEqual(parallel.map(r=>r.status).sort(),[201,400]);
  const proof = await f.solve(f.comments);
  const valid = {body:'На терминале всё ещё горит красный индикатор',captcha:proof};
  const comment = await response<IssueComment>(await f.post(f.comments,valid),201);
  assert.equal(comment.body,valid.body);
  await rejected(await f.post(f.comments,valid),400,'CAPTCHA_REQUIRED');
  await rejected(await f.post(f.comments,{...valid,captcha:{nonce:-1}}),400,'INVALID_INPUT');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'anyone') WHERE action='issue.comment'");
  await rejected(await f.post(f.comments+'/captcha',{}),403,'FORBIDDEN');
  await rejected(await f.post(f.comments,valid),403,'FORBIDDEN');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'anyone') WHERE action='issue.view'");
  await rejected(await f.post(f.comments+'/captcha',{}),404,'NOT_FOUND');
});

test('OpenAPI describes optional visitor authentication, posting challenges and IP admission failures', async t => {
  const f = await issueFixture(t);
  type Operation = {security:object[]; responses:Record<string, unknown>; requestBody:{content:{
    'application/json':{schema:{properties:{captcha?:{description:string}}}};
  }}};
  const document = await response<{paths:Record<string,{post:Operation}>}>(await fetch(f.base+'/openapi.json'),200);
  for (const path of ['/projects/{projectId}/issues','/issues/{issueKey}/comments']) {
    const post = document.paths[path]!.post;
    const challenge = document.paths[path+'/captcha']!.post;
    for (const endpoint of [post,challenge]) assert.ok(endpoint.security.some(auth=>Object.keys(auth).length===0));
    assert.ok(post.responses[429]);
    assert.ok(challenge.responses[201]);
    assert.ok(post.requestBody.content['application/json'].schema.properties.captcha?.description.includes(path+'/captcha'));
  }
  assert.ok(document.paths['/profile/tokens']!.post.security.every(auth=>Object.keys(auth).length>0));
});
