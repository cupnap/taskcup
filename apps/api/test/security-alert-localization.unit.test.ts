import assert from 'node:assert/strict';
import test from 'node:test';
import type {Actor} from '@taskcup/shared';
import {SecurityDetectDelivery} from '../src/modules/security-detect/delivery';

type Dependencies = ConstructorParameters<typeof SecurityDetectDelivery>;
type NoticeRenderer = Parameters<Dependencies[3]['register']>[1];

test('security alert email uses the recipient language', async () => {
  const recipient: Actor = {
    id: '00000000-0000-4000-8000-000000000001', sessionId: '', sysadmin: true, language: 'de',
  };
  let render: NoticeRenderer | undefined;
  const delivery = new SecurityDetectDelivery(
    {} as Dependencies[0],
    {subscribe: () => () => {}} as unknown as Dependencies[1],
    {can: async () => true} as unknown as Dependencies[2],
    {register: (_template: string, handler: NoticeRenderer) => {
      render = handler;
      return () => {};
    }} as unknown as Dependencies[3],
    {visibleAlert: async () => ({kind: 'massExport', status: 'open'})} as unknown as Dependencies[4],
  );
  const client = {
    query: async (sql: string) => ({rows: sql.includes('security_detect_settings')
      ? [{...recipient, enabled: true}] : [{value: 'https://example.test'}]}),
  } as unknown as Parameters<NoticeRenderer>[2];
  delivery.onModuleInit();
  assert.ok(render);
  const mail = await render(recipient, '00000000-0000-4000-8000-000000000002', client);
  assert.match(mail?.subject ?? '', /Sicherheitswarnung/);
  assert.match(mail?.text ?? '', /Massenexport/);
  assert.match(mail?.html ?? '', /Untersuchung öffnen/);
});
