import {saveEvidenceScreenshot} from './screenshots';
import { expect, type Page } from '@playwright/test';
import { test } from './test-artifacts';
import { setupCode } from './fixtures';

test.use({locale: 'ru'});

const admin = {
  name: 'Пример Владельца',
  email: 'workspace-owner@example.test',
  password: 'Длинный-Пароль-379',
};
const colleague = {
  name: 'Участник Проекта',
  email: 'project-member@example.test',
  password: 'Пароль-сотрудника-971',
};

async function capture(page: Page, screen: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.evaluate(() => document.fonts.ready);
      await expect
        .poll(() =>
          page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        )
        .toBe(true);
      await saveEvidenceScreenshot(page, screen + '-' + width + '-' + theme + '.png', {animations: 'disabled'});
    }
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.emulateMedia({ colorScheme: 'light' });
}
async function signIn(page: Page, person: typeof admin) {
  await page.goto('/login');
  await page.getByLabel('Электронная почта', { exact: true }).fill(person.email);
  await page.getByLabel('Пароль', { exact: true }).fill(person.password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page).toHaveURL(/\/projects\/?$/);
}
test('setup → sign in → project → invitation → member access → viewer restrictions', async ({
  page,
  browser,
  baseURL,
}) => {
  for (const [locale, language, button] of [
    ['sw', 'en', 'Create administrator'],
    ['es-ES', 'es', 'Crear administrador'],
  ] as const) {
    const context = await browser.newContext({baseURL, locale});
    try {
      const setup = await context.newPage();
      await setup.goto('/setup#code=' + encodeURIComponent(setupCode()));
      await expect(setup.getByRole('button', {name:button, exact:true})).toBeVisible();
      await expect(setup.locator('html')).toHaveAttribute('lang', language);
    } finally {
      await context.close();
    }
  }
  await page.goto('/setup#code=' + encodeURIComponent(setupCode()));
  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByLabel('Код установки')).toHaveValue(setupCode());
  await page.getByLabel('Имя', { exact: true }).fill(admin.name);
  await page.getByLabel('Email', { exact: true }).fill(admin.email);
  await page.getByLabel('Пароль', { exact: true }).fill(admin.password);
  await capture(page, 'setup');
  await page.getByRole('button', { name: 'Создать администратора' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await capture(page, 'login');
  await signIn(page, admin);
  await page.getByRole('link', { name: 'Создать проект' }).click();
  await page.getByLabel('Название', { exact: true }).fill('Мобильный кабинет');
  await page.getByLabel('Ключ', { exact: true }).fill('MOB');
  await page
    .getByLabel('Описание', { exact: true })
    .fill('Рабочее пространство команды мобильной разработки');
  await capture(page, 'new-project');
  await page.getByRole('button', { name: 'Создать проект' }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}\/?$/);
  const project = new URL(page.url()).pathname;
  await page.goto('/projects');
  await expect(page.getByText('Мобильный кабинет').first()).toBeVisible();
  await capture(page, 'projects');
  await page.goto('/admin/users');
  await expect(
    page.getByRole('heading', { name: 'Пользователи' }),
  ).toBeVisible();
  await capture(page, 'admin-users');
  await page.getByRole('button', { name: 'Пригласить пользователя' }).click();
  await page.getByLabel('Имя', { exact: true }).fill(colleague.name);
  await page.getByLabel('Электронная почта', { exact: true }).fill(colleague.email);
  const invitation = page.waitForResponse(
    (r) => r.url().endsWith('/api/invites') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Создать ссылку' }).click();
  const { userId } = (await (await invitation).json()) as { userId: string };
  const link = await page.getByLabel('Ссылка-приглашение').inputValue();
  await capture(page, 'invitation');
  await page.goto(project + '/members');
  const candidates = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname.endsWith('/candidates') &&
      url.searchParams.get('q') === 'Участник'
    );
  });
  await page
    .getByRole('searchbox', { name: 'Поиск по имени или почте' })
    .fill('Участник');
  expect((await candidates).ok()).toBe(true);
  await page.getByLabel('Пользователь', { exact: true }).selectOption(userId);
  await page.getByLabel('Роль', { exact: true }).selectOption('member');
  await page.getByRole('button', { name: 'Добавить участника' }).click();
  await expect(page.getByText(colleague.email, { exact: true })).toBeVisible();
  await capture(page, 'members');
  const member = await browser.newContext({ baseURL });
  try {
    const second = await member.newPage();
    await second.goto(link);
    await expect(second.getByLabel('Придумайте пароль')).toBeVisible();
    await capture(second, 'accept-invite');
    await second.getByLabel('Придумайте пароль').fill(colleague.password);
    await second.getByRole('button', { name: 'Принять приглашение' }).click();
    await expect(second).toHaveURL(/\/login$/);
    await signIn(second, colleague);
    await expect(second.getByText('Мобильный кабинет').first()).toBeVisible();
    await second.goto(project + '/members');
    await expect(
      second.getByText(colleague.email, { exact: true }),
    ).toBeVisible();
    await expect(
      second.getByRole('row').filter({ hasText: colleague.email }),
    ).toContainText('Участник');
    const updated = page.waitForResponse(
      (r) => r.url().endsWith('/members') && r.request().method() === 'POST',
    );
    await page
      .getByRole('row')
      .filter({ hasText: colleague.email })
      .getByRole('combobox')
      .selectOption('viewer');
    expect((await updated).ok()).toBeTruthy();
    await expect(
      second.getByRole('row').filter({ hasText: colleague.email }),
    ).toContainText('Наблюдатель');
    await second.goto(project + '/settings');
    await expect(
      second.getByLabel('Название', { exact: true }),
    ).toHaveAttribute('readonly', '');
    await expect(
      second.getByRole('button', { name: 'Сохранить изменения' }),
    ).toHaveCount(0);
    const refused = await second.request.patch('/api' + project, {
      headers: { origin: baseURL!, 'x-taskcup-request': '1' },
      data: { name: 'Попытка изменения' },
    });
    expect(refused.status()).toBe(403);
    await capture(second, 'viewer-settings');
    await second.goto('/profile');
    await expect(second.getByLabel('Имя', { exact: true })).toHaveValue(
      colleague.name,
    );
    await capture(second, 'profile');
    const reset = await page.request.post('/api/users/' + userId + '/reset', {
      headers: { origin: baseURL!, 'x-taskcup-request': '1' },
    });
    expect(reset.status()).toBe(201);
    const { url } = (await reset.json()) as { url: string };
    await second.goto(url);
    await expect(
      second.getByRole('heading', { name: 'Сбросить пароль' }),
    ).toBeVisible();
    await capture(second, 'reset');
  } finally {
    await member.close();
  }
});
