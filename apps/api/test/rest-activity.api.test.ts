import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';
import {until} from './fixtures/webhooks';
import {editorFixture} from './editor-fixture';

const doc = (text: string) => ({
  type:'doc', version:1, content:[{type:'paragraph', content:[{type:'text', text, marks:[{type:'strong'}]}]}],
});
const path = '/../rest/api/3';
const privateRole = {type:'role', identifier:'member'};

test('Jira v3 comments accept ADF, enforce audience across reads and writes, and persist entity properties (developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)', async t => {
  const f = await issueFixture(t);
  const issue = await response<{id:string; key:string}>(await f.request(f.admin, f.list, 'POST', {title:'Ревизия отправки'}), 201);
  const url = path + '/issue/' + issue.key + '/comment';
  const document = doc('Внутренний протокол сверки ПЛМ-045');
  const comment = await response<{id:string; body:unknown; author:{accountId:string}; visibility:unknown}>(await f.request(f.member, url, 'POST', {
    body:document, visibility:privateRole, properties:[{key:'shipping.label', value:{priority:4, note:'Проверено'}}],
  }), 201);
  assert.match(comment.id,/^[1-9][0-9]*$/);
  assert.deepEqual(comment.body, document);
  assert.equal(comment.author.accountId, f.member.id);
  assert.deepEqual(comment.visibility, privateRole);
  await rejected(await f.request(f.viewer, url, 'POST', {body:document}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, url, 'POST', {body:{...document, version:2}}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, url + '/broken'), 400, 'INVALID_INPUT');

  const hidden = await response<unknown>(await f.request(f.viewer, url + '/' + comment.id), 404);
  assert.deepEqual(hidden, await response(await f.request(f.viewer, url + '/' + randomUUID()), 404));
  assert.equal((await response<{comments:unknown[]}>(await f.request(f.viewer, url), 200)).comments.length, 0);
  assert.equal((await response<{items:unknown[]}>(await f.request(f.viewer, '/issues/' + issue.key + '/activity'), 200)).items.length, 0);
  const byId = path + '/issue/' + issue.id + '/comment';
  const page = await response<{comments:{id:string}[]}>(await f.request(f.member, byId + '?maxResults=1'), 200);
  assert.deepEqual(page.comments.map(({id}) => id), [comment.id]);

  const property = path + '/comment/' + comment.id + '/properties/shipping.label';
  assert.deepEqual(await response(await f.request(f.member, property), 200), {
    key:'shipping.label', value:{priority:4, note:'Проверено'},
  });
  await rejected(await f.request(f.viewer, property), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, property, 'PUT', true), 404, 'NOT_FOUND');
  const keys = await response<{keys:{key:string}[]}>(await f.request(f.member,path + '/comment/' + comment.id + '/properties'),200);
  assert.deepEqual(keys.keys.map(({key}) => key),['shipping.label']);
  await response(await f.request(f.member, property, 'PUT', false), 200);
  const changed = doc('Исправлена отметка перевозчика');
  const updated = await response<{body:unknown}>(await f.request(f.member, byId + '/' + comment.id, 'PUT', {body:changed}), 200);
  assert.deepEqual(updated.body, changed);
  assert.equal((await response<{items:unknown[]}>(await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200)).items.length, 0);
  await response(await f.request(f.member, byId + '/' + comment.id, 'DELETE'), 204);
  await rejected(await f.request(f.member, property), 404, 'NOT_FOUND');
});

