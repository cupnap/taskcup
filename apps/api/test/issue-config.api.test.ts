import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {supportedLocales, type Issue, type IssueConfigProject, type IssueOptions, type WorkflowState} from '@taskcup/shared';
import {waitForIssueConfigMigration} from './fixtures/issue-config-migration';
import {issueFixture, rejected, response} from './issues-fixture';

const root = '/admin/issue-config';
type Entry = {id: string; name: string; version: number};

test('global catalogues enforce administration, validation, audit and stable seeded defaults', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await rejected(await f.request(f.member, root + '/types'), 403, 'FORBIDDEN');
  const entries = await response<{items: Entry[]}>(await f.request(f.admin, root + '/types'), 200);
  assert.deepEqual(entries.items.map(item => item.name), ['Эпик', 'История', 'Задача', 'Баг', 'Подзадача']);
  const input = {name: 'Проверка отгрузки', description: 'Сверка со складом «Юг»', level: 'subtask', icon: 'check'};
  const created = await response<Entry>(await f.request(f.admin, root + '/types', 'POST', input), 201);
  assert.equal(created.name, input.name);
  await rejected(await f.request(f.admin, root + '/types', 'POST', {...input, name: ' '}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, root + '/types/' + randomUUID(), 'PATCH', {...input, version: 1}), 404, 'NOT_FOUND');
  const audit = await f.db.pool.query("SELECT object_id FROM audit_entries WHERE action='issue-config.manage'");
  assert.ok(audit.rows.some(row => row.object_id === created.id));
});

test('reusable project schemes scope types and priorities, defaults and subtask placement', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const types = await response<{items: Entry[]}>(await f.request(f.outsider, root + '/types'), 200);
  const ordinary = types.items.find(type => type.name === 'Задача')!;
  const child = await response<Entry>(await f.request(f.outsider, root + '/types', 'POST',
    {name: 'Сверка описи', level: 'subtask'}), 201);
  const typeScheme = await response<Entry>(await f.request(f.outsider, root + '/type-schemes', 'POST',
    {name: 'Доставка и склад', memberIds: [ordinary.id, child.id], defaultId: ordinary.id}), 201);
  const priority = await response<Entry>(await f.request(f.outsider, root + '/priorities', 'POST',
    {name: 'До конца смены', color: '#ad321d', icon: 'flag', position: 1}), 201);
  const priorityScheme = await response<Entry>(await f.request(f.outsider, root + '/priority-schemes', 'POST',
    {name: 'Складские приоритеты', memberIds: [priority.id], defaultId: priority.id}), 201);
  const second = await f.project('STOCK');
  const path = (id: string) => '/projects/' + id + '/issue-config';
  const selections = {typeSchemeId: typeScheme.id, prioritySchemeId: priorityScheme.id};
  await rejected(await f.request(f.viewer, path(f.main.id), 'PUT', selections), 403, 'FORBIDDEN');
  const stranger = await f.user('Складской диспетчер');
  const hidden = await f.request(stranger, path(f.main.id));
  const missing = await f.request(stranger, path(randomUUID()));
  assert.equal(hidden.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await hidden.json(), await missing.json());
  for (const project of [f.main, second])
    await response(await f.request(f.outsider, path(project.id), 'PUT', selections), 200);
  const options = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  assert.deepEqual(options.types.map(type => [type.name, type.subtask, type.isDefault]),
    [['Задача', false, true], ['Сверка описи', true, false]]);
  assert.deepEqual(options.priorities.map(p => [p.id, p.isDefault]), [[priority.id, true]]);
  const parent = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Разобрать расхождения в описи'}), 201);
  const subtask = options.types.find(type => type.subtask)!;
  const created = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Пересчитать палеты на рампе', typeId: subtask.id, parentId: parent.id}), 201);
  assert.equal(created.parentId, parent.id);
  assert.equal(created.priorityId, priority.id);
  await rejected(await f.request(f.member, f.list, 'POST',
    {title: 'Неизвестный приоритет', priorityId: randomUUID()}), 404, 'NOT_FOUND');
});

