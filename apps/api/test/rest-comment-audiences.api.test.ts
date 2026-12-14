import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueActivityItem, IssueComment, Page} from '@taskcup/shared';
import {issueFixture, response, type IssueTestUser} from './issues-fixture';
import {deliveries, subscribe, until, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueToolClient} from './mcp-issues-client';

const rest = '/../rest/api/3';
const agile = '/../rest/agile/1.0';
const missingRestId = '9876543210123';
const doc = (text: string) => ({type:'doc', version:1, content:[{type:'paragraph', content:[{type:'text', text}]}]});
const notFound = {error:{code:'NOT_FOUND', message:'Ресурс не найден.'}};

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type RestComment = {id:string; body:unknown; visibility?:unknown; jsdPublic?:boolean};
type RestComments = {comments:RestComment[]; total:number};
type Case = {name:string; word:string; issue:Issue; restId:string; id:string};

async function restrictedComment(f: Fixture, name: string, word: string, visibility: object) {
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Приёмка груза: ' + name}), 201);
  const text = 'Акт: ' + word + ' неисправен, груз принят с замечаниями в Твери';
  const created = await response<RestComment>(await f.request(f.member, rest + '/issue/' + issue.key + '/comment', 'POST', {
    body:doc(text), ...visibility,
  }), 201);
  const {rows:[row]} = await f.db.pool.query<{id:string}>('SELECT id FROM issue_comments WHERE rest_id=$1', [created.id]);
  assert.ok(row);
  return {name, word, issue, restId:created.id, id:row.id};
}

async function keys(f: Fixture, actor: IssueTestUser, q: string) {
  const page = await response<{items:{key:string}[]}>(await f.request(actor, '/query/search?' + new URLSearchParams({q})), 200);
  return page.items.map(({key}) => key);
}

async function restSearch(f: Fixture, actor: IssueTestUser, jql: string) {
  const page = await response<{issues:{key:string}[]}>(
    await f.request(actor, rest + '/search?' + new URLSearchParams({jql, fields:'summary,comment'})), 200);
  return page.issues.map(({key}) => key);
}

async function same404(f: Fixture, actor: IssueTestUser, hidden: string, absent: string[]) {
  const concealed = await response<unknown>(await f.request(actor, hidden), 404);
  for (const path of absent) assert.deepEqual(await response<unknown>(await f.request(actor, path), 404), concealed, path);
  return concealed;
}

