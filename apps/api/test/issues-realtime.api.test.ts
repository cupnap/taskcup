import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner } from '@nestjs/core';
import * as issuesModule from '../src/modules/issues';
import { AccessService } from '../src/core';
import { io } from 'socket.io-client';
import type { DeliveredEvent, FormTemplate, Issue, IssueActivityItem, IssueAttachment, IssueComment, IssueForm, IssueHistory, IssueLink, IssueOptions, Page, SubscriptionReply, Worklog } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';
import { configure as configureApproval, pending as pendingApproval } from './approval-common';

test('issue events use issue visibility and carry changed fields to room readers', async (t) => {
  const {base, db, admin, viewer, outsider, main, request, list} = await issueFixture(t);
  const issue = await response<Issue>(
    await request(admin, list, 'POST', {title:'Согласовать доставку до открытия склада'}), 201,
  );
  function socket(cookie: string) {
    const client = io(new URL(base).origin, {
      transports: ['websocket'], reconnection: false, autoConnect: false, timeout: 2000,
      extraHeaders: {cookie, origin: 'http://taskcup.test'},
    });
    t.after(() => {client.disconnect();});
    return client;
  }
  const visible = socket(viewer.cookie);
  const blocked = socket(outsider.cookie);
  await Promise.all([visible, blocked].map((client) => new Promise<void>((resolve, reject) => {
    client.once('connect', resolve);
    client.once('connect_error', reject);
    client.connect();
  })));
  const subscribe = (client: typeof visible): Promise<SubscriptionReply> =>
    client.timeout(2000).emitWithAck('project.subscribe', {projectId: main.id});
  assert.deepEqual(await subscribe(visible), {ok: true});
  const denial = await subscribe(blocked);
  assert.ok('error' in denial && denial.error.code === 'NOT_FOUND');
  const events: DeliveredEvent[] = [];
  const outside: DeliveredEvent[] = [];
  visible.on('project.event', (event: DeliveredEvent) => {events.push(event);});
  blocked.on('project.event', (event: DeliveredEvent) => {outside.push(event);});
  function next(type: DeliveredEvent['type']) {
    return new Promise<DeliveredEvent>((resolve, reject) => {
      const deadline = setTimeout(() => {
        visible.off('project.event', receive);
        reject(Error('Missing issue event ' + type));
      }, 3000);
      function receive(event: DeliveredEvent) {
        if (event.type !== type || !('issueId' in event.payload) || event.payload.issueId !== issue.id) return;
        clearTimeout(deadline);
        visible.off('project.event', receive);
        resolve(event);
      }
      visible.on('project.event', receive);
    });
  }
  const unknown = randomUUID();
  const update = next('issue.updated');
  await db.transaction(async (tx) => {
    tx.publish({type:'issue.updated', payload: {projectId: main.id, issueId: unknown, fields: ['title']}});
  });
  const target = '/issues/' + issue.key;
  await response(await request(admin, target, 'PATCH', {labels:['регламент'], title:'Проверить регламент доставки'}), 200);
  const updated = await update;
  assert.equal(updated.type, 'issue.updated');
  assert.deepEqual(new Set(updated.payload.fields), new Set(['title', 'labels']));
  assert.ok(!events.some((event) => 'issueId' in event.payload && event.payload.issueId === unknown));
  assert.deepEqual(outside, []);
  const deletion = next('issue.deleted');
  await response(await request(admin, target, 'DELETE'), 204);
  assert.equal((await deletion).type, 'issue.deleted');
  await rejected(await request(viewer, target), 404, 'NOT_FOUND');
});