test('Jira v3 worklogs accept Jira timezone and ADF, check visibility and keep Taskcup time totals (developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-worklogs/)', async t => {
  const f = await issueFixture(t);
  const issue = await response<{id:string; key:string}>(await f.request(f.admin, f.list, 'POST', {title:'Снять показания датчиков шлюза'}), 201);
  const url = path + '/issue/' + issue.id + '/worklog';
  const document = doc('Сверили показания уровнемеров');
  const entry = await response<{id:string; issueId:string; comment:unknown; started:string; timeSpentSeconds:number; visibility:unknown}>(await f.request(f.member, url + '?adjustEstimate=leave', 'POST', {
    started:'2025-08-26T14:13:52.417-0330', timeSpentSeconds:1380, comment:document,
    visibility:{type:'role',value:'Участник'},
    properties:[{key:'billing', value:['Гидроузел', false]}],
  }), 201);
  const publicIssue = await response<{id:string}>(await f.request(f.member,path+'/issue/'+issue.key),200);
  assert.equal(entry.issueId,publicIssue.id);
  assert.match(entry.id,/^[1-9][0-9]*$/);
  assert.equal(entry.started, '2025-08-26T17:43:52.417Z');
  assert.equal(entry.timeSpentSeconds, 1380);
  assert.deepEqual(entry.comment, document);
  assert.deepEqual(entry.visibility, privateRole);
  await rejected(await f.request(f.viewer, url, 'POST', {started:entry.started, timeSpentSeconds:1380}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, url, 'POST', {started:'2025-06-31', timeSpentSeconds:1380}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, url + '/bad'), 400, 'INVALID_INPUT');

  const id = url + '/' + entry.id;
  const hidden = await response<unknown>(await f.request(f.viewer, id), 404);
  assert.deepEqual(hidden, await response(await f.request(f.viewer, url + '/' + randomUUID()), 404));
  assert.equal((await response<{worklogs:unknown[]}>(await f.request(f.viewer, url), 200)).worklogs.length, 0);
  assert.equal((await response<{worklogs:unknown[]}>(await f.request(f.member, url), 200)).worklogs.length, 1);
  assert.deepEqual(await response(await f.request(f.member, id + '/properties/billing'), 200), {key:'billing', value:['Гидроузел', false]});
  await rejected(await f.request(f.viewer, id + '/properties/billing'), 404, 'NOT_FOUND');
  await response(await f.request(f.member,id + '/properties/billing','PUT',{amount:16}),200);
  assert.deepEqual(await response(await f.request(f.member,id + '/properties/billing'),200),{
    key:'billing',value:{amount:16},
  });
  await response(await f.request(f.member,id + '/properties/billing','DELETE'),204);
  await rejected(await f.request(f.member,id + '/properties/billing'),404,'NOT_FOUND');
  assert.equal((await response<{timeSpentSeconds:number}>(await f.request(f.member, id + '?adjustEstimate=leave', 'PUT',
    {timeSpentSeconds:2760}), 200)).timeSpentSeconds, 2760);
  assert.equal((await response<{extensions:{timeSpent:number}}>(await f.request(f.member, '/issues/' + issue.key), 200)).extensions.timeSpent, 2760);
  await response(await f.request(f.member, id + '?adjustEstimate=leave', 'DELETE'), 204);
  await rejected(await f.request(f.member, id), 404, 'NOT_FOUND');
});

test('a comment becoming restricted revokes access to properties, history, TQL and search highlights', async t => {
  const f = await issueFixture(t);
  const issue = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Поставка из Костромы'}),201);
  const pathPrefix = path + '/issue/' + issue.key + '/comment';
  const text = 'Рефрижератор не опломбирован';
  const saved = await response<{id:string}>(await f.request(f.member,pathPrefix,'POST',{
    body:doc(text), properties:[{key:'invoice',value:'сверка журнала'}],
  }),201);
  const detail = pathPrefix + '/' + saved.id;
  const property = path + '/comment/' + saved.id + '/properties/invoice';
  const hits = async (actor:typeof f.viewer, q:string) =>
    (await response<{items:{key:string;highlight:string|null}[]}>(await f.request(actor,'/query/search?' + new URLSearchParams({q})),200)).items;
  const global = async (actor:typeof f.viewer) =>
    (await response<{items:{key:string}[]}>(await f.request(actor,'/query/global?' + new URLSearchParams({text:'рефрижератор'})),200)).items;
  assert.equal((await hits(f.viewer,'comment ~ "рефрижератор"'))[0]?.key,issue.key);
  await response(await f.request(f.viewer,property),200);
  const [restricted, write] = await Promise.all([
    f.request(f.member,detail,'PUT',{body:doc(text + ' повторно'),visibility:privateRole}),
    f.request(f.admin,property,'PUT',null),
  ]);
  await response(restricted,200);
  assert.ok([200,404].includes(write.status));
  await rejected(await f.request(f.admin,property),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer,detail,'DELETE'),404,'NOT_FOUND');
  assert.equal((await hits(f.viewer,'comment ~ "рефрижератор"')).length,0);
  assert.equal((await hits(f.viewer,'comment IS EMPTY'))[0]?.key,issue.key);
  assert.equal((await hits(f.viewer,`key IN updatedBy("${f.member.id}")`)).length,0);
  assert.equal((await global(f.viewer)).length,0);
  assert.equal((await hits(f.member,'comment IS EMPTY')).length,0);
  assert.equal((await hits(f.member,`key IN updatedBy("${f.member.id}")`))[0]?.key,issue.key);
  assert.match((await hits(f.member,'comment ~ "рефрижератор"'))[0]?.highlight ?? '',/⟦Рефрижератор⟧/);
  assert.equal((await global(f.member))[0]?.key,issue.key);
  await response(await f.request(f.member,detail,'PUT',{body:doc('Можно отправлять'),visibility:null}),200);
  const history = await response<{items:unknown[]}>(await f.request(f.viewer,'/issues/' + issue.key + '/history'),200);
  assert.equal(history.items.length,0);
  assert.equal((await hits(f.viewer,'comment ~ "отправлять"'))[0]?.key,issue.key);
});

