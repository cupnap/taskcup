import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {QueryIssue} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('TQL component filters and functions include only visible components', async t => {
  const f = await issueFixture(t);
  const other = await f.project('WARE', f.outsider);
  const addComponent = async (projectId: string, name: string, leadId: string | null, archived = false) =>
    (await f.db.pool.query<{id: string}>(
      'INSERT INTO project_components(project_id,name,lead_id,archived) VALUES($1,$2,$3,$4) RETURNING id',
      [projectId, name, leadId, archived],
    )).rows[0]!.id;
  const label = 'Акты по возвратам «Север»';
  const a = await addComponent(f.main.id, label, f.member.id);
  const b = await addComponent(f.main.id, 'Зона выдачи', f.admin.id, true);
  const sameName = await addComponent(other.id, label, f.outsider.id);
  const hiddenCatalogue = await addComponent(other.id, 'Закрытый архив', f.outsider.id);
  const createIssue = async (projectId: string, actor: typeof f.admin, componentIds: string[]) => {
    const issue = await response<QueryIssue>(
      await f.request(actor, '/projects/' + projectId + '/issues', 'POST', {title: 'Сверить акты возврата'}), 201,
    );
    if (componentIds.length) await f.db.pool.query(
      'INSERT INTO issue_components(project_id,issue_id,component_id) SELECT $1,$2,unnest($3::uuid[])',
      [projectId, issue.id, componentIds],
    );
    return issue;
  };
  const both = await createIssue(f.main.id, f.admin, [a, b]);
  const archived = await createIssue(f.main.id, f.admin, [b]);
  const empty = await createIssue(f.main.id, f.admin, []);
  const hiddenIssue = await createIssue(f.main.id, f.admin, [a]);
  const outsiderIssue = await createIssue(other.id, f.outsider, [sameName, hiddenCatalogue]);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Только для руководителей', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + hiddenIssue.key + '/security', 'PUT', {levelId: level.id}), 204);

  const plain = await response<{items: QueryIssue[]}>(await f.request(f.viewer, '/query/search?' + new URLSearchParams({
    q: 'component = ' + a,
  })), 200);
  assert.deepEqual(plain.items.map(item => item.key), [both.key]);

  const search = (q: string, actor = f.viewer) =>
    f.request(actor, '/query/search?' + new URLSearchParams({q, columns: 'key,component'}));
  const rows = async (q: string, actor = f.viewer) => {
    const {items} = await response<{items: QueryIssue[]}>(await search(q, actor), 200);
    return items.map(({key, values}) => [key, values?.component]);
  };
  assert.deepEqual(await rows('component = ' + JSON.stringify(label.toLowerCase())), [[both.key, [label, 'Зона выдачи']]]);
  assert.deepEqual(await rows('component = ' + JSON.stringify(label), f.outsider), [[outsiderIssue.key, [label, 'Закрытый архив']]]);
  assert.deepEqual(await rows('component = ' + b + ' ORDER BY component'), [
    [both.key, [label, 'Зона выдачи']], [archived.key, ['Зона выдачи']],
  ]);
  const page = new URLSearchParams({q: 'component = ' + b + ' ORDER BY component', limit: '1'});
  const scan = () => f.request(f.viewer, '/query/search?' + page);
  const firstPage = await response<{items: QueryIssue[]; count: number; nextCursor: string}>(await scan(), 200);
  assert.deepEqual(firstPage.items.map(item => item.key), [both.key]);
  assert.equal(firstPage.count, 2);
  assert.ok(firstPage.nextCursor);
  page.set('cursor', firstPage.nextCursor);
  const lastPage = await response<{items: QueryIssue[]; count: number; nextCursor: null}>(await scan(), 200);
  assert.deepEqual(lastPage.items.map(item => item.key), [archived.key]);
  assert.equal(lastPage.count, 2);
  assert.equal(lastPage.nextCursor, null);

  assert.deepEqual(await rows('component IN componentsLeadByUser()', f.member), [[both.key, [label, 'Зона выдачи']]]);
  assert.deepEqual(await rows('component IN componentsLeadByUser("Ведущий Карандашей")'), [[both.key, [label, 'Зона выдачи']]]);
  assert.deepEqual(await rows('component NOT IN componentsLeadByUser("' + f.member.id + '")'), [[archived.key, ['Зона выдачи']]]);
  assert.deepEqual(await rows('NOT component = ' + a), [[archived.key, ['Зона выдачи']]]);
  assert.deepEqual(await rows('component IS EMPTY'), [[empty.key, null]]);
  assert.deepEqual(await rows('component IN componentsLeadByUser("' + f.outsider.id + '")'), []);

  const suggestions = async (actor: typeof f.viewer) =>
    response<{options: {value: string; label: string}[]}>(await f.request(actor, '/query/suggestions?field=component'), 200);
  const metadata = await response<{fields: {name: string; functions?: string[]}[]}>(
    await f.request(f.viewer, '/query/suggestions'), 200,
  );
  assert.deepEqual(metadata.fields.find(field => field.name === 'component')?.functions, ['componentsLeadByUser()']);
  assert.deepEqual((await suggestions(f.viewer)).options, [
    {value: a, label}, {value: b, label: 'Зона выдачи'},
  ]);
  assert.deepEqual((await suggestions(f.outsider)).options, [
    {value: sameName, label}, {value: hiddenCatalogue, label: 'Закрытый архив'},
  ]);
  for (const q of [
    'component = ' + hiddenCatalogue, 'component = ' + randomUUID(), 'component > ' + b,
    'component = componentsLeadByUser()', 'component IN componentsLeadByUser(a,b)',
    'component IN componentsLeadByUser("")', 'component IN membersOf(a)', 'component CHANGED', 'component = "\0"',
  ]) await rejected(await search(q), 400, 'TQL_INVALID');

  const noLead = await addComponent(f.main.id, 'Ожидает руководителя', null);
  const leadless = await createIssue(f.main.id, f.admin, [noLead]);
  assert.deepEqual(await rows('component NOT IN componentsLeadByUser("' + f.member.id + '") ORDER BY rank'), [
    [archived.key, ['Зона выдачи']], [leadless.key, ['Ожидает руководителя']],
  ]);

  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin'] WHERE action='components.view'");
  assert.deepEqual(await rows('component IN componentsLeadByUser("Ведущий Карандашей")'), []);
  assert.deepEqual((await suggestions(f.viewer)).options, []);
  const visible = await rows('key = ' + both.key);
  assert.deepEqual(visible, [[both.key, null]]);
  await rejected(await search('component = ' + a), 400, 'TQL_INVALID');
});

test('componentsLeadByUser reports that at most one user can be supplied', async t => {
  const f = await issueFixture(t);
  const query = '/query/search?' + new URLSearchParams({q: 'component IN componentsLeadByUser(Архивариус, Ведущий)'});
  const error = async () => (await response<{error: {code: string; message: string; details: {reason: string}}}>(
    await f.request(f.viewer, query), 400,
  )).error;
  const ru = await error();
  assert.equal(ru.code, 'TQL_INVALID');
  assert.match(ru.message, /^componentsLeadByUser принимает не больше одного пользователя \(/u);
  await f.db.pool.query("UPDATE users SET language='en' WHERE id=$1", [f.viewer.id]);
  const en = await error();
  assert.equal(en.details.reason, ru.details.reason);
  assert.match(en.message, /^componentsLeadByUser accepts at most one user \(/u);
});
