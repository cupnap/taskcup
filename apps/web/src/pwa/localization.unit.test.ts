import {readFile} from 'node:fs/promises';
import {offlineLeaseSchema, supportedLocales} from '@taskcup/shared';
import {expect, it} from 'vitest';
import {deniedDocument} from '../../network-denial';
import {selectPackMessages, standaloneLanguagePacks} from '../../pwa-language-packs';

it('preserves every profile language in an offline lease', () => {
  for (const language of supportedLocales) {
    const lease = offlineLeaseSchema.safeParse({
      userId: '00000000-0000-4000-8000-000000000001',
      expiresAt: null, issueIds: [], issues: [], language, theme: 'light',
    });
    expect(lease.success, language).toBe(true);
  }
});

it('projects only standalone messages from a bundled language pack', async () => {
  const german = await readFile(new URL('../i18n/packs/de.ts', import.meta.url), 'utf8');
  const messages = selectPackMessages(german, /^(?:pwa\.|notifications\.change\.)/);
  expect(messages['pwa.title']).toBeTruthy();
  expect(messages['notifications.change.commented']).toBeTruthy();
  expect(messages['notifications.title']).toBeUndefined();
  expect(messages['boards.title']).toBeUndefined();
});

it('renders the network denial in Spanish and defaults to English', () => {
  expect(deniedDocument('fr;q=0.2, es-MX;q=0.8, en;q=0.5')).toContain('El acceso desde esta red está bloqueado');
  expect(deniedDocument(undefined)).toContain('Access from this network is blocked');
  expect(deniedDocument('ru-RU')).toContain('Доступ из этой сети закрыт');
  for (const locale of supportedLocales) expect(deniedDocument(locale)).toContain('lang="' + locale + '"');
});

it('bundles standalone offline and notification copy in every language', async () => {
  for (const namespace of ['virtual:taskcup-offline-messages', 'virtual:taskcup-push-messages'] as const) {
    const packs: Record<string, Record<string, string>> = await standaloneLanguagePacks(namespace);
    expect(Object.keys(packs).sort()).toEqual([...supportedLocales].sort());
    for (const locale of supportedLocales) {
      expect(Object.keys(packs[locale]!)).toEqual(expect.arrayContaining(Object.keys(packs.en!)));
    }
  }
});