test('REST role restrictions and historical content survive existing rows and property rollback', async t => {
  const f = await issueFixture(t);
  const issue = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Коробки из первой партии'}),201);
  await f.db.pool.query('INSERT INTO issue_comments(issue_id,author_id,body) VALUES($1,$2,$3)', [issue.id,f.admin.id,'Проверить первые три коробки']);
  const endpoint = path + '/issue/' + issue.id + '/comment';
  const old = await response<{total:number;comments:{body:unknown}[]}>(await f.request(f.viewer,endpoint),200);
  assert.equal(old.total,1);
  assert.deepEqual(old.comments[0]?.body,{type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'Проверить первые три коробки'}]}]});
  await rejected(await f.request(f.member,endpoint,'POST',{
    body:doc('Повреждено'),visibility:privateRole,properties:[{key:'too-big',value:'я'.repeat(16_385)}],
  }),400,'INVALID_INPUT');
  const after = await response<{total:number}>(await f.request(f.member,endpoint),200);
  assert.equal(after.total,1);
});

test('Jira v3 comment and worklog bulk reads omit inaccessible and missing entries in one request', async t => {
  const f = await issueFixture(t);
  const issue = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Сводка по терминалу'}),201);
  const privateProject = await f.project('HIDE');
  const hidden = await response<{id:string}>(await f.request(f.admin,'/projects/' + privateProject.id + '/issues','POST',{title:'Закрытая поставка'}),201);
  const create = async (kind:'comment'|'worklog', issueId:string, actor:typeof f.member, visibility?:typeof privateRole) =>
    (await response<{id:string}>(await f.request(actor,path + '/issue/' + issueId + '/' + kind,'POST',kind === 'comment' ?
      {body:doc('Итог смены'),visibility} : {started:'2026-11-29T08:00:00Z',timeSpentSeconds:3600,visibility}),201)).id;
  for (const kind of ['comment','worklog'] as const) {
    const open = await create(kind,issue.id,f.member);
    const restricted = await create(kind,issue.id,f.member,privateRole);
    const privateIssue = await create(kind,hidden.id,f.admin);
    const url = path + '/' + kind + '/list';
    const fetchList = async (actor:typeof f.viewer) => {
      const data = await response<{values:{id:string}[]}|{id:string}[]>(await f.request(actor,url,'POST',{
        ids:[open,restricted,privateIssue,randomUUID()],
      }),200);
      return (Array.isArray(data) ? data : data.values).map(({id}) => id);
    };
    assert.deepEqual(await fetchList(f.viewer),[open]);
    assert.deepEqual(await fetchList(f.member),[open,restricted]);
    await rejected(await f.request(f.member,url,'POST',{ids:['broken']}),400,'INVALID_INPUT');
    const token = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
      name:'Чтение сводки ' + kind,scopes:['read'],
    }),201);
    const bearerList = await fetch(new URL(url,f.base),{
      method:'POST', headers:{authorization:'Bearer ' + token.secret,'content-type':'application/json'},
      body:JSON.stringify({ids:[restricted]}),
    });
    await response(bearerList,200);
    await rejected(await fetch(new URL(path + '/issue/' + issue.id + '/' + kind,f.base),{
      method:'POST',headers:{authorization:'Bearer ' + token.secret,'content-type':'application/json'},
      body:JSON.stringify(kind === 'comment' ? {body:doc('Отметка')} : {started:'2026-11-29T08:00:00Z',timeSpentSeconds:60}),
    }),403,'FORBIDDEN');
  }
});