async function expectReads(f: Fixture, actor: IssueTestUser, visible: boolean, item: Case, mcp: Awaited<ReturnType<typeof issueToolClient>>) {
  const {issue, word, restId, id} = item;
  const label = (path: string) => item.name + ' ' + (visible ? 'audience' : 'outsider') + ': ' + path;
  const issueRest = rest + '/issue/' + issue.key;

  const list = await response<RestComments>(await f.request(actor, issueRest + '/comment'), 200);
  assert.deepEqual(list.comments.map(comment => comment.id), visible ? [restId] : [], label('REST v3 comments'));
  assert.equal(list.total, visible ? 1 : 0, label('REST v3 comment total'));
  const byId = await response<RestComments>(await f.request(actor, rest + '/issue/' + (await restIssueId(f, issue)) + '/comment?orderBy=-created'), 200);
  assert.equal(byId.comments.length, visible ? 1 : 0, label('REST v3 comments by numeric issue ID'));
  const embedded = await response<{fields:{comment:RestComments}}>(await f.request(actor, issueRest + '?fields=comment'), 200);
  assert.deepEqual(embedded.fields.comment.comments.map(comment => comment.id), visible ? [restId] : [], label('REST v3 fields=comment'));
  assert.equal(embedded.fields.comment.total, visible ? 1 : 0, label('REST v3 fields=comment total'));
  const bulk = await response<{values:RestComment[]}>(await f.request(actor, rest + '/comment/list', 'POST', {ids:[restId]}), 200);
  assert.equal(bulk.values.length, visible ? 1 : 0, label('REST v3 comment/list'));
  if (visible) {
    const detail = await response<RestComment>(await f.request(actor, issueRest + '/comment/' + restId), 200);
    assert.match(JSON.stringify(detail.body), new RegExp(word));
    await response(await f.request(actor, rest + '/comment/' + restId + '/properties'), 200);
  } else {
    const concealed = await same404(f, actor, issueRest + '/comment/' + restId,
      [issueRest + '/comment/' + missingRestId, issueRest + '/comment/' + randomUUID()]);
    assert.deepEqual(concealed, notFound, label('REST v3 hidden comment'));
    assert.deepEqual(await same404(f, actor, rest + '/comment/' + restId + '/properties',
      [rest + '/comment/' + missingRestId + '/properties']), notFound, label('REST v3 comment properties'));
    assert.deepEqual(await response(await f.request(actor, issueRest + '/comment/' + restId, 'PUT', {body:doc('Правка')}), 404), notFound);
    assert.deepEqual(await response(await f.request(actor, issueRest + '/comment/' + restId, 'DELETE'), 404), notFound);
  }
  assert.deepEqual(await restSearch(f, actor, `comment ~ "${word}"`), visible ? [issue.key] : [], label('REST v3 search comment ~'));
  assert.deepEqual(await restSearch(f, actor, `text ~ "${word}"`), visible ? [issue.key] : [], label('REST v3 search text ~'));

  const card = await f.request(actor, agile + '/issue/' + issue.key);
  assert.equal(card.status, 200, label('Agile issue'));
  assert.doesNotMatch(await card.text(), new RegExp(word), label('Agile issue has no comment channel'));

  const comments = await response<Page<IssueComment>>(await f.request(actor, '/issues/' + issue.key + '/comments'), 200);
  assert.deepEqual(comments.items.map(comment => comment.id), visible ? [id] : [], label('issue comments'));
  const activity = await response<Page<IssueActivityItem>>(await f.request(actor, '/issues/' + issue.key + '/activity'), 200);
  assert.equal(activity.items.some(entry => entry.kind === 'comment' && entry.comment.id === id), visible, label('activity'));
  assert.equal(JSON.stringify(activity).includes(word), visible, label('activity text'));
  const history = await f.request(actor, '/issues/' + issue.key + '/history');
  assert.equal(history.status, 200);
  assert.doesNotMatch(await history.text(), new RegExp(word), label('history has no comment text on creation'));
  if (visible) await response(await f.request(actor, '/issues/' + issue.key + '/comments/' + id), 200);
  else await same404(f, actor, '/issues/' + issue.key + '/comments/' + id, ['/issues/' + issue.key + '/comments/' + randomUUID()]);

  assert.deepEqual(await keys(f, actor, `comment ~ "${word}"`), visible ? [issue.key] : [], label('TQL comment ~'));
  assert.deepEqual(await keys(f, actor, `text ~ "${word}"`), visible ? [issue.key] : [], label('TQL text ~'));
  const global = await response<{items:{key:string}[]}>(await f.request(actor, '/query/global?' + new URLSearchParams({text:word})), 200);
  assert.deepEqual(global.items.map(({key}) => key), visible ? [issue.key] : [], label('global search'));
  const empty = await keys(f, actor, `key = ${issue.key} AND comment IS EMPTY`);
  assert.deepEqual(empty, visible ? [] : [issue.key], label('TQL comment IS EMPTY'));

  const exported = await f.request(actor, '/query/export?' + new URLSearchParams({q:'key = ' + issue.key, format:'json', fields:'all'}));
  assert.equal(exported.status, 200, label('export'));
  assert.equal((await exported.text()).includes(word), visible, label('export text'));

  const tool = await mcp<Page<IssueComment>>('listIssueComments', {issueKey:issue.key});
  assert.deepEqual(tool.items.map(comment => comment.id), visible ? [id] : [], label('MCP listIssueComments'));
  const read = await mcp<unknown>('getIssue', {issueKey:issue.key});
  assert.doesNotMatch(JSON.stringify(read), new RegExp(word), label('MCP getIssue'));
}