test('occupied scheme changes require compatible mappings and commit replacements with history', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const read = <T>(kind: string) => f.request(f.outsider, root + '/' + kind)
    .then(res => response<{items: T[]}>(res, 200)).then(page => page.items);
  const types = await read<Entry & {level: string}>('types');
  const standard = types.find(type => type.name === 'Задача')!;
  const child = types.find(type => type.level === 'subtask')!;
  const destination = await response<Entry>(await f.request(f.outsider, root + '/types', 'POST',
    {name: 'Обращение диспетчера', level: 'standard'}), 201);
  const priority = await response<Entry>(await f.request(f.outsider, root + '/priorities', 'POST',
    {name: 'До передачи маршрута', color: '#a13f24', position: 2}), 201);
  const typeInput = {name: 'Приём и выдача', memberIds: [destination.id, child.id], defaultId: destination.id};
  const priorityInput = {name: 'Смена склада', memberIds: [priority.id], defaultId: priority.id};
  const typeScheme = await response<Entry>(await f.request(f.outsider, root + '/type-schemes', 'POST', typeInput), 201);
  const priorityScheme = await response<Entry>(await f.request(f.outsider, root + '/priority-schemes', 'POST', priorityInput), 201);
  const before = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Перенести окно отгрузки после проверки пломбы', typeId: standard.id}), 201);
  const settings = '/projects/' + f.main.id + '/issue-config';
  const selection = {typeSchemeId: typeScheme.id, prioritySchemeId: priorityScheme.id,
    typeReplacements: {[standard.id]: destination.id}};
  await rejected(await f.request(f.outsider, settings, 'PUT', selection), 409, 'ISSUE_CONFIG_REPLACEMENT_REQUIRED');
  const rolledBack = await response<Issue>(await f.request(f.admin, '/issues/' + before.key), 200);
  assert.equal(rolledBack.typeId, before.typeId);
  assert.equal(rolledBack.priorityId, before.priorityId);
  assert.equal((await f.db.pool.query("SELECT 1 FROM outbox_events WHERE type='issue-config.project.changed'")).rowCount, 0);
  await rejected(await f.request(f.outsider, settings, 'PUT', {
    ...selection, typeReplacements: {[standard.id]: child.id}, priorityReplacements: {[before.priorityId]: priority.id},
  }), 409, 'ISSUE_CONFIG_INVALID_REPLACEMENT');
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.outsider, settings, 'PUT', {
    ...selection, priorityReplacements: {[before.priorityId]: priority.id},
  }), 200);
  await waitForIssueConfigMigration(f, migrationId);
  const moved = await response<Issue>(await f.request(f.member, '/issues/' + before.key), 200);
  assert.equal(moved.type.catalogueId, destination.id);
  assert.equal(moved.priorityId, priority.id);
  assert.equal(moved.statusId, before.statusId);
  const history = await f.db.pool.query(`SELECT field,old_value,new_value FROM issue_history
    WHERE issue_id=$1 ORDER BY field`, [before.id]);
  assert.deepEqual(history.rows, [
    {field: 'priorityId', old_value: before.priorityId, new_value: priority.id},
    {field: 'typeId', old_value: before.typeId, new_value: moved.typeId},
  ]);
  const results = await response<{count: number}>(await f.request(f.member, '/query/search?' + new URLSearchParams({
    q: 'type = "Обращение диспетчера" AND priority = "До передачи маршрута" ORDER BY priority',
  })), 200);
  assert.equal(results.count, 1);
  await rejected(await f.request(f.member, '/issues/' + before.key, 'PATCH', {typeId: standard.id}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, root + '/type-schemes/' + typeScheme.id, 'DELETE'), 409, 'ISSUE_CONFIG_IN_USE');
  await rejected(await f.request(f.outsider, root + '/priorities/' + priority.id, 'DELETE'), 409, 'ISSUE_CONFIG_IN_USE');
  await response(await f.request(f.member, f.list, 'POST', {title: 'Новое обращение', typeId: destination.id}), 201);
});