test('discovered issue read routes enforce visibility and return identical missing issue bodies', async (t) => {
  const fixture = await issueFixture(t);
  const {app, db, base, admin, member, viewer, outsider, user, request, list, main, project, options} = fixture;
  const {review} = await configureApproval(fixture);
  const issue = await response<Issue>(
    await request(admin, list, 'POST', {title: 'Уточнить дату отправления партии', statusId:review.id}), 201,
  );
  const approval = await pendingApproval(fixture,issue.key);
  assert.ok(approval);
  await response(await request(member,'/issues/'+issue.key+'/approvals/'+approval.id+'/decision','POST',{decision:'decline'}),201);
  const comment = await response<IssueComment>(await request(admin, '/issues/' + issue.key + '/comments', 'POST', {
    body: 'Закрыли спорный интервал выдачи.',
  }), 201);
  const issuePath = '/issues/' + issue.key;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=', 'base64',
  );
  const data = new FormData();
  data.append('file', new Blob([Uint8Array.from(png)], {type: 'image/png'}), 'Схема разгрузки.png');
  const attachment = await response<IssueAttachment>(await fetch(base + '/issues/' + issue.key + '/attachments', {
    method: 'POST',
    headers: {cookie: admin.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1'},
    body: data,
  }), 201);
  let thumbnailStatus = attachment.thumbnailStatus;
  const deadline = performance.now() + 5000;
  while (thumbnailStatus === 'pending' && performance.now() < deadline) {
    await delay(35);
    const meta = await response<IssueAttachment>(await request(viewer, issuePath + '/attachments/' + attachment.id + '/meta'), 200);
    thumbnailStatus = meta.thumbnailStatus;
  }
  assert.equal(thumbnailStatus, 'ready');
  const worklog = await response<Worklog>(await request(member, issuePath + '/worklogs', 'POST', {
    seconds: '45m', startedAt: '2026-11-25T21:30:00Z', comment: 'Проверил пломбу перед отправкой',
  }), 201);
  const runner = await user('Инспектор Отправки');
  await db.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'member')", [main.id, runner.id]);
  const {statuses} = await response<IssueOptions>(await request(runner, options), 200);
  const working = statuses.find(({category}) => category === 'in_progress')!;
  const peerProject = await project('PEER', runner);
  await db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [peerProject.id, viewer.id]);
  const peerIssue = await response<Issue>(await request(runner, '/projects/' + peerProject.id + '/issues', 'POST', {
    title: 'Проверить показания датчика',
  }), 201);
  const rule = await response<{id: string; name: string}>(await request(admin, '/projects/' + main.id + '/automation/rules', 'POST', {
    name: 'Сверить регламент отгрузки', enabled: true, trigger: {kind: 'manual'}, steps: [{kind: 'comment', body: 'Регламент проверен'}],
  }), 201);
  const propertyKey = 'dispatch';
  await response(await request(admin, issuePath + '/properties/' + propertyKey, 'PUT', {dock: 'Северный'}), 201);
  const remoteLink = await response<{id: string}>(await request(admin, issuePath + '/remote-links', 'POST', {
    globalId: 'warehouse-dispatch-92', object: {url: 'https://warehouse.example.test/dispatch/92', title: 'Задание на выдачу'},
  }), 201);
  const fieldId = randomUUID();
  const template = await response<FormTemplate>(await request(admin, '/projects/' + main.id + '/forms', 'POST', {
    name: 'Проверка отгрузки', typeId: issue.typeId, access: 'limited',
    fields: [{id: fieldId, label: 'Название задачи', kind: 'text', mapping: 'title', required: true}],
  }), 201);
  const attachedForm = await response<IssueForm>(await request(admin, issuePath + '/forms', 'POST', {
    templateId: template.id, version: template.version, answers: {[fieldId]: issue.title},
  }), 201);
  // The viewer retains the card. A persisted security level hides it from the administrator,
  // while the injected visibility policy independently hides it from the project member.
  const level = await response<{id:string}>(await request(admin,'/projects/'+main.id+'/permission-levels','POST',{
    name:'Для согласующих',principals:['role:viewer','role:member'],
  }),201);
  await db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:member') WHERE action='permissions.security'");
  await response(await request(member,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  const restore = issuesModule.registerIssueVisibility((access: AccessService, actor, deleted) => {
    const visible = issuesModule.defaultIssueVisibility(access, actor, deleted);
    return actor.id === member.id
      ? {sql: 'SELECT i.* FROM (' + visible.sql + ') i WHERE i.id <> $' + (visible.values.length + 1),
        values: [...visible.values, issue.id]}
      : visible;
  });
  t.after(restore);
  const metadataPaths = (target: Function): string[] => {
    const path: string | string[] = Reflect.getMetadata(PATH_METADATA, target) ?? '';
    return Array.isArray(path) ? path : [path];
  };
  const scanner = new MetadataScanner();
  const routes = new Set<string>();
  for (const {metatype, instance} of app.get(DiscoveryService).getControllers()) {
    if (!metatype || !instance) continue;
    const prototype = Object.getPrototypeOf(instance);
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[name];
      if (Reflect.getMetadata(METHOD_METADATA, handler) !== RequestMethod.GET) continue;
      for (const prefix of metadataPaths(metatype)) {
        for (const suffix of metadataPaths(handler)) {
          const path = ('/' + prefix + '/' + suffix).replaceAll(/\/{2,}/g, '/').replace(/\/$/, '');
          if (/^\/(?:projects\/:projectId\/issue|issues(?:\/|$))/.test(path)) routes.add(path);
        }
      }
    }
  }
  assert.ok(routes.size >= 14, 'discover the registered issue reads');
  const {id:archiveJobId} = await response<{id:string}>(await request(admin,
    '/projects/' + main.id + '/issue-ops/archive/bulk','POST',{tql:'project = SHIP'}),202);
  const parameters: Record<string, string> = {
    projectId: main.id, issueId: issue.id, attachmentId: attachment.id,
    commentId: comment.id, requestedCommentId: comment.id, kind: 'commit',
    propertyKey, remoteLinkId: remoteLink.id, externalLinkId: remoteLink.id,
    archiveJobId, worklogId:worklog.id, responseId: attachedForm.id, approvalId:approval.id, format: 'xlsx',
  };
  const resolve = (path: string, key: string) => path.replaceAll(/:(\w+)/g, (_, name: string) => {
    const parameter = name === 'issueKey' ? key : parameters[name];
    assert.ok(parameter, 'provide a fixture for :' + name);
    return parameter;
  });
  for (const route of routes) {
    await t.test(route, async () => {
      const basePath = resolve(route, issue.key);
      const peerRead = route.includes('/peer-site-sync/') && !route.endsWith('/bindings');
      const editorRead = route.includes('/ide/') || route.endsWith('/incidents/sentry');
      // Source access state belongs to project administrators, so it is read on the project the runner leads.
      const sourceAccess = route.endsWith('/project-source-access');
      const query = route === '/issues/search' ? '?q=' + encodeURIComponent(issue.title)
        : route.endsWith('/transition-fields') ? '?statusId=' + working.id
        : route.endsWith('/field-versions') ? '?fields=title' : '';
      const path = basePath + query;
      if (route.endsWith('/issue-ops/placement')) {
        await response(await request(viewer,path + '?typeId=' + issue.typeId),200);
        await rejected(await request(viewer,path + '?typeId=мусор'),400,'INVALID_INPUT');
        await rejected(await request(outsider,path + '?typeId=' + issue.typeId),404,'NOT_FOUND');
        return;
      }
      if (route.endsWith('/archive/export')) {
        const csv = await request(viewer,path);
        assert.equal(csv.status,200);
        assert.match(await csv.text(),/^Ключ задачи,Название,Дата архивации\r\n/);
        await rejected(await request(viewer,path + '?unexpected=мусор'),400,'INVALID_INPUT');
        await rejected(await request(outsider,path),404,'NOT_FOUND');
        return;
      }
      if (route.endsWith('/issue-ops/trash') || route.includes('/archive/jobs/')) {
        await response(await request(admin,path),200);
        await rejected(await request(admin,path + '?unexpected=мусор'),400,'INVALID_INPUT');
        for (const actor of [member,viewer]) await rejected(await request(actor,path),403,'FORBIDDEN');
        await rejected(await request(outsider,path),404,'NOT_FOUND');
        return;
      }
      if (route.endsWith('/share/recipients')) {
        await rejected(await request(viewer,path),403,'FORBIDDEN');
        await db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='issue-ops.share'");
      }
      if (route.endsWith('/issue-config/usage')) {
        for (const actor of [admin, member, viewer, outsider])
          await rejected(await request(actor, path), 403, 'FORBIDDEN');
        await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [outsider.id]);
        try {
          await response(await request(outsider, path), 200);
          await rejected(await request(outsider, path + '?unexpected=мусор'), 400, 'INVALID_INPUT');
        } finally {
          await db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1', [outsider.id]);
        }
        return;
      }
      if (route.endsWith('/issue-config')) {
        await response(await request(admin, path), 200);
        await rejected(await request(admin, path + '?unexpected=мусор'), 400, 'INVALID_INPUT');
        for (const actor of [member, viewer]) await rejected(await request(actor, path), 403, 'FORBIDDEN');
        await rejected(await request(outsider, path), 404, 'NOT_FOUND');
        await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [outsider.id]);
        try {
          await response(await request(outsider, path), 200);
        } finally {
          await db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1', [outsider.id]);
        }
        return;
      }
      if (route.endsWith('/issue-mentions')) {
        const actual = await response<Page<{id: string}>>(await request(member, path), 200);
        assert.ok(actual.items.some(({id}) => id === viewer.id));
        await rejected(await request(member, path + '?unexpected=мусор'), 400, 'INVALID_INPUT');
        await rejected(await request(viewer, path), 403, 'FORBIDDEN');
        await rejected(await request(outsider, path), 404, 'NOT_FOUND');
        return;
      }
      if (route.endsWith('/mention-access/candidates')) {
        const query = '?q=' + encodeURIComponent('Гобеленов');
        await rejected(await request(viewer, path + query), 403, 'FORBIDDEN');
        await db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='issue.comment'");
        try {
          const {items} = await response<Page<{id: string}>>(await request(viewer, path + query), 200);
          assert.deepEqual(items.map(({id}) => id), [outsider.id]);
          await rejected(await request(viewer, path + '?unexpected=мусор'), 400, 'INVALID_INPUT');
          const missing = await response(await request(viewer, resolve(route, 'SHIP-999999') + query), 404);
          for (const actor of [outsider, member, admin])
            assert.deepEqual(await response(await request(actor, path + query), 404), missing);
          await rejected(await request(viewer, resolve(route, 'мусор') + query), 400, 'INVALID_INPUT');
        } finally {
          await db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='issue.comment'");
        }
        return;
      }
      const manualRules = route.endsWith('/automation/rules');
      const reader = manualRules || editorRead || sourceAccess ? runner : viewer;
      if (manualRules || editorRead || sourceAccess) await rejected(await request(viewer, path), 403, 'FORBIDDEN');
      const readablePath = peerRead || sourceAccess ? resolve(route, peerIssue.key) + query : path;
      const visible = await request(reader, readablePath);
      assert.equal(visible.status, 200);
      if (manualRules) {
        const page = await response<Page<{id: string; name: string; inputs: unknown[]}>>(visible, 200);
        assert.deepEqual(page.items, [{id: rule.id, name: rule.name, inputs: []}]);
      } else if (route.endsWith('/thumbnail')) {
        assert.equal(visible.headers.get('content-type'), 'image/webp');
        assert.equal(Buffer.from(await visible.arrayBuffer()).toString('ascii', 8, 12), 'WEBP');
      } else if (route.endsWith('/:worklogId')) {
        const entry = await response<Worklog>(visible, 200);
        assert.equal(entry.id, worklog.id);
        assert.equal(entry.comment, worklog.comment);
        assert.equal(entry.seconds, 2700);
      } else if (route.endsWith('/:approvalId/participants')) {
        const {items} = await response<Page<{id:string}>>(visible,200);
        assert.ok(items.some(person => person.id===viewer.id));
        await rejected(await request(viewer,path.replace(approval.id,'мусор')),400,'INVALID_INPUT');
      } else if (route.endsWith('/forms/:responseId/export/:format')) {
        assert.equal(visible.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        assert.equal(Buffer.from(await visible.arrayBuffer()).toString('ascii', 0, 2), 'PK');
        await rejected(await request(reader, path.replace(attachedForm.id, 'мусор')), 400, 'INVALID_INPUT');
        await rejected(await request(reader, path.replace(/xlsx$/, 'мусор')), 400, 'INVALID_INPUT');
      } else {
        await visible.arrayBuffer();
      }
      await rejected(await request(reader, readablePath + (query ? '&' : '?') + 'unexpected=мусор'), 400, 'INVALID_INPUT');
      if (route.includes(':issueKey')) {
        const missing = await request(member, resolve(route, 'SHIP-999999') + query);
        assert.equal(missing.status, 404);
        const body = await missing.text();
        for (const actor of [outsider, member, admin, ...peerRead ? [reader] : []]) {
          const hidden = await request(actor, path);
          assert.equal(hidden.status, 404);
          assert.equal(await hidden.text(), body);
        }
        await rejected(await request(member, resolve(route, 'мусор') + query), 400, 'INVALID_INPUT');
      } else if (route === '/issues/search' || route.endsWith('/issues')) {
        const empty = {items: [], nextCursor: null};
        for (const actor of [member,admin]) assert.deepEqual(await response(await request(actor, path), 200), empty);
        if (route === '/issues/search') assert.deepEqual(await response(await request(outsider, path), 200), empty);
        else {
          await rejected(await request(outsider, path), 404, 'NOT_FOUND');
          assert.deepEqual(await response(await request(member, path + '?ids=' + issue.id), 200), empty);
          await rejected(await request(viewer, path + '?ids=мусор'), 400, 'INVALID_INPUT');
        }
      } else {
        await rejected(await request(outsider, path), 404, 'NOT_FOUND');
        // Project metadata remains available to project members and contains no issue fields.
        assert.deepEqual(await response(await request(member, path), 200), await response(await request(viewer, path), 200));
      }
    });
  }
});

