import type {APIRequestContext, Locator, Page} from '@playwright/test';
import type {SiteSettings, SiteSettingsPatch, User} from '../packages/shared/src';
import {captureScreen} from './screen-audit';
import {expect, projectKey, signIn, signInOwner, test, taskcupHeaders, uniqueEmail} from './fixtures';

test.use({actionTimeout: 10_000});

const adminPath = '/api/admin/settings';
const ssoPolicyPath = '/api/admin/sso/policy';
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYQ8AAAAASUVORK5CYII=';
const site = '/admin/settings';
const settingsSections = [
  ['general', 'Общие'], ['banner', 'Баннер объявлений'], ['appearance', 'Внешний вид'],
  ['defaults', 'Настройки пользователей'], ['features', 'Функции задач'], ['advanced', 'Расширенные'],
  ['onboarding', 'Первый вход'], ['usage', 'Статистика использования'], ['configuration', 'Анализ конфигурации'],
] as const;

async function current(request: APIRequestContext) {
  const response = await request.get(adminPath);
  expect(response.status(), await response.text()).toBe(200);
  return await response.json() as SiteSettings;
}

async function patch(request: APIRequestContext, headers: Record<string, string>, changes: Omit<SiteSettingsPatch, 'version'>) {
  const {version} = await current(request);
  const response = await request.patch(adminPath, {headers, data: {version, ...changes}});
  expect(response.status(), await response.text()).toBe(200);
}

async function save(scope: Page | Locator) {
  await scope.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  await expect(scope.getByText('Изменения сохранены', {exact: true})).toBeVisible();
}
const section = (page: Page, name: string) =>
  page.getByRole('navigation', {name: 'Настройки сайта'}).getByRole('link', {name, exact: true}).click();

test('system settings publish a private announcement and apply site branding', async ({page, baseURL, browser}) => {
  const headers = await signInOwner(page.request, baseURL!);
  const before = await (await page.request.get('/api/profile')).json() as User;
  const {name, banner, appearance, language, timeZone} = await current(page.request);
  const readPolicy = async () => {
    const response = await page.request.get(ssoPolicyPath);
    expect(response.status(), await response.text()).toBe(200);
    return await response.json() as {signup: string};
  };
  const writePolicy = async (settings: {signup: string}) => {
    const response = await page.request.put(ssoPolicyPath, {headers, data: settings});
    expect(response.status(), await response.text()).toBe(200);
  };
  const ssoPolicy = await readPolicy();
  const guest = await browser.newPage({baseURL});
  try {
    const explicit = await page.request.patch('/api/profile', {headers, data: {name: before.name, theme: before.theme, language: 'ru'}});
    expect(explicit.status(), await explicit.text()).toBe(200);
    await writePolicy({...ssoPolicy, signup: 'approved'});
    await page.goto(site);
    await expect(page.getByRole('heading', {name: 'Настройки сайта', exact: true})).toBeVisible();
    const siteName = 'Трекер международных перевозок';
    await page.getByLabel('Название сайта').fill(siteName);
    await page.getByLabel('Язык по умолчанию').selectOption('en');
    await page.getByLabel('Часовой пояс по умолчанию').fill('Europe/Athens');
    await save(page);
    expect((await readPolicy()).signup).toBe('approved');
    await expect(page.locator('.brand')).toContainText(siteName);
    await expect(page).toHaveTitle('Настройки сайта — ' + siteName);

    await section(page, 'Баннер объявлений');
    await page.getByLabel('Показывать баннер').check();
    const notice = 'Работы в воскресенье с 09:00 до 12:30.';
    await page.getByLabel('Сообщение баннера').fill(notice);
    await page.getByLabel('Видимость баннера').selectOption('signed-in');
    await save(page);
    await expect(page.getByRole('region', {name: 'Объявление сайта'})).toHaveText(notice);

    await section(page, 'Внешний вид');
    await page.getByLabel('Основной цвет').fill('#9d3d68');
    for (const asset of ['logo', 'favicon']) await page.getByTestId('site-' + asset).setInputFiles({
      name: 'logotype.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64'),
    });
    await save(page);
    await expect(page.locator('.brand img')).toHaveAttribute('src', 'data:image/png;base64,' + image);
    await expect(page.locator('link[rel="icon"][data-site-favicon]')).toHaveAttribute('href', 'data:image/png;base64,' + image);

    await guest.goto('/login');
    await expect(guest.getByRole('heading', {name: 'Sign in to ' + siteName})).toBeVisible();
    await expect(guest).toHaveTitle('Sign in — ' + siteName);
    await expect(guest.getByRole('region', {name: 'Site announcement'})).toHaveCount(0);
    await guest.getByRole('combobox', {name: 'Language'}).selectOption('ru');
    await expect(guest.getByRole('heading', {name: 'Вход в ' + siteName})).toBeVisible();
    await expect(guest).toHaveTitle('Войти — ' + siteName);
    await guest.reload();
    await expect(guest.locator('html')).toHaveAttribute('lang', 'ru');
  } finally {
    await guest.close();
    await patch(page.request, headers, {name, banner, appearance, language, timeZone});
    const restored = await page.request.patch('/api/profile', {headers, data: {
      name: before.name, theme: before.theme, language: before.languageInherited ? null : before.language,
    }});
    expect(restored.status(), await restored.text()).toBe(200);
    await writePolicy(ssoPolicy);
  }
});

