import {saveEvidenceScreenshot} from './screenshots';
import type { Locator, Page } from '@playwright/test';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';

async function capture(page: Page, name: string, target?: Locator) {
  const viewport = page.viewportSize()!;
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 1440 ? 960 : 844});
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      if (target) {
        await target.scrollIntoViewIfNeeded();
        await expect(target).toBeInViewport();
      }
      await expect.poll(() => page.evaluate(() => ({
        fits: document.documentElement.scrollWidth <= window.innerWidth,
        theme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits: true, theme: colorScheme});
      await saveEvidenceScreenshot(page, `security-schemes-${name}-ru-${width}-${colorScheme}.png`, {animations: 'disabled'});
    }
  }
  await page.setViewportSize(viewport);
  await page.emulateMedia({colorScheme: 'light'});
}

test('site administrator shares issue security levels and project administrator sees the assigned scheme', async ({
  administrator, page, browser, baseURL,
}) => {
  test.setTimeout(120_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const profile = await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, theme: 'system', language: 'ru'},
  });
  expect(profile.status(), await profile.text()).toBe(200);
  const key = projectKey('SECU');
  const created = await page.request.post('/api/projects', {
    headers, data: {key, name: 'Закрытая приёмка терминала'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {id: projectId} = await created.json() as {id: string};
  const project = '/projects/' + projectId;
  const settings = project + '/settings/security-levels';
  const name = 'Контроль доступа ' + key;
  const level = 'Служебная проверка';
  const levelDescription = 'Материалы проверки доступны администраторам проекта.';
  const localName = 'Закрытые накладные';
  const localLevel = await page.request.post('/api' + project + '/permission-levels', {
    headers, data: {name: localName, principals: ['role:admin']},
  });
  expect(localLevel.status(), await localLevel.text()).toBe(201);
  const {id: localId} = await localLevel.json() as {id: string};
  const issue = await page.request.post('/api' + project + '/issues', {
    headers, data: {title: 'Сверить расхождения в закрытой накладной'},
  });
  expect(issue.status(), await issue.text()).toBe(201);
  const {key: issueKey} = await issue.json() as {key: string};
  const issueSecurityPath = '/api/issues/' + issueKey + '/security';
  const restricted = await page.request.put(issueSecurityPath, {headers, data: {levelId: localId}});
  expect(restricted.status(), await restricted.text()).toBe(204);

  await page.goto('/projects');
  const entry = page.getByRole('navigation', {name: 'Администрирование'})
    .getByRole('link', {name: 'Схемы безопасности задач', exact: true});
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(page.getByRole('heading', {name: 'Схемы безопасности задач', exact: true})).toBeVisible();
  const create = page.getByRole('button', {name: 'Создать схему'});
  await create.focus();
  await create.press('Enter');
  const createDialog = page.getByRole('dialog', {name: 'Создать схему'});
  await expect(createDialog.getByLabel('Название', {exact: true})).toBeFocused();
  await createDialog.press('Escape');
  await expect(create).toBeFocused();
  await create.press('Enter');
  await createDialog.getByLabel('Название', {exact: true}).fill(name);
  await createDialog.getByLabel('Описание', {exact: true}).fill('Ограничивает доступ к результатам проверки терминала.');
  await capture(page, 'create');
  await createDialog.getByRole('button', {name: 'Создать', exact: true}).click();
  await expect(page.getByRole('heading', {name, exact: true})).toBeVisible();

  await page.getByRole('button', {name: 'Создать уровень'}).click();
  const levelDialog = page.getByRole('dialog', {name: 'Создать уровень'});
  await expect(levelDialog.getByLabel('Название', {exact: true})).toBeFocused();
  await levelDialog.getByLabel('Название', {exact: true}).fill(level);
  await levelDialog.getByLabel('Описание', {exact: true}).fill(levelDescription);
  await levelDialog.getByLabel('Роль', {exact: true}).selectOption('admin');
  await levelDialog.getByRole('button', {name: 'Добавить', exact: true}).click();
  await capture(page, 'level-editor');
  await levelDialog.getByRole('button', {name: 'Готово', exact: true}).click();
  await page.getByLabel('Уровень новых задач').selectOption({label: level});
  await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  await expect(page.getByText('Изменения сохранены', {exact: true})).toBeVisible();
  await capture(page, 'editor');
  await page.getByRole('link', {name: 'Схемы безопасности задач', exact: true}).last().click();
  await expect(page.getByRole('link', {name, exact: true})).toBeVisible();
  await capture(page, 'catalog');
  const copyName = name + ' — копия';
  await page.getByRole('button', {name: 'Копировать схему «' + name + '»', exact: true}).click();
  const copyDialog = page.getByRole('dialog', {name: 'Копировать схему'});
  await copyDialog.getByLabel('Название', {exact: true}).fill(copyName);
  await copyDialog.getByRole('button', {name: 'Создать', exact: true}).click();
  await expect(page.getByRole('heading', {name: copyName, exact: true})).toBeVisible();
  await expect(page.getByLabel('Уровень новых задач').locator('option:checked')).toHaveText(level);
  await page.getByRole('link', {name: 'Схемы безопасности задач', exact: true}).last().click();
  await page.getByRole('button', {name: 'Удалить схему «' + copyName + '»'}).click();
  const remove = page.getByRole('dialog', {name: 'Удалить схему «' + copyName + '»?'});
  await expect(remove.getByRole('button', {name: 'Отмена'})).toBeFocused();
  await remove.getByRole('button', {name: 'Удалить', exact: true}).click();
  await expect(remove).toHaveCount(0);
  await expect(page.getByRole('link', {name: copyName, exact: true})).toHaveCount(0);

  await page.goto(project + '/settings');
  await page.getByRole('navigation', {name: 'Настройки проекта', exact: true})
    .getByRole('link', {name: 'Уровни безопасности', exact: true}).click();
  await expect(page).toHaveURL(settings);
  await expect(page.getByRole('navigation', {name: 'Навигация проекта'})
    .getByRole('link', {name: 'Уровни безопасности', exact: true})).toHaveCount(0);
  await page.getByLabel('Выбрать схему').selectOption({label: name});
  await page.getByRole('button', {name: 'Назначить схему', exact: true}).click();
  const assignDialog = page.getByRole('dialog', {name: 'Назначить схему'});
  const confirm = assignDialog.getByRole('button', {name: 'Назначить схему', exact: true});
  await expect(confirm).toBeDisabled();
  await assignDialog.getByLabel('Замена для «' + localName + '»').selectOption({label: level});
  await capture(page, 'assignment');
  await confirm.click();
  await expect(page.getByText('Перенос завершён', {exact: true})).toBeVisible();
  await expect(page.getByText(level, {exact: true})).toBeVisible();
  await expect(page.getByText('По умолчанию', {exact: true})).toBeVisible();
  await expect(page.getByText(levelDescription, {exact: true})).toBeVisible();
  const currentSecurity = await page.request.get(issueSecurityPath);
  expect(currentSecurity.status(), await currentSecurity.text()).toBe(200);
  expect(await currentSecurity.json()).toMatchObject({level: {name: level}});
  await expect(page.getByRole('button', {name: 'Создать уровень'})).toHaveCount(0);
  await capture(page, 'project');

  const ordinary = {name: 'Пример Обычного Участника', email: uniqueEmail('security-project'), password: 'Длинный-Пароль-624'};
  const invite = await page.request.post('/api/invites', {headers, data: {name: ordinary.name, email: ordinary.email}});
  expect(invite.status(), await invite.text()).toBe(201);
  const {url, userId} = await invite.json() as {url: string; userId: string};
  const guestContext = await browser.newContext({baseURL, locale: 'ru-RU'});
  try {
    const token = new URL(url).searchParams.get('token');
    const accept = await guestContext.request.post('/api/invites/accept', {headers, data: {token, password: ordinary.password}});
    expect(accept.status(), await accept.text()).toBe(204);
    await signIn(guestContext.request, ordinary, baseURL!);
    const member = await page.request.post('/api' + project + '/members', {headers, data: {userId, role: 'member'}});
    expect(member.status(), await member.text()).toBe(201);
    const guest = await guestContext.newPage();
    await guest.goto(project + '/issues');
    const trigger = guest.getByRole('button', {name: 'Создать задачу', exact: true});
    await trigger.focus();
    await trigger.press('Enter');
    const creation = guest.getByRole('dialog', {name: 'Создать задачу'});
    await creation.getByLabel('Заголовок', {exact: true}).fill('Сообщить о расхождении в закрытой накладной');
    await creation.getByRole('button', {name: 'Создать задачу', exact: true}).click();
    const hidden = creation.getByRole('status').filter({hasText: 'скрыта уровнем безопасности'});
    await expect(hidden).toHaveText(new RegExp('Задача ' + key + '-[0-9]+ создана, но скрыта уровнем безопасности\\.'));
    await expect(hidden).toBeFocused();
    await expect(guest).toHaveURL(new RegExp(project + '/issues$'));
    await capture(guest, 'created-hidden', hidden);
    await creation.getByRole('button', {name: 'Закрыть', exact: true}).last().click();
    await expect(trigger).toBeFocused();
    const promote = await page.request.post('/api' + project + '/members', {headers, data: {userId, role: 'admin'}});
    expect(promote.status(), await promote.text()).toBe(201);
    await guest.goto(settings);
    await expect(guest.getByText(name, {exact: true})).toBeVisible();
    await expect(guest.getByRole('button', {name: 'Назначить схему'})).toHaveCount(0);
    await expect(guest.getByRole('button', {name: 'Создать уровень'})).toHaveCount(0);
    await capture(guest, 'project-read-only');
  } finally {
    await guestContext.close();
  }

  await page.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const issueDialog = page.getByRole('dialog', {name: 'Создать задачу'});
  const levelPicker = issueDialog.getByLabel('Уровень безопасности', {exact: true});
  await expect(levelPicker.locator('option:checked')).toHaveText('По схеме проекта · ' + level);
  await capture(page, 'create-issue', levelPicker);
  await levelPicker.selectOption('none');
  await issueDialog.getByLabel('Заголовок', {exact: true}).fill('Открытая задача для учёта поставки');
  const createdWithOverride = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api' + project + '/issues' && response.request().method() === 'POST');
  await issueDialog.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const override = await createdWithOverride;
  expect(override.status(), await override.text()).toBe(201);
  const {key: overrideKey} = await override.json() as {key: string};
  const overrideSecurity = await page.request.get('/api/issues/' + overrideKey + '/security');
  expect(overrideSecurity.status(), await overrideSecurity.text()).toBe(200);
  expect(await overrideSecurity.json()).toMatchObject({levelId: null, level: null});
  await page.goto(settings);

  const english = await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'en', theme: 'dark'},
  });
  expect(english.status(), await english.text()).toBe(200);
  await page.reload();
  await expect(page.getByLabel('Choose scheme')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});
