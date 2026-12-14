import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import type { Issue, WebhookCreate, WebhookObject, WebhookPayload, WebhookSubscription } from '@taskcup/shared';
import { webhookPayloadSchema } from '@taskcup/shared';
import { issueFixture, response } from '../issues-fixture';

export type WebhookFixture = Awaited<ReturnType<typeof issueFixture>>;
export type Received = {path: string; body: WebhookPayload; time: number; reply: ServerResponse};

export function webhookIssueId(object: WebhookObject | undefined) {
  return object?.kind === 'issue' ? object.id : undefined;
}

export function withWebhookEnv(t: TestContext, overrides: Record<string, string> = {}) {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries({OUTBOUND_ALLOWLIST:'127.0.0.1', ...overrides})) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

export async function webhookReceiver(t: TestContext, handle: (request: Received) => void) {
  const requests: Received[] = [];
  const invalid: string[] = [];
  const server = createServer((req, reply) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: WebhookPayload;
      try {
        body = webhookPayloadSchema.parse(JSON.parse(text));
      } catch {
        invalid.push(req.url ?? '');
        reply.writeHead(422).end();
        return;
      }
      const request = {path:req.url ?? '/', body, time:performance.now(), reply};
      requests.push(request);
      handle(request);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.deepEqual(invalid, [], 'all receiver requests conform to the versioned payload schema');
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {requests, url: 'http://127.0.0.1:' + address.port};
}

export const webhookPath = (f: WebhookFixture) => '/projects/' + f.main.id + '/webhooks';

export async function subscribe(f: WebhookFixture, url: string, options: Partial<WebhookCreate> = {}) {
  const {item} = await response<{item: WebhookSubscription}>(await f.request(f.admin, webhookPath(f), 'POST', {
    name:'Выгрузка заявок на центральный склад', url, events:['issue.updated'], ...options,
  }), 201);
  return item;
}

export async function createIssue(f: WebhookFixture, title: string, extra: object = {}) {
  return response<Issue>(await f.request(f.admin, f.list, 'POST', {title, ...extra}), 201);
}

export async function updateIssue(f: WebhookFixture, key: string, change: object) {
  return response<Issue>(await f.request(f.admin, '/issues/' + key, 'PATCH', change), 200);
}

type Delivery = {
  id: string; event_id: string; status: string; issue_ids: string[]; attempt_count: number; error_code: string | null;
};
export async function deliveries(f: WebhookFixture, subscriptionId: string) {
  return (await f.db.pool.query<Delivery>(
    `SELECT id,event_id,status,issue_ids,attempt_count,error_code FROM webhook_deliveries
     WHERE subscription_id=$1 ORDER BY sequence`, [subscriptionId],
  )).rows;
}

export async function until<T>(read: () => T | undefined | Promise<T | undefined>, description: string, timeout = 5000): Promise<T> {
  const deadline = performance.now() + timeout;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await delay(20);
  } while (performance.now() < deadline);
  throw Error(description);
}