test('concurrent catalogue edits use one revision and an in-flight create is never left with a removed priority', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const draft = {name: 'К закрытию терминала', position: 2, color: '#39558a'};
  const item = await response<Entry>(await f.request(f.outsider, root + '/priorities', 'POST', draft), 201);
  const resource = root + '/priorities/' + item.id;
  const competingEdits = await Promise.all([
    f.request(f.outsider, resource, 'PATCH', {...draft, version: item.version, name: 'К концу смены'}),
    f.request(f.outsider, resource, 'PATCH', {...draft, version: item.version, name: 'К концу рабочего дня'}),
  ]);
  assert.deepEqual(competingEdits.map(res => res.status).sort(), [200, 409]);
  const winner = await response<Entry>(competingEdits.find(res => res.ok)!, 200);
  assert.equal(winner.version, item.version + 1);
  await rejected(competingEdits.find(res => !res.ok)!, 409, 'ISSUE_CONFIG_STALE');

  const race = await Promise.all([
    f.request(f.outsider, resource + '?version=' + winner.version, 'DELETE'),
    f.request(f.member, f.list, 'POST', {title: 'Смена приняла заявку на возврат', priorityId: item.id}),
  ]);
  if (race[0]!.status === 204) {
    await rejected(race[1]!, 404, 'NOT_FOUND');
    assert.ok(!(await response<IssueOptions>(await f.request(f.member, f.options), 200)).priorities.some(p => p.id === item.id));
  } else {
    await rejected(race[0]!, 409, 'ISSUE_CONFIG_IN_USE');
    assert.equal((await response<Issue>(race[1]!, 201)).priorityId, item.id);
  }
});

test('OpenAPI and API tokens use the declared system and project administration scopes', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const scoped = async (scopes: string[]) => response<{secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST',
    {name: 'Дежурная синхронизация', scopes}), 201);
  const auth = (secret: string, path: string, method = 'GET', body?: unknown) => fetch(f.base + path, {
    method,
    headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const readOnly = await scoped(['read']);
  const system = await scoped(['system:admin']);
  const projectAdmin = await scoped(['project:admin']);
  const project = '/projects/' + f.main.id + '/issue-config';
  await rejected(await auth(readOnly.secret, root + '/link-types'), 403, 'FORBIDDEN');
  await rejected(await auth(readOnly.secret, project), 403, 'FORBIDDEN');
  await response(await auth(system.secret, root + '/link-types'), 200);
  const config = await response<IssueConfigProject>(await auth(projectAdmin.secret, project), 200);
  const selection = {typeSchemeId: config.typeSchemeId, prioritySchemeId: config.prioritySchemeId};
  await rejected(await auth(projectAdmin.secret, project, 'PUT', selection), 403, 'FORBIDDEN');
  await response(await auth(system.secret, project, 'PUT', selection), 200);

  type Operation = {'x-token-scopes': string[]; responses: Record<string, unknown>};
  const spec = await response<{paths: Record<string, Record<string, Operation>>}>(
    await f.request(f.admin, '/openapi.json'), 200);
  assert.ok(spec.paths['/admin/issue-config/{kind}/{entryId}']?.patch);
  const removal = spec.paths['/admin/issue-config/{kind}/{entryId}']?.delete?.responses;
  assert.ok(removal?.['202']);
  assert.ok(removal?.['204']);
  assert.deepEqual(spec.paths['/projects/{projectId}/issue-config']?.put?.['x-token-scopes'], ['system:admin']);
  assert.deepEqual(spec.paths['/admin/issue-config/migrations/{migrationId}']?.get?.['x-token-scopes'], ['system:admin']);

});

test('administrators can retire occupied issue types and priorities with explicit replacements', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const before = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Ожидается акт сверки по доставке'}), 201);
  const fallbackType = await response<Entry>(await f.request(f.admin, root + '/types', 'POST',
    {name: 'Складское обращение', level: 'standard'}), 201);
  const fallbackPriority = await response<Entry>(await f.request(f.admin, root + '/priorities', 'POST',
    {name: 'До следующей инвентаризации'}), 201);
  for (const [kind, id, replacement] of [
    ['types', before.type.catalogueId!, fallbackType.id], ['priorities', before.priorityId, fallbackPriority.id],
  ]) {
    await rejected(await f.request(f.admin, root + '/' + kind + '/' + id, 'DELETE'), 409, 'ISSUE_CONFIG_IN_USE');
    const {migrationId} = await response<{migrationId: string}>(
      await f.request(f.admin, root + '/' + kind + '/' + id + '?replacementId=' + replacement, 'DELETE'), 202);
    await waitForIssueConfigMigration(f, migrationId, f.admin);
    await rejected(await f.request(f.admin, root + '/' + kind + '/' + id), 404, 'NOT_FOUND');
  }
  const moved = await response<Issue>(await f.request(f.member, '/issues/' + before.key), 200);
  assert.equal(moved.type.catalogueId, fallbackType.id);
  assert.equal(moved.priorityId, fallbackPriority.id);
  const newProject = await f.project('RECON');
  const created = await response<Issue>(await f.request(f.admin, '/projects/' + newProject.id + '/issues', 'POST',
    {title: 'Получить подпись контролёра'}), 201);
  assert.equal(created.type.catalogueId, fallbackType.id);
  assert.equal(created.priorityId, fallbackPriority.id);
});

