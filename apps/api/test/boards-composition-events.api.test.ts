import assert from 'node:assert/strict';
import { test } from 'node:test';
import { io } from 'socket.io-client';
import type { Board, DeliveredEvent, Page, WebhookDelivery } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';
import { deliveries, until, webhookPath, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';

test('private board events stay out of project sockets, webhook payloads and delivery journals', async t => {
  withWebhookEnv(t);
  const receiver = await webhookReceiver(t, ({reply}) => reply.writeHead(204).end());
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='webhook.project.manage'");
  const {item: subscription} = await response<{item: {id: string}}>(await f.request(f.viewer, webhookPath(f), 'POST', {
    name: 'Получатель событий доски', url: receiver.url, events: ['board.changed', 'board.deleted'],
  }), 201);
  const socket = io(new URL(f.base).origin, {
    transports: ['websocket'], autoConnect: false, timeout: 2000, reconnection: false,
    extraHeaders: {cookie: f.viewer.cookie, origin: 'http://taskcup.test'},
  });
  t.after(() => { socket.disconnect(); });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
    socket.connect();
  });
  assert.deepEqual(await socket.timeout(2000).emitWithAck('project.subscribe', {projectId: f.main.id}), {ok: true});
  const live: DeliveredEvent[] = [];
  socket.on('project.event', (event: DeliveredEvent) => live.push(event));
  const withBoardId = (id: string) => live.some(event => 'boardId' in event.payload && event.payload.boardId === id);
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Закрытая проверка перевозчика', q: 'project = SHIP', share: {kind: 'private'},
  }), 201);
  const boards = '/projects/' + f.main.id + '/boards';
  const privateBoard = await response<Board>(await f.request(f.admin, boards, 'POST', {
    name: 'Конфиденциальная проверка', kind: 'kanban', filterId: filter.id,
  }), 201);
  const marker = await response<Board>(await f.request(f.admin, boards, 'POST', {name: 'Сверка поставщиков', kind: 'kanban'}), 201);
  await until(() => withBoardId(marker.id) || undefined, 'WebSocket project marker was not delivered');
  assert.equal(withBoardId(privateBoard.id), false);
  await until(() => receiver.requests.some(({body}) => body.objects.some(object => object.kind === 'board' && object.id === marker.id)) || undefined,
    'Webhook project marker was not delivered');
  assert.doesNotMatch(JSON.stringify(receiver.requests.map(({body}) => body)), new RegExp(privateBoard.id));
  assert.equal((await deliveries(f, subscription.id)).filter(({status}) => status === 'skipped').length, 1);
  const route = '/boards/' + privateBoard.id;
  await response(await f.request(f.admin, '/query/filters/' + filter.id, 'PATCH', {share: {kind: 'all'}}), 200);
  await response(await f.request(f.admin, route, 'PATCH', {
    version: privateBoard.version, name: privateBoard.name, columns: privateBoard.columns, swimlanes: privateBoard.swimlanes,
  }), 200);
  await until(() => withBoardId(privateBoard.id) || undefined, 'Shared board was not delivered over WebSocket');
  const shared = await until(() => receiver.requests.find(({body}) => body.objects.some(object => object.kind === 'board' && object.id === privateBoard.id)),
    'Shared board was not delivered over webhook');
  assert.deepEqual(shared.body.objects, [{kind: 'board', id: privateBoard.id, projectId: f.main.id}]);
  const journal = webhookPath(f) + '/' + subscription.id + '/deliveries';
  const page = () => f.request(f.viewer, journal).then(r => response<Page<WebhookDelivery>>(r, 200));
  const delivered = (await page()).items.find(({eventId}) => eventId === shared.body.id);
  assert.ok(delivered);
  await response(await f.request(f.admin, '/query/filters/' + filter.id, 'PATCH', {share: {kind: 'private'}}), 200);
  await rejected(await f.request(f.viewer, journal + '/' + delivered.id), 404, 'NOT_FOUND');
  live.length = 0;
  await response(await f.request(f.admin, route, 'DELETE'), 204);
  await response(await f.request(f.admin, '/boards/' + marker.id, 'DELETE'), 204);
  await until(() => live.some(event => event.type === 'board.deleted' && event.payload.boardId === marker.id) || undefined,
    'WebSocket deletion marker was not delivered');
  assert.equal(withBoardId(privateBoard.id), false);
  await until(() => receiver.requests.some(({body}) => body.event === 'board.deleted' &&
    body.objects.some(object => object.kind === 'board' && object.id === marker.id)) || undefined,
  'Webhook deletion marker was not delivered');
  assert.ok((await page()).items.every(({eventId}) => eventId !== shared.body.id));
  assert.equal(receiver.requests.filter(({body}) => body.objects.some(object => object.kind === 'board' && object.id === privateBoard.id)).length, 1);
});
