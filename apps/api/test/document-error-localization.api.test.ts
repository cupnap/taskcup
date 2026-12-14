import assert from 'node:assert/strict';
import {test} from 'node:test';
import {documentLimits, type Issue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

const table = (columns: number) => Array.from({length: columns}, (_, index) => '||Ящик 箱-' + (index + 1)).join('') + '||';

test('oversized Wiki tables return localized errors in descriptions and rich custom fields', async t => {
  const f = await issueFixture(t);
  const {id: fieldId} = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields', 'POST', {
    name: 'Погрузочная ведомость', kind: 'textarea',
  }), 201);
  const oversized = table(documentLimits.maxTableColumns + 1);
  for (const [language, message] of [
    ['ru', 'Таблица слишком большая.'], ['en', 'Table is too large'],
    ['de', 'Die Tabelle ist zu groß.'], ['ja', '表が大きすぎます。'],
  ] as const) {
    await t.test(language, async localeTest => {
      await response(await f.request(f.member, '/profile', 'PATCH', {name: 'Нина Новак', language, theme: 'dark'}), 200);
      const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Réception du cargo'}), 201);
      const path = '/issues/' + issue.key;
      const patches = {
        description: {description: oversized, descriptionVersion: issue.descriptionVersion},
        customField: {extensions: {customFields: {[fieldId]: oversized}}},
      };
      for (const [field, patch] of Object.entries(patches)) {
        await localeTest.test(field, async () => {
          const error = await response(await f.request(f.member, path, 'PATCH', patch), 400);
          assert.deepEqual(error, {error: {code: 'INVALID_INPUT', message}});
        });
      }

      const allowed = table(documentLimits.maxTableColumns);
      const saved = await response<Issue>(await f.request(f.member, path, 'PATCH', {
        description: allowed, descriptionVersion: issue.descriptionVersion,
        extensions: {customFields: {[fieldId]: allowed}},
      }), 200);
      assert.equal(saved.descriptionVersion, issue.descriptionVersion + 1);
      assert.equal(saved.descriptionDocument.content[0]?.type, 'table');
      const customFields = saved.extensions?.customFields as Record<string, Issue['descriptionDocument']> | undefined;
      assert.equal(customFields?.[fieldId]?.content[0]?.type, 'table');
    });
  }
});
