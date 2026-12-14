import { type Page } from '@playwright/test';
import { expect, projectKey, signIn, test } from './fixtures';
import { captureScreen } from './screen-audit';

test.use({trace: 'off', locale: 'ru-RU'});

const folder = 's2-screens';

async function screen(page: Page, path: string, name: string, ready: () => Promise<void>) {
  await page.goto(path);
  await ready();
  await captureScreen(page, folder, name);
}

async function dialog(page: Page, button: string, name: string) {
  await page.getByRole('button', {name: button, exact: true}).first().click();
  await expect(page.locator('dialog[open]').or(page.locator('main form')).first()).toBeVisible();
  await captureScreen(page, folder, name, ['light']);
}

test('integration settings screens stay Russian, readable and within 390 px in empty and first-use states', async ({page, baseURL, administrator}) => {
  test.setTimeout(240_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}})).status()).toBe(200);
  const project = await (await page.request.post('/api/projects', {
    headers, data: {key: projectKey('SCR'), name: 'Складской учёт и возвраты поставщикам'},
  })).json() as {id: string; key: string};
  const issue = await (await page.request.post('/api/projects/' + project.id + '/issues', {
    headers, data: {title: 'Сверить остатки после инвентаризации на центральном складе'},
  })).json() as {key: string};
  const base = '/projects/' + project.id;
  const heading = (text: string | RegExp) => async () => {
    await expect(page.getByRole('heading', {name: text}).first()).toBeVisible();
  };

  await screen(page, '/profile/tokens', 'profile-tokens', heading(/токен/i));
  await dialog(page, 'Создать токен', 'profile-tokens-create');
  await screen(page, '/admin/tokens', 'admin-tokens', heading(/токен/i));
  await screen(page, '/admin/service-accounts', 'service-accounts', heading(/учётк/i));
  await dialog(page, 'Создать учётку', 'service-accounts-create');
  await screen(page, '/admin/audit', 'audit', heading(/аудит/i));
  await screen(page, '/api-reference', 'api-reference', heading(/API/));
  await screen(page, '/admin/webhooks', 'admin-webhooks', heading('Вебхуки'));
  await dialog(page, 'Создать вебхук', 'admin-webhooks-create');
  await screen(page, '/admin/mail', 'admin-mail', heading(/почт/i));
  await screen(page, '/admin/mail/queue', 'admin-mail-queue', heading(/очеред/i));
  await screen(page, '/admin/git', 'admin-git', heading(/Git/));
  await dialog(page, 'Добавить подключение', 'admin-git-create');
  await screen(page, '/admin/plugins', 'admin-plugins', heading(/лагин/i));
  await dialog(page, 'Установить плагин', 'admin-plugins-install');
  await screen(page, '/profile', 'profile', heading(/рофиль/i));
  await screen(page, '/profile/security', 'profile-security', heading('Безопасность учётной записи'));
  await screen(page, '/admin/security', 'admin-security-policy', heading('Политика безопасности'));
  for (const [kind, title] of [
    ['types', 'Типы задач'], ['priorities', 'Приоритеты'], ['resolutions', 'Резолюции'], ['link-types', 'Типы связей'],
    ['type-schemes', 'Схемы типов задач'], ['priority-schemes', 'Схемы приоритетов'],
  ] as const) await screen(page, '/admin/issue-config/' + kind, 'admin-issue-config-' + kind, heading(title));
  await screen(page, base + '/settings/issue-config', 'project-issue-config', heading('Схемы задач'));
  await screen(page, base + '/settings/webhooks', 'project-webhooks', heading('Вебхуки'));
  await screen(page, base + '/settings/mail', 'project-mail-handlers', heading(/бработчик/i));
  await dialog(page, 'Добавить обработчик', 'project-mail-handlers-create');
  await screen(page, '/browse/' + issue.key, 'issue', heading(/Сверить остатки/));
  await screen(page, '/admin/integrations', 'integrations-overview', heading('Интеграции'));
  await page.goto('/browse/' + project.key + '-9999');
  await expect(page.getByRole('link', {name: 'Найти задачу в поиске'})).toBeVisible();
  await captureScreen(page, folder, 'issue-unavailable', ['light']);
});