test('site sections, optimizer and first-login prompt fit desktop and mobile in both themes', async ({page, baseURL, browser}) => {
  test.setTimeout(240_000);
  const headers = await signInOwner(page.request, baseURL!);
  const {name, banner, appearance, language, defaults, onboarding} = await current(page.request);
  const member = await browser.newPage({baseURL});
  const welcome = {
    title: 'Подготовьте первую поставку',
    message: 'Откройте проект своей смены и проверьте список задач на сегодня.',
    link: '/projects',
  };
  const nextStep = 'Сверьте адрес и сроки доставки';
  try {
    await patch(page.request, headers, {
      name: 'Taskcup', language: 'ru', onboarding: welcome, defaults: {...defaults, shareByDefault: true},
      banner:{audience: 'everyone', message: 'В воскресенье с 09:00 до 12:30 пройдут плановые работы.'},
      appearance: {...appearance, accent: '#5074a0'},
    });
    const scopedProject = await page.request.post('/api/projects', {headers, data: {
      key:projectKey('AS'),name:'Проверка очистки полей',
    }});
    expect(scopedProject.status(), await scopedProject.text()).toBe(201);
    const {id:projectId} = await scopedProject.json() as {id:string};
    const customField = await page.request.post('/api/projects/'+projectId+'/custom-fields', {
      headers,data:{name:'Код комплекта накладных',kind:'text'},
    });
    expect(customField.status(), await customField.text()).toBe(201);
    const configuration = await page.request.get(adminPath + '/configuration');
    expect(configuration.status(), await configuration.text()).toBe(200);
    await page.goto(site);
    for (const [key, heading] of settingsSections) {
      await section(page, heading);
      await expect(page.getByRole('heading', {name: heading, exact: true})).toBeVisible();
      if (key === 'onboarding') {
        await page.getByRole('button', {name: 'Добавить шаг'}).click();
        const step = page.getByRole('group', {name: 'Шаг 2'});
        await expect(step.getByLabel('Заголовок приветствия')).toBeFocused();
        await step.getByLabel('Заголовок приветствия').fill(nextStep);
        await step.getByLabel('Текст приветствия').fill('Подтвердите сведения у ответственного за ночную смену.');
        await page.getByRole('button', {name: 'Предпросмотр'}).click();
        const preview = page.getByRole('dialog', {name: welcome.title});
        await expect(preview.getByRole('link', {name: 'Открыть полезную ссылку'})).toHaveAttribute('href', '/projects');
        await preview.getByRole('button', {name: 'Далее'}).click();
        await expect(page.getByRole('dialog', {name: nextStep})).toBeVisible();
        await captureScreen(page, 'admin-settings-screens', 'onboarding-preview');
        await page.keyboard.press('Escape');
        await expect(page.getByRole('button', {name: 'Предпросмотр'})).toBeFocused();
        await save(page);
      }
      if (key === 'usage') await expect(page.getByText('Активные учётные записи', {exact: true})).toBeVisible();
      if (key === 'configuration') await expect(page.getByRole('table')).toBeVisible();
      await captureScreen(page, 'admin-settings-screens', key);
    }
    await page.getByRole('checkbox', {name: 'Только поля, которые можно удалить'}).check();
    const field = page.getByRole('row').filter({hasText: 'Код комплекта накладных'});
    const remove = field.getByRole('button', {name: 'Удалить поле'});
    await remove.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('button', {name: 'Отмена'})).toBeFocused();
    await captureScreen(page, 'admin-settings-screens', 'optimizer-confirm');
    await page.keyboard.press('Escape');
    await expect(remove).toBeFocused();
    await remove.click();
    await page.getByRole('dialog').getByRole('button', {name: 'Удалить поле'}).click();
    await expect(page.getByText('Поле удалено.')).toBeVisible();
    await expect(field).toHaveCount(0);

    await page.goto('/dashboards');
    await page.getByRole('button', {name: 'Создать дашборд', exact: true}).first().click();
    await expect(page.getByRole('dialog').getByLabel('Доступ')).toHaveValue('all');

    const account = {name: 'Пример Нового Пользователя', email: uniqueEmail('onboarding'), password: 'Складской-Пароль-449'};
    const invite = await page.request.post('/api/invites', {headers, data: {email: account.email, name: account.name}});
    expect(invite.status(), await invite.text()).toBe(201);
    const {url} = await invite.json() as {url: string};
    const accepted = await member.request.post('/api/invites/accept', {
      headers: taskcupHeaders(baseURL!),
      data: {token: new URL(url).searchParams.get('token'), password: account.password},
    });
    expect(accepted.status(), await accepted.text()).toBe(204);
    await signIn(member.request, account, baseURL!);
    await member.goto('/projects');
    const prompt = member.getByRole('dialog', {name: welcome.title});
    await expect(prompt).toBeVisible();
    await expect(prompt.getByRole('button', {name: 'Далее'})).toBeFocused();
    await captureScreen(member, 'admin-settings-screens', 'onboarding-prompt');
    await member.keyboard.press('Enter');
    const finalPrompt = member.getByRole('dialog', {name: nextStep});
    await expect(finalPrompt.getByRole('heading')).toBeFocused();
    await finalPrompt.getByRole('button', {name: 'Начать работу'}).click();
    await expect(finalPrompt).toHaveCount(0);
    await member.reload();
    await expect(member.getByRole('heading', {name: 'Проекты', exact: true})).toBeVisible();
    await expect(prompt).toHaveCount(0);

    await member.goto(site);
    await expect(member.getByRole('alert')).toBeVisible();
    await expect(member.locator('.admin-nav')).toHaveCount(0);
  } finally {
    await member.close();
    await patch(page.request, headers, {name, banner, appearance, language, defaults, onboarding});
  }
});

