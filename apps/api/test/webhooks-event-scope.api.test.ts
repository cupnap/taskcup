import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {eventSchemas, projectFanoutEventNames, webhookEventSchema, webhookEventScope} from '@taskcup/shared';
import {z} from 'zod';
import {issueFixture, rejected, response} from './issues-fixture';

// Fields every variant of an event payload carries.
function payloadFields(schema: z.ZodTypeAny): string[] {
  let current: z.ZodTypeAny = schema;
  for (let unwrap = 0; unwrap < 10; unwrap++) {
    const inner = (current._def as {innerType?: z.ZodTypeAny; schema?: z.ZodTypeAny});
    if (!inner.innerType && !inner.schema) break;
    current = inner.innerType ?? inner.schema!;
  }
  if (current instanceof z.ZodObject) return Object.keys(current.shape as object);
  if (current instanceof z.ZodUnion || current instanceof z.ZodDiscriminatedUnion)
    return (current.options as z.ZodTypeAny[]).map(payloadFields).reduce((common, fields) => common.filter(field => fields.includes(field)));
  return [];
}

test('every webhook event is a site or a project event, and a project event names its projects', () => {
  const fanout = new Set<string>(projectFanoutEventNames);
  const unscoped = webhookEventSchema.options.filter(event => webhookEventScope(event) === 'project' && !fanout.has(event) &&
    !payloadFields(eventSchemas[event as keyof typeof eventSchemas]).includes('projectId'));
  assert.deepEqual(unscoped, []);
});

test('project webhooks refuse every site event and keep project events', async t => {
  const f = await issueFixture(t);
  const receiver = createServer((_req, res) => res.writeHead(204).end());
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => receiver.close(() => resolve())));
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const allowlist = process.env.OUTBOUND_ALLOWLIST;
  t.after(() => {
    if (allowlist === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = allowlist;
  });
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  const path = '/projects/' + f.main.id + '/webhooks';
  const hook = (events: string[]) => f.request(f.admin, path, 'POST', {
    name: 'Отгрузки склада', url: 'http://127.0.0.1:' + address.port + '/warehouse', events,
  });
  const site = webhookEventSchema.options.filter(event => webhookEventScope(event) === 'site');
  for (const event of ['ai.settings.changed', 'export.settings.changed', 'issue-config.catalogue.changed', 'directory-sync.completed'])
    assert.ok(site.includes(event as typeof site[number]), event);
  for (const event of site) await rejected(await hook([event]), 400, 'WEBHOOK_EVENT_SCOPE');
  await response(await hook(['issue.created', 'issue-config.project.changed']), 201);
});