async function restIssueId(f: Fixture, issue: Issue) {
  const {rows:[row]} = await f.db.pool.query<{id:string}>('SELECT rest_id::text AS id FROM issues WHERE id=$1', [issue.id]);
  return row!.id;
}

test('restricted comments stay hidden from outsiders on every read path and readable to their audience (developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)', async t => {
  const f = await issueFixture(t);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Контроль пломб') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2),($1,$3)', [group!.id, f.member.id, f.admin.id]);
  const cases = [
    await restrictedComment(f, 'роль', 'тахограф', {visibility:{type:'role', identifier:'member'}}),
    await restrictedComment(f, 'группа', 'шлагбаум', {visibility:{type:'group', identifier:group!.id}}),
    await restrictedComment(f, 'внутренний', 'спидометр', {properties:[{key:'sd.public.comment', value:{internal:true}}]}),
  ];
  const [role, grouped, internal] = cases;
  const presented = await response<RestComment>(await f.request(f.member, rest + '/issue/' + role!.issue.key + '/comment/' + role!.restId), 200);
  assert.deepEqual(presented.visibility, {type:'role', identifier:'member'});
  const groupView = await response<RestComment>(await f.request(f.member, rest + '/issue/' + grouped!.issue.key + '/comment/' + grouped!.restId), 200);
  assert.deepEqual(groupView.visibility, {type:'group', identifier:group!.id});
  const internalView = await response<RestComment>(await f.request(f.member, rest + '/issue/' + internal!.issue.key + '/comment/' + internal!.restId), 200);
  assert.equal(internalView.jsdPublic, false);
  assert.equal(internalView.visibility, undefined);
  const stored = await f.db.pool.query<{visibility_kind:string; visibility_target:string|null; visibility_project_id:string}>(
    'SELECT visibility_kind,visibility_target,visibility_project_id FROM issue_comments WHERE id=ANY($1::uuid[]) ORDER BY created_at',
    [cases.map(({id}) => id)]);
  assert.deepEqual(stored.rows, [
    {visibility_kind:'role', visibility_target:'member', visibility_project_id:f.main.id},
    {visibility_kind:'group', visibility_target:group!.id, visibility_project_id:f.main.id},
    {visibility_kind:'internal', visibility_target:null, visibility_project_id:f.main.id},
  ]);

  const viewerTools = await issueToolClient(f, f.viewer, ['read']);
  const memberTools = await issueToolClient(f, f.member, ['read']);
  for (const item of cases) {
    await t.test(item.name + ': outsider', () => expectReads(f, f.viewer, false, item, viewerTools));
    await t.test(item.name + ': audience', () => expectReads(f, f.member, true, item, memberTools));
  }
});