test('regional settings and language packs can be managed from the sidebar and overridden in a profile', async ({page, baseURL, browser}) => {
  test.setTimeout(240_000);
  const headers = await signInOwner(page.request, baseURL!);
  const {name:siteName, language, regionalFormats} = await current(page.request);
  const profilePath = '/api/profile';
  const packPath = adminPath + '/language-packs/ru';
  const before = await (await page.request.get(profilePath)).json() as User;
  const download = '/api/site/language-packs/ru';
  const guest = await browser.newPage({baseURL});
  let installed = false;
  try {
    const reset = await page.request.patch(profilePath, {headers, data: {
      name:before.name, language:'ru', theme:'system',
      ...(before.regionalFormatsVersion !== undefined && {
        regionalFormats:null, regionalFormatsVersion:before.regionalFormatsVersion,
      }),
    }});
    expect(reset.status(), await reset.text()).toBe(200);
    await page.goto(site);
    await page.getByRole('navigation', {name: 'Администрирование'}).getByRole('link', {name: 'Язык и регион'}).click();
    await expect(page.getByRole('heading', {name: 'Язык и регион', exact: true})).toBeVisible();
    await page.getByLabel('Язык по умолчанию', {exact:true}).selectOption('ru');
    await page.getByLabel('Формат даты', {exact: true}).selectOption('iso');
    await page.getByLabel('Формат времени', {exact: true}).selectOption('h23');
    await page.getByLabel('Первый день недели', {exact: true}).selectOption('1');
    await expect(page.getByText('Пример даты и времени', {exact:true}).locator('..')).toContainText(/\d{4}-\d{2}-\d{2}/);
    await save(page.locator('form').filter({has: page.getByLabel('Формат даты', {exact: true})}));
    expect((await current(page.request)).regionalFormats).toEqual({dateFormat:'iso', hourCycle:'h23', firstDayOfWeek:1});

    const file = page.getByTestId('site-language-pack-file');
    async function choose(json: string) {
      await file.setInputFiles({name:'ru.json', mimeType:'application/json', buffer:Buffer.from(json)});
    }
    await choose('{ broken');
    await expect(page.getByRole('alert')).toContainText('Проверьте файл языкового пакета');
    const translation = 'Должность в команде';
    const pack = (label: string) => JSON.stringify({locale:'ru', messages:{'identity.jobTitle':label}});
    await choose(pack('{count, plural, other {Задач #}'));
    await page.getByRole('button', {name:'Установить пакет', exact:true}).click();
    await expect(page.getByRole('alert')).toContainText('Исправьте ICU-шаблон для ключа «identity.jobTitle»');
    await choose(pack('Роль сотрудника'));
    await page.getByRole('button', {name:'Установить пакет', exact:true}).click();
    installed = true;
    await expect(page.getByText('Языковой пакет сохранён', {exact:true})).toBeVisible();
    await choose(pack(translation));
    await page.getByRole('button', {name:'Обновить пакет', exact:true}).click();
    await expect(page.getByText('Языковой пакет сохранён', {exact:true})).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'system');
    await captureScreen(page, 'screens', 'administration');

    await page.goto('/profile');
    await expect(page.getByLabel(translation, {exact:true})).toBeVisible();
    const inherit = page.getByRole('checkbox', {name:'Использовать форматы сайта'});
    const personalForm = page.locator('form').filter({has: inherit});
    await expect(inherit).toBeChecked();
    await expect(page.getByLabel('Формат даты', {exact:true})).toHaveValue('iso');
    await inherit.uncheck();
    await page.getByLabel('Формат даты', {exact:true}).selectOption('dmy');
    await page.getByLabel('Формат времени', {exact:true}).selectOption('h12');
    await page.getByLabel('Первый день недели', {exact:true}).selectOption('6');
    await save(personalForm);
    await page.reload();
    await expect(inherit).not.toBeChecked();
    await expect(page.getByLabel('Формат даты', {exact:true})).toHaveValue('dmy');
    await expect(page.getByLabel('Первый день недели', {exact:true})).toHaveValue('6');
    await captureScreen(page, 'screens', 'profile');
    await inherit.check();
    await save(personalForm);
    await expect(page.getByLabel('Формат даты', {exact:true})).toHaveValue('iso');

    await page.goto('/admin/localization');
    const remove = page.getByRole('button', {name:'Удалить пакет', exact:true});
    await remove.focus();
    await page.keyboard.press('Enter');
    const confirm = page.getByRole('dialog');
    await expect(confirm.getByRole('button', {name:'Отмена'})).toBeFocused();
    await captureScreen(page, 'screens', 'pack-removal');
    await page.keyboard.press('Escape');
    await expect(remove).toBeFocused();
    await remove.click();
    await confirm.getByRole('button', {name:'Удалить пакет', exact:true}).click();
    await expect(page.getByText('Дополнительные языковые пакеты не установлены.', {exact:true})).toBeVisible();
    expect((await page.request.get(download)).status()).toBe(404);
    installed = false;
    await guest.goto('/login');
    await guest.getByRole('combobox', {name:'Язык', exact:true}).selectOption('fa');
    await expect(guest.locator('html')).toHaveAttribute('lang', 'fa');
    await expect(guest.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(guest.getByRole('heading', {level:1})).toHaveText('ورود به ' + siteName);
    await guest.reload();
    await expect(guest.getByRole('heading', {level:1})).toHaveText('ورود به ' + siteName);
  } finally {
    await guest.close();
    if (installed) {
      const {version} = await (await page.request.get('/api/site/language-packs')).json() as {version: number};
      const response = await page.request.delete(packPath, {headers, data:{version}});
      expect(response.status(), await response.text()).toBe(200);
    }
    const {regionalFormatsVersion} = await (await page.request.get(profilePath)).json() as User;
    const restored = await page.request.patch(profilePath, {headers, data: {
      name:before.name, language:before.languageInherited ? null : before.language, theme:before.theme,
      ...(regionalFormatsVersion !== undefined && {regionalFormats:before.regionalFormats, regionalFormatsVersion}),
    }});
    expect(restored.status(), await restored.text()).toBe(200);
    await patch(page.request, headers, {language, regionalFormats});
  }
});