test('type replacement initializes newly applicable required field defaults through the field registry', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const before = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Доставить оригинал акта на склад'}), 201);
  const type = await response<Entry>(await f.request(f.admin, root + '/types', 'POST',
    {name: 'Регистрация акта', level: 'standard'}), 201);
  const options = await response<IssueOptions>(await f.request(f.member,f.options),200);
  const local = options.types.find(item => item.catalogueId === type.id)!;
  const {id: fieldId} = await response<Entry>(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields', 'POST', {
    name: 'Ответственный участок', kind: 'text', typeIds: [local.id], required: true, defaultValue: 'Склад «Юг»',
  }), 201);
  const path = '/projects/' + f.main.id + '/issue-config';
  const config = await response<{prioritySchemeId: string}>(await f.request(f.admin, path), 200);
  const scheme = await response<Entry>(await f.request(f.admin, root + '/type-schemes', 'POST',
    {name: 'Акты отгрузок', memberIds: [type.id], defaultId: type.id}), 201);
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.admin, path, 'PUT', {
    typeSchemeId: scheme.id, prioritySchemeId: config.prioritySchemeId,
    typeReplacements: {[before.type.catalogueId!]: type.id},
  }), 200);
  await waitForIssueConfigMigration(f, migrationId, f.admin);
  const after = await response<Issue>(await f.request(f.member, '/issues/' + before.key), 200);
  assert.equal((after.extensions?.customFields as Record<string, unknown> | undefined)?.[fieldId], 'Склад «Юг»');
  assert.ok((await f.db.pool.query('SELECT 1 FROM issue_history WHERE issue_id=$1 AND field=$2', [before.id, 'customFields.' + fieldId])).rowCount);
});

test('type migration uses the selected destination status when the workflow changes', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const before = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Зафиксировать отправку палет'}),201);
  const replacement = await response<Entry>(await f.request(f.admin,root+'/types','POST',{name:'Разбор отправки',level:'standard'}),201);
  const project = '/projects/' + f.main.id;
  const workflow = project + '/workflow';
  const {live,version} = await response<WorkflowState>(await f.request(f.admin,workflow),200);
  const sourceStatusId = randomUUID();
  const base = live.workflows.find(flow => !flow.typeIds.length)!;
  const target = live.statuses.find(status => status.category === 'done')!;
  live.statuses.push({id:sourceStatusId,name:'На досмотре',category:'in_progress',color:'#2563eb'});
  live.workflows.push({...base,id:randomUUID(),name:'Досмотр партии',typeIds:[before.typeId],
    statusIds:[...base.statusIds,sourceStatusId],transitions:[...base.transitions,{from:null,to:sourceStatusId,name:'Начать досмотр'}]});
  const draft = await response<WorkflowState>(await f.request(f.admin,workflow+'/draft','PUT',{version,scheme:live}),200);
  await response(await f.request(f.admin,workflow+'/publish','POST',{version:draft.version}),200);
  await response(await f.request(f.member,'/issues/'+before.key,'PATCH',{statusId:sourceStatusId}),200);
  const config = await response<IssueConfigProject>(await f.request(f.admin,project+'/issue-config'),200);
  const catalogueId = before.type.catalogueId!;
  assert.ok(config.typeWorkflows[catalogueId]?.statusIds.includes(sourceStatusId));
  assert.ok(!config.defaultWorkflow.statusIds.includes(sourceStatusId));
  const {id} = await response<Entry>(await f.request(f.admin,root+'/type-schemes','POST',
    {name:'Отправка после досмотра',memberIds:[replacement.id],defaultId:replacement.id}),201);
  const selection = {version:config.version,typeSchemeId:id,prioritySchemeId:config.prioritySchemeId,
    typeReplacements:{[catalogueId]:replacement.id}};
  await rejected(await f.request(f.admin,project+'/issue-config','PUT',{
    ...selection,statusReplacements:{[catalogueId]:{[sourceStatusId]:sourceStatusId}},
  }),409,'ISSUE_CONFIG_INVALID_REPLACEMENT');
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.admin,project+'/issue-config','PUT',{
    ...selection,statusReplacements:{[catalogueId]:{[sourceStatusId]:target.id}},
  }),200);
  await waitForIssueConfigMigration(f, migrationId, f.admin);
  const after = await response<Issue>(await f.request(f.member,'/issues/'+before.key),200);
  assert.equal(after.statusId,target.id);
  assert.ok(after.resolvedAt);
  assert.equal((await f.db.pool.query(`SELECT new_value FROM issue_history WHERE issue_id=$1
    AND field='statusId' AND old_value=to_jsonb($2::text)`,[before.id,sourceStatusId])).rows[0]?.new_value,target.id);
});