test('revocation while waiting for the issue lock stops REST comment and worklog writes', async t => {
  const f = await issueFixture(t);
  const issue = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Ночной маршрут экспедитора'}),201);
  const blocker = await f.db.pool.connect();
  try {
    for (const kind of ['comment','worklog'] as const) {
      const token = await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
        name:'Редактирование маршрута ' + kind,scopes:['write'],
      }),201);
      await blocker.query('BEGIN');
      const {rows:[session]} = await blocker.query<{pid:number}>('SELECT pg_backend_pid() AS pid');
      await blocker.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[issue.id]);
      const waiting = fetch(new URL(path + '/issue/' + issue.id + '/' + kind,f.base),{
        method:'POST', headers:{authorization:'Bearer ' + token.secret,'content-type':'application/json'},
        body:JSON.stringify(kind === 'comment' ? {body:doc('Переместить контейнер')} :
          {started:'2026-11-29T08:00:00Z',timeSpentSeconds:60}),
      });
      await until(async () => (await f.db.pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))`,[session!.pid])).rowCount || undefined,
      'versioned activity write waits for its issue row');
      await response(await f.request(f.member,'/profile/tokens/' + token.id,'DELETE'),204);
      await blocker.query('COMMIT');
      await rejected(await waiting,401,'UNAUTHENTICATED');
    }
    assert.equal((await f.db.pool.query(
      'SELECT issue_id FROM issue_comments WHERE issue_id=$1 UNION ALL SELECT issue_id FROM worklog_entries WHERE issue_id=$1',
      [issue.id],
    )).rowCount,0);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});


test('restricted REST comment events reach only the current audience without the audience descriptor', async t => {
  const f = await editorFixture(t);
  const issue = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Оповещения порта'}),201);
  const [member,viewer] = await Promise.all([f.listen(f.member),f.listen(f.viewer)]);
  assert.deepEqual(member.reply,{ok:true});
  assert.deepEqual(viewer.reply,{ok:true});
  const url = path + '/issue/' + issue.id + '/comment';
  const scopedEvent = member.next('issue.commented');
  await response(await f.request(f.member,url,'POST',{body:doc('Внутренняя проверка'),visibility:privateRole}),201);
  const scoped = await scopedEvent;
  assert.equal((scoped.payload as {issueId:string}).issueId,issue.id);
  assert.ok(!('commentAccess' in scoped.payload));

  const marker = viewer.next('issue.commented');
  await response(await f.request(f.member,url,'POST',{body:doc('Открытие терминала')}),201);
  await marker;
  assert.equal(viewer.events.filter(event => event.type === 'issue.commented').length,1);
});


test('TQL comment cursors remain valid when the first restricted comment appears', async t => {
  const f = await issueFixture(t);
  const issues = [];
  for (const title of ['Маршрут до вокзала','Маршрут до северного склада','Маршрут до причала'])
    issues.push(await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title}),201));
  const [first,second,third] = issues;
  const url = (id:string) => path + '/issue/' + id + '/comment';
  for (const issue of [first!,second!]) {
    await response(await f.request(f.member,url(issue.id),'POST',{body:doc('Экспедитор проверил документы')}),201);
  }
  const search = async (actor:typeof f.viewer, cursor?:string) => {
    const q = new URLSearchParams({q:'comment ~ "экспедитор" ORDER BY key',limit:'1'});
    if (cursor) q.set('cursor',cursor);
    return response<{items:{key:string}[];count:number;nextCursor:string|null}>(await f.request(actor,'/query/search?' + q),200);
  };
  const before = await search(f.viewer);
  const beforeMember = await search(f.member);
  assert.equal(before.count,2);
  assert.equal(beforeMember.count,2);
  assert.ok(before.nextCursor);
  assert.ok(beforeMember.nextCursor);
  await response(await f.request(f.member,url(third!.id),'POST',{
    body:doc('Экспедитор проверил документы'),visibility:privateRole,
  }),201);
  const after = await search(f.viewer,before.nextCursor);
  assert.equal(after.count,2);
  assert.equal(after.nextCursor,null);
  assert.deepEqual([...before.items,...after.items].map(({key}) => key),[first!.key,second!.key]);
  const afterMember = await search(f.member,beforeMember.nextCursor);
  assert.equal(afterMember.count,3);
  assert.ok(afterMember.nextCursor);
  assert.equal((await search(f.member,afterMember.nextCursor)).items[0]?.key,third!.key);
});
