import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {dashboardCreateSchema, dashboardSystemUpdateSchema, dashboardUpdateSchema,
  dashboardLayoutBodyBytes, documentByteLength, documentLimits, type Dashboard} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const receivingDocument = {
  type: 'doc', version: 1,
  content: Array.from({length: 246}, (_, index) => ({
    type: 'paragraph',
    content: [{type: 'text', text: 'Накладная ' + (8400 + index) + ' · приёмка и сверка', marks: [{
      type: 'link',
      attrs: {href: 'https://inventory.example.test/' + 'expeditions/europe/east/warehouse-04/inbound/'.repeat(40) +
        'confirmed-delivery-manifests/order-' + (8400 + index) + '/annexes/pallets-and-container-reconciliation'},
    }]}],
  })),
};
const baseLayout = {name: 'Операции склада · одна колонка на смену', columns: 3};
const fullLayout = Array.from({length: 24}, (_, index) => ({
  id: randomUUID(), kind: 'richText', column: index % 3, document: receivingDocument,
}));
const mixedLayout = fullLayout.map((widget, index) => index < 11 ? widget : ({
  id: widget.id, column: widget.column, kind: 'spacer', height: 48,
}));

test('every dashboard layout write saves and rearranges 24 widgets, including near-limit rich text', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const size = documentByteLength(receivingDocument);
  assert.ok(size > documentLimits.maxBytes * 0.9 && size <= documentLimits.maxBytes, String(size));
  const control = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', baseLayout), 201);
  const system = await response<Dashboard>(await f.request(f.admin, '/dashboards/system'), 200);
  const outcomes: string[] = [];
  for (const widgets of [fullLayout, mixedLayout]) {
    const create = dashboardCreateSchema.parse({...baseLayout, widgets});
    const moved = create.widgets.map(widget => ({...widget, column: (widget.column + 1) % 3})).reverse();
    for (const [method, path, body, status, current] of [
      ['POST', '/dashboards', create, 201, null],
      ['PATCH', '/dashboards/' + control.id, dashboardUpdateSchema.parse({version: control.version, widgets: moved}), 200, control],
      ['PATCH', '/dashboards/system', dashboardSystemUpdateSchema.parse({version: system.version, columns: 3, widgets: moved}), 200, system],
    ] as const) {
      let bytes = documentByteLength(body);
      let res: Response;
      if (method === 'POST' && widgets === fullLayout) {
        // Legal trailing JSON whitespace fills the remainder of this route's byte budget.
        const padding = ' '.repeat(dashboardLayoutBodyBytes - bytes);
        bytes += padding.length;
        res = await fetch(f.base + path, {method, body: JSON.stringify(body) + padding,
          headers: {cookie: f.admin.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
        });
      } else res = await f.request(f.admin, path, method, body);
      const description = `${method} ${path.replace(control.id, ':dashboardId')} (${bytes} bytes)`;
      const json = await res.json();
      t.diagnostic(`${description}: HTTP ${res.status}, ${json.error?.code ?? json.widgets?.length + ' widgets'}`);
      if (res.status !== status) {
        outcomes.push(`${description}: expected ${status}, got ${res.status} ${json.error?.code}: ${json.error?.message}`);
        continue;
      }
      if (current) current.version = json.version;
      const saved = await response<Dashboard>(await f.request(f.admin, '/dashboards/' + json.id), 200);
      assert.deepEqual(saved.widgets, body.widgets);
    }
  }
  assert.deepEqual(outcomes, []);
});

test('dashboard layout validation keeps individual document and gadget limits', async t => {
  const f = await issueFixture(t);
  const widget = fullLayout[0]!;
  const oversized = {...receivingDocument, content: [...receivingDocument.content, ...receivingDocument.content.slice(0, 40)]};
  await rejected(await f.request(f.admin, '/dashboards', 'POST', {...baseLayout, widgets: [{...widget, document: oversized}]}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, '/dashboards', 'POST', {...baseLayout,
    widgets: [...fullLayout.map(({id, column}) => ({id, column, kind: 'spacer'})), {id: randomUUID(), column: 0, kind: 'spacer'}],
  }), 400, 'INVALID_INPUT');
});