test('replacing a handler issue type invalidates a leased mail snapshot and preserves its cursor', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const before = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const source = before.types.find(type => type.isDefault)!;
  const destination = await response<Entry>(await f.request(f.admin,root+'/types','POST',
    {name:'Заявка из почтового шлюза',level:'standard'}),201);
  const lease = randomUUID();
  const {rows: [handler]} = await f.db.pool.query<{id:string; inbox_version:string}>(
    `INSERT INTO mail_inbox_handlers(project_id,host,port,username,address,folder,error_folder,interval_seconds,
      enabled,create_issue,comment_on_reply,issue_type_id,unknown_sender,require_authentication,sender_limit_per_hour,
      uid_validity,acknowledged_uid,lease_id,lease_until)
     VALUES($1,'imap.example.test',993,'fixtures','fixtures@example.test','INBOX','Errors',30,
       false,true,true,$2,'reject',true,40,'285',91,$3,clock_timestamp()+interval '1 minute')
     RETURNING id,inbox_version`, [f.main.id,source.id,lease],
  );
  await response(await f.request(f.admin,root+'/types/'+source.catalogueId+'?replacementId='+destination.id,'DELETE'),204);
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const target = options.types.find(type => type.catalogueId === destination.id)!;
  const {rows:[updated]} = await f.db.pool.query(
    'SELECT issue_type_id,inbox_version,uid_validity,acknowledged_uid,lease_id,lease_until FROM mail_inbox_handlers WHERE id=$1',
    [handler!.id],
  );
  assert.deepEqual(updated, {issue_type_id:target.id,inbox_version:handler!.inbox_version, uid_validity:'285',
    acknowledged_uid:'91', lease_id:null, lease_until:null});
});


test('stock Story and Bug icons are stable across all 15 languages in an ordinary project', async t => {
  const f = await issueFixture(t);
  const {rows: types} = await f.db.pool.query<{key:string;id:string}>(`
    SELECT stock.key,t.id FROM issue_types t JOIN localization_stock_constants stock
      ON stock.kind='type' AND stock.canonical_name=t.name
    WHERE t.project_id=$1 AND stock.key IN ('story','bug') ORDER BY stock.key`,[f.main.id]);
  assert.equal(types.length,2);
  const keys = await Promise.all(types.map(async ({id,key}) => {
    const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{typeId:id,title:key}),201);
    return issue.key;
  }));
  const names = new Set<string>();
  for (const locale of supportedLocales) {
    await f.db.pool.query('UPDATE users SET language_preference=$2,language_inherited=false WHERE id=$1',[f.member.id,locale]);
    const issues = await Promise.all(keys.map(async key => response<Issue>(await f.request(f.member,'/issues/'+key),200)));
    assert.deepEqual(issues.map(issue => issue.type.icon),['bug','bookmark'],locale);
    names.add(issues[1]!.type.name);
  }
  assert.ok(names.size >= 10,[...names].join(', '));
});
