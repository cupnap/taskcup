import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { io } from 'socket.io-client';
import type { AuditEntry, DeliveredEvent, Page, SubscriptionReply } from '@taskcup/shared';
import { issueFixture, response, type IssueTestUser } from './issues-fixture';

export async function editorFixture(t: TestContext) {
  const f = await issueFixture(t);
  const settings = '/projects/' + f.main.id + '/editor-settings';
  const templates = '/projects/' + f.main.id + '/checklist-templates';

  async function listen(person: IssueTestUser, projectId = f.main.id) {
    const client = io(new URL(f.base).origin, {
      transports: ['websocket'], reconnection: false, autoConnect: false, timeout: 2000,
      extraHeaders: {cookie: person.cookie, origin: 'http://taskcup.test'},
    });
    t.after(() => {client.disconnect();});
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('connect_error', reject);
      client.connect();
    });
    const reply: SubscriptionReply = await client.timeout(2000).emitWithAck('project.subscribe', {projectId});
    const events: DeliveredEvent[] = [];
    client.on('project.event', (event: DeliveredEvent) => {events.push(event);});
    function next(type: DeliveredEvent['type'], match: (event: DeliveredEvent) => boolean = () => true) {
      return new Promise<DeliveredEvent>((resolve, reject) => {
        // The outbox waits for the cluster-wide snapshot horizon, which parallel suites on the shared server hold back.
        const deadline = setTimeout(() => {
          client.off('project.event', receive);
          reject(Error('Missing event ' + type));
        }, 15000);
        function receive(event: DeliveredEvent) {
          if (event.type !== type || !match(event)) return;
          clearTimeout(deadline);
          client.off('project.event', receive);
          resolve(event);
        }
        client.on('project.event', receive);
      });
    }
    return {reply, events, next};
  }

  async function token(person: IssueTestUser, scopes: string[]) {
    const {secret} = await response<{secret: string}>(
      await f.request(person, '/profile/tokens', 'POST', {name: 'Интеграция редактора ' + scopes.join(' '), scopes}), 201,
    );
    return (path: string, method = 'GET', body?: unknown) => fetch(f.base + path, {
      method, headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function audit() {
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
    try {
      return await response<Page<AuditEntry>>(await f.request(f.admin, '/admin/audit?action=editor.manage&limit=100'), 200);
    } finally {
      await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1', [f.admin.id]);
    }
  }

  function raw(person: IssueTestUser, path: string, method: string, body: string) {
    return fetch(f.base + path, {
      method,
      headers: {cookie: person.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
      body,
    });
  }

  return {...f, settings, templates, listen, token, audit, raw};
}

export const auditFields = [
  'action', 'actorId', 'area', 'at', 'credentialId', 'details', 'event', 'id', 'ip', 'level', 'oauthClientId', 'oauthClientName', 'objectId', 'objectName', 'outcome',
  'pluginKey', 'projectId', 'userAgent', 'via',
];

export function assertAuditShape(entry: AuditEntry) {
  assert.deepEqual(Object.keys(entry).sort(), auditFields);
  assert.deepEqual(Object.keys(entry.details).sort(), ['method', 'route']);
  assert.equal(entry.area, 'system');
  assert.equal(entry.level, 'base');
}
