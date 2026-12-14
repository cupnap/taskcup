import assert from 'node:assert/strict';
import test from 'node:test';
import type {Actor} from '@taskcup/shared';
import type {AccessService, Database} from '../src/core';
import {MailNotices} from '../src/modules/mail/notices';
import {PluginRequestNotices} from '../src/modules/plugins/requests';

test('plugin request notices translate the event and distinguish approval from rejection', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const actor: Actor = {id, sysadmin: true, sessionId: '', language: 'ja'};
  const mail = new MailNotices({} as Database);
  const access = {can: async () => true} as unknown as AccessService;
  const notices = new PluginRequestNotices(mail, access);
  const client = (status: string) => ({
    query: async () => ({rowCount: 1, rows: [{status}]}),
  }) as unknown as Parameters<MailNotices['render']>[3];

  notices.onModuleInit();
  try {
    const pending = await mail.render('plugins.request.pending', id, actor, client('pending'));
    assert.equal(pending?.subject, 'Taskcup の新しいプラグインリクエスト');
    const approved = await mail.render('plugins.request.decision', id, actor, client('approved'));
    assert.match(approved?.text ?? '', /承認/);
    const declined = await mail.render('plugins.request.decision', id, actor, client('declined'));
    assert.match(declined?.text ?? '', /却下/);
    const spanish = await mail.render('plugins.request.pending', id, {...actor, language: 'es'}, client('pending'));
    assert.equal(spanish?.subject, 'Nueva solicitud de complemento de Taskcup');
    const defaultNotice = await mail.render('plugins.request.pending', id, {...actor, language: undefined}, client('pending'));
    assert.equal(defaultNotice?.subject, 'New Taskcup plugin request');
    const russian = await mail.render('plugins.request.pending', id, {...actor, language: 'ru'}, client('pending'));
    assert.equal(russian?.subject, 'Новый запрос на плагин Taskcup');
  } finally {
    notices.onModuleDestroy();
  }
});
