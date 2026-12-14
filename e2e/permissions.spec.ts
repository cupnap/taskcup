import {saveEvidenceScreenshot} from './screenshots';
import { type Page } from '@playwright/test';
import type { Issue, Project } from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';

async function capture(page: Page, screen: string, includeDark = false) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await page.evaluate(() => document.fonts.ready);
    const overflow = await page.evaluate(() =>
      document.documentElement.scrollWidth > window.innerWidth
        ? [...document.querySelectorAll('main *,header *')]
            .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
            .map((el) => el.tagName + '.' + el.className)
            .slice(0, 12)
        : [],
    );
    expect(overflow).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    for (const theme of includeDark ? ['light', 'dark'] as const : ['light'] as const) {
      await page.emulateMedia({colorScheme: theme});
      await saveEvidenceScreenshot(page, 'permissions-' + screen + '-' + width + (includeDark ? '-' + theme : '') + '.png', {
        animations: 'disabled'
      });
    }
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.emulateMedia({colorScheme: 'light'});
}

test('a Russian administrator configures and explains access and selects issue security', async ({
  page,
  baseURL,
  browser,
  administrator: account,
}) => {
  const { request } = page;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const headers = await signIn(request, account, baseURL!);
  const created = await request.post('/api/projects', {
    headers,
    data: { key: projectKey('LOGS'), name: 'Логистика поставок' },
  });
  expect(created.status()).toBe(201);
  const project = (await created.json()) as Project;
  const area = '/projects/' + project.id;
  const work = await request.post('/api' + area + '/issues', {
    headers,
    data: { title: 'Согласовать новые тарифы перевозчика' },
  });
  expect(work.status()).toBe(201);
  const issue = (await work.json()) as Issue;
  await page.goto('/admin/permissions');
  await expect(page.getByRole('heading', { name: 'Матрица прав' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByRole('button',{name:'Изменить · Изменение задач',exact:true})).toBeVisible();
  await page.getByLabel('Название новой схемы').fill('Команда логистики');
  await page.getByRole('button', { name: 'Создать копию' }).click();
  const scheme = page.getByLabel('Схема прав', { exact: true });
  await expect(scheme.locator('option:checked')).toHaveText('Команда логистики');
  const schemeId = await scheme.inputValue();
  await page.getByRole('button', { name: 'Изменить · Изменение задач', exact: true }).click();
  await page.getByLabel('Тип получателя').selectOption('author');
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  const updated = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith('/permissions/schemes/' + schemeId),
  );
  await page.getByRole('button', { name: 'Сохранить изменения' }).click();
  expect((await updated).status()).toBe(200);
  await expect(page.locator('.perm-cell .perm-token').filter({ hasText: 'Автор задачи' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await capture(page, 'schemes');
  await page.locator('#main').getByRole('link', { name: 'Группы и роли' }).click();
  await page.getByLabel('Название', { exact: true }).fill('Координаторы поставок');
  await page.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Координаторы поставок', exact: true })).toBeVisible();
  const members = page.getByRole('heading', { name: 'Участники группы', exact: true }).locator('xpath=..');
  await members.getByLabel('Поиск · Пользователь', { exact: true }).fill(account.name);
  await expect(members.getByLabel('Пользователь', { exact: true }).locator('option', { hasText: account.name })).toHaveCount(1);
  await members.getByLabel('Пользователь', { exact: true }).selectOption({ label: account.name });
  await members.getByRole('button', { name: 'Добавить', exact: true }).click();
  await expect(members.locator('.perm-records li').filter({ hasText: account.name })).toBeVisible();
  await capture(page, 'directory');
  await page.getByRole('button', { name: 'Роли проекта' }).click();
  await page.getByLabel('Название', { exact: true }).fill('Согласующий');
  await page.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(page.locator('.perm-records')).toContainText('Согласующий');
  await page.goto(area + '/settings/permissions');
  await page.getByLabel('Схема прав', { exact: true }).selectOption(schemeId);
  await page.getByRole('button', { name: 'Назначить схему' }).click();
  await expect(page.getByText('Автор задачи', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Назначения ролей' }).click();
  await page.getByLabel('Роль', { exact: true }).selectOption({ label: 'Согласующий' });
  await page.getByLabel('Тип получателя').selectOption('group');
  await page.getByLabel('Группа', { exact: true }).selectOption({ label: 'Координаторы поставок' });
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  await expect(page.locator('.perm-records')).toContainText('Согласующий');
  await capture(page, 'project-roles');
  await page.getByRole('link', { name: 'Уровни безопасности' }).click();
  await page.getByRole('button', { name: 'Создать уровень' }).click();
  await page.getByLabel('Название', { exact: true }).fill('Внутренние тарифы');
  await page.getByLabel('Роль', { exact: true }).selectOption({ label: 'Администратор' });
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  await page.getByRole('button', { name: 'Сохранить изменения' }).click();
  await expect(page.locator('.perm-records')).toContainText('Внутренние тарифы');
  await capture(page, 'project-levels');
  await page.getByRole('link', { name: 'Права', exact: true }).click();
  await page.getByRole('button', { name: 'Проверить право', exact: true }).click();
  await page.getByLabel('Поиск · Пользователь', { exact: true }).fill(account.name);
  await expect(page.getByLabel('Пользователь', { exact: true }).locator('option', { hasText: account.name })).toHaveCount(1);
  await page.getByLabel('Пользователь', { exact: true }).selectOption({ label: account.name });
  await page.getByLabel('Действие', { exact: true }).selectOption('issue.edit');
  await page.getByLabel('Ключ или ID задачи (необязательно)').fill(issue.key);
  await page.locator('form').getByRole('button', { name: 'Проверить право' }).click();
  await expect(page.getByRole('heading', { name: 'Доступ разрешён' })).toBeVisible();
  await capture(page, 'explain', true);
  await page.goto('/browse/' + issue.key);
  const level = page.getByLabel('Уровень безопасности', { exact: true });
  const viewer = {
    name: 'Пример Приглашённого',
    email: uniqueEmail('permissions-viewer'),
    password: 'Пароль-для-теста-492',
  };
  const invitation = await request.post('/api/invites', {
    headers,
    data: { email: viewer.email, name: viewer.name },
  });
  expect(invitation.status()).toBe(201);
  const { url, userId } = (await invitation.json()) as { url: string; userId: string };
  const context = await browser.newContext({ baseURL });
  try {
    const secondary = await context.newPage();
    expect(
      (
        await context.request.post('/api/invites/accept', {
          headers,
          data: {
            token: new URL(url).searchParams.get('token'),
            password: viewer.password,
          },
        })
      ).status(),
    ).toBe(204);
    expect(
      (
        await request.post('/api' + area + '/members', { headers, data: { userId, role: 'viewer' } })
      ).status(),
    ).toBe(201);
    expect(
      (
        await context.request.post('/api/auth/login', {
          headers,
          data: { email: viewer.email, password: viewer.password },
        })
      ).status(),
    ).toBe(200);
    await secondary.goto('/browse/' + issue.key);
    await expect(secondary.getByText(issue.title, { exact: true })).toBeVisible();
    const changed = page.waitForResponse(
      (r) => r.request().method() === 'PUT' && r.url().endsWith('/security'),
    );
    await level.selectOption({ label: 'Внутренние тарифы' });
    expect((await changed).status()).toBe(204);
    await expect(secondary.getByText(issue.title, { exact: true })).toHaveCount(0);
    await expect(secondary.locator('main').getByRole('alert')).toHaveText(
      'Запись не найдена или недоступна.',
    );
  } finally {
    await context.close();
  }
  await expect(level.locator('option:checked')).toHaveText('Внутренние тарифы');
  await level.scrollIntoViewIfNeeded();
  await capture(page, 'issue-level');
  expect(errors).toEqual([]);
});