test('related issue reads obey custom visibility', async (t) => {
  const {request, member, viewer, list, options} = await issueFixture(t);
  const {types} = await response<IssueOptions>(await request(member, options), 200);
  const create = async (title: string, fields: Record<string, unknown> = {}) =>
    response<Issue>(await request(member, list, 'POST', {title, ...fields}), 201);
  const path = (issue: Issue, segment = '') => '/issues/' + issue.key + segment;
  const epic = await create('Перевести доставку на новый терминал', {typeId: types.find((type) => type.epic)!.id});
  const child = await create('Подготовить реестр допусков', {parentId: epic.id});
  const subject = await create('Перебронировать окна выдачи');
  const subtask = await create('Сверить резервные пропуска', {
    typeId: types.find((type) => type.subtask)!.id, parentId: subject.id,
  });
  const linked = await create('Уточнить сроки передачи ключей');
  await response(await request(member, path(subject), 'PATCH', {parentId: epic.id}), 200);
  await response(await request(member, path(subject, '/links'), 'POST', {type: 'blocks', targetKey: linked.key}), 201);

  const hidden = new Set<string>();
  t.after(issuesModule.registerIssueVisibility((access, actor, includeDeleted) => {
    const visible = issuesModule.defaultIssueVisibility(access, actor, includeDeleted);
    return actor.id === viewer.id && hidden.size
      ? {sql: `SELECT i.* FROM (${visible.sql}) i WHERE i.id <> ALL(string_to_array($${visible.values.length + 1}, ',')::uuid[])`,
        values: [...visible.values, [...hidden].join(',')]}
      : visible;
  }));
  const read = async <T>(route: string) => response<T>(await request(viewer, route), 200);
  await t.test('children', async () => {
    const readChildren = async () => (await read<Page<Issue>>(path(epic, '/children'))).items.map(({id}) => id);
    hidden.clear();
    assert.deepEqual(await readChildren(), [child.id, subject.id]);
    hidden.add(child.id);
    assert.deepEqual(await readChildren(), [subject.id]);
  });
  await t.test('subtasks', async () => {
    const readSubtasks = async () => (await read<Page<Issue>>(path(subject, '/subtasks'))).items.map(({id}) => id);
    hidden.clear();
    assert.deepEqual(await readSubtasks(), [subtask.id]);
    hidden.add(subtask.id);
    assert.deepEqual(await readSubtasks(), []);
  });
  await t.test('links', async () => {
    const readLinks = async () => (await read<Page<IssueLink>>(path(subject, '/links'))).items.map(({issue}) => issue.id);
    hidden.clear();
    assert.deepEqual(await readLinks(), [linked.id]);
    hidden.add(linked.id);
    assert.deepEqual(await readLinks(), []);
  });
  await t.test('parent route', async () => {
    hidden.clear();
    assert.equal((await read<Issue>(path(subject, '/parent'))).id, epic.id);
    hidden.add(epic.id);
    assert.equal(await read(path(subject, '/parent')), null);
  });
  await t.test('parent in detail', async () => {
    hidden.clear();
    assert.equal((await read<Issue>(path(subject))).parentId, epic.id);
    hidden.add(epic.id);
    assert.equal((await read<Issue>(path(subject))).parentId, null);
  });
  await t.test('parent in list', async () => {
    const readParent = async () => (await read<Page<Issue>>(list + '?ids=' + subject.id)).items[0]?.parentId;
    hidden.clear();
    assert.equal(await readParent(), epic.id);
    hidden.add(epic.id);
    assert.equal(await readParent(), null);
  });
  const feeds = {
    history: async () => (await read<Page<IssueHistory>>(path(subject, '/history'))).items,
    activity: async () => (await read<Page<IssueActivityItem>>(path(subject, '/activity')))
      .items.flatMap((item) => item.kind === 'history' ? [item.history] : []),
  };
  for (const [name, readHistory] of Object.entries(feeds)) {
    await t.test(name + ' hides related issue references', async () => {
      hidden.clear();
      const visible = await readHistory();
      assert.equal(visible.find(({field}) => field === 'parentId')?.after, epic.key);
      assert.deepEqual(visible.find(({field}) => field === 'link')?.after, {kind: 'blocks', key: linked.key});
      hidden.add(epic.id);
      hidden.add(linked.id);
      const filtered = await readHistory();
      assert.equal(filtered.some(({field}) => field === 'link'), false);
      assert.equal(filtered.some(({field, after}) => field === 'parentId' && after !== null), false);
      assert.ok([epic, linked].every(({key, id}) =>
        !JSON.stringify(filtered).includes(key) && !JSON.stringify(filtered).includes(id)));
    });
  }
});