test('REST visibility writes use the comment audience checks, history and events of the native path', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Сверка весов на складе Химки'}), 201);
  const url = rest + '/issue/' + issue.key + '/comment';
  const unavailable = await f.request(f.viewer, url, 'POST', {body:doc('Только для участников'), visibility:{type:'role', identifier:'member'}});
  assert.ok([403,404].includes(unavailable.status), 'a reader outside the role cannot address it');
  await response(await f.request(f.member, url, 'POST', {
    body:doc('Нельзя смешивать'), visibility:{type:'role', identifier:'member'},
    properties:[{key:'sd.public.comment', value:{internal:true}}],
  }), 400);
  await response(await f.request(f.member, url, 'POST', {body:doc('Мусор'), visibility:{type:'role', value:'нет-такой-роли'}}), 400);
  const open = await response<RestComment>(await f.request(f.member, url, 'POST', {body:doc('Весы откалиброваны')}), 201);
  assert.equal(open.visibility, undefined);
  const {rows:[row]} = await f.db.pool.query<{id:string}>('SELECT id FROM issue_comments WHERE rest_id=$1', [open.id]);
  const restricted = await response<RestComment>(await f.request(f.member, url + '/' + open.id, 'PUT', {
    body:doc('Весы откалиброваны, расхождение 3 кг'), visibility:{type:'role', identifier:'member'},
  }), 200);
  assert.deepEqual(restricted.visibility, {type:'role', identifier:'member'});
  const history = await response<{items:{field:string}[]}>(await f.request(f.member, '/issues/' + issue.key + '/history'), 200);
  assert.ok(history.items.some(item => item.field === 'commentVisibility.' + row!.id));
  assert.ok(!(await f.request(f.viewer, '/issues/' + issue.key + '/history').then(res => res.text())).includes('расхождение'));
  await response(await f.request(f.viewer, url + '/' + open.id), 404);
  const kept = await response<RestComment>(await f.request(f.member, url + '/' + open.id, 'PUT', {body:doc('Расхождение устранено')}), 200);
  assert.deepEqual(kept.visibility, {type:'role', identifier:'member'}, 'an omitted visibility keeps the audience');
  const reopened = await response<RestComment>(await f.request(f.member, url + '/' + open.id, 'PUT', {body:doc('Расхождение устранено'), visibility:null}), 200);
  assert.equal(reopened.visibility, undefined);
  await response(await f.request(f.viewer, url + '/' + open.id), 200);
  const events = await f.db.pool.query<{type:string; payload:{commentAccess?:unknown}}>(
    "SELECT type,payload FROM outbox_events WHERE payload->>'commentId'=$1 ORDER BY position", [row!.id]);
  assert.deepEqual(events.rows.map(({type}) => type), ['issue.commented','issue.comment.edited','issue.comment.edited','issue.comment.edited']);
  assert.equal(events.rows[0]!.payload.commentAccess, undefined);
  assert.deepEqual(events.rows[2]!.payload.commentAccess, {kind:'role', target:'member', projectId:f.main.id});
});

test('webhook payloads carry a REST restricted comment only to subscriptions whose reader is in its audience', async t => {
  withWebhookEnv(t, {WEBHOOK_RETRY_BASE_MS:'60000'});
  const f = await issueFixture(t);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Диспетчеры рефрижераторов') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2),($1,$3)', [group!.id, f.admin.id, f.member.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const bot = await response<{id:string}>(await f.request(f.admin, '/service-accounts', 'POST', {name:'Робот журнала рефрижераторов'}), 201);
  await response(await f.request(f.admin, '/projects/' + f.main.id + '/members', 'POST', {userId:bot.id, role:'viewer'}), 201);
  const receiver = await webhookReceiver(t, ({body, reply}) => reply.writeHead(200).end(JSON.stringify(body)));
  const allowed = await subscribe(f, receiver.url + '/allowed', {events:['issue.commented']});
  const denied = await subscribe(f, receiver.url + '/denied', {actorId:bot.id, events:['issue.commented']});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Рефрижератор на рампе 7'}), 201);
  const word = 'термописец';
  await response(await f.request(f.member, rest + '/issue/' + issue.key + '/comment', 'POST', {
    body:doc('Показания ' + word + ' расходятся с накладной'), visibility:{type:'group', identifier:group!.id},
  }), 201);
  await until(() => receiver.requests.find(request => request.path === '/allowed'), 'audience subscription received the comment');
  const skipped = await until(async () => (await deliveries(f, denied.id)).find(d => ['delivered','skipped'].includes(d.status)),
    'outsider subscription had its delivery decided');
  assert.equal(skipped.status, 'skipped');
  assert.deepEqual(receiver.requests.map(request => request.path), ['/allowed']);
  const payload = JSON.stringify(receiver.requests[0]!.body);
  assert.ok(payload.includes(word));
  assert.ok(!payload.includes(group!.id), 'the audience descriptor is not published');
  assert.equal((await deliveries(f, allowed.id)).length, 1);
});
