import assert from 'node:assert/strict';
import test from 'node:test';
import type {Actor} from '@taskcup/shared';
import type {AccessService, Database, EventBus} from '../src/core';
import {formatIssueExtensionHistory} from '../src/modules/issues/extensions';
import {MailNotices} from '../src/modules/mail/notices';
import {SiteExportNotices} from '../src/modules/site-export/notices';
import '../src/modules/site-export/project-worker';

const id = '00000000-0000-4000-8000-000000000001';
const actor: Actor = {id, sysadmin: true, sessionId: '', language: 'de'};
const client = {query: async () => ({rows: [{owner_id: id, project_id: null}]})} as unknown as Parameters<MailNotices['render']>[3];

test('site export notices use the recipient language', async () => {
  const db = {} as Database;
  const bus = {subscribe: () => () => {}} as unknown as EventBus;
  const access = {can: async () => true} as unknown as AccessService;
  const mail = new MailNotices(db);
  const notices = new SiteExportNotices(db, bus, access, mail);
  notices.onModuleInit();
  try {
    const backup = await mail.render('site-export.backup-failed', id, actor, client);
    assert.equal(backup?.subject, 'Taskcup-Backup fehlgeschlagen');
    assert.match(backup?.text ?? '', /Backup-Verlauf/);
    const imported = await mail.render('site-export.import-completed', id, actor, client);
    assert.equal(imported?.subject, 'Taskcup-Projektübertragung abgeschlossen');
    const persian = await mail.render('site-export.backup-failed', id, {...actor, language: 'fa'}, client);
    assert.match(persian?.html ?? '', /<html lang="fa" dir="rtl">/);
  } finally {
    notices.onModuleDestroy();
  }
});

test('project import history translates the recorded value', async () => {
  const [history] = await formatIssueExtensionHistory([{field: 'siteProjectImport', before: null, after: true}],
    {issueId: id, actor, client});
  assert.equal(history?.afterText, 'Importiert');
});