test('a global priority retirement refreshes project subscribers without exposing catalogue configuration', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const route = '/admin/issue-config/priorities';
  const source = await response<{id: string}>(await f.request(f.outsider, route, 'POST',
    {name: 'Согласовать въезд до закрытия терминала'}), 201);
  const options = await response<IssueOptions>(await f.request(f.viewer, f.options), 200);
  const target = options.priorities.find(priority => priority.isDefault)!;
  await response(await f.request(f.member, f.list, 'POST',
    {title: 'Повторно согласовать въезд перевозчика', priorityId: source.id}), 201);

  const client = io(new URL(f.base).origin, {
    transports: ['websocket'], reconnection: false, autoConnect: false, timeout: 2000,
    extraHeaders: {cookie: f.viewer.cookie, origin: 'http://taskcup.test'},
  });
  t.after(() => {client.disconnect();});
  await new Promise<void>((resolve, reject) => {
    client.once('connect', resolve);
    client.once('connect_error', reject);
    client.connect();
  });
  assert.deepEqual(await client.timeout(2000).emitWithAck('project.subscribe', {projectId: f.main.id}), {ok: true});
  const event = new Promise<DeliveredEvent>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('Project did not receive the catalogue invalidation')), 3500);
    client.on('project.event', (message: DeliveredEvent) => {
      if (message.type !== 'issue-config.project.changed') return;
      clearTimeout(deadline);
      resolve(message);
    });
  });
  await response(await f.request(f.outsider, route + '/' + source.id + '?replacementId=' + target.id, 'DELETE'), 202);
  const notified = await event;
  assert.deepEqual(notified.payload, {projectId: f.main.id, actorId: f.outsider.id});
  const {rows} = await f.db.pool.query('SELECT type FROM outbox_events WHERE id=$1', [notified.id]);
  assert.deepEqual(rows, [{type: 'issue-config.catalogue.changed'}]);
});
