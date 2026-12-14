import {saveEvidenceScreenshot} from './screenshots';
import {randomUUID} from 'node:crypto';
import {type APIResponse, type Browser, type Page} from '@playwright/test';
import {authenticatorCode} from './authenticator';
import {expect, owner, signInOwner, test} from './fixtures';
import {captureScreen} from './screen-audit';

const credentials = {email: owner.email, password: owner.password};
const administrator = owner;
const IP_ADDRESS = /^(?:\d{1,3}\.){3}\d{1,3}$|^[a-fA-F0-9:]+:[a-fA-F0-9:]+$/;
test.use({actionTimeout:12_000, navigationTimeout:15_000, locale:'ru-RU', channel:'chromium',
  launchOptions:{args:['--unsafely-treat-insecure-origin-as-secure=http://web:5173']},
});

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await saveEvidenceScreenshot(page, name + '.png', {fullPage:true, animations:'disabled'});
}

test('account security supports password recovery, session revocation and guarded administration', async ({page, browser, baseURL}) => {
  test.setTimeout(180_000);
  const headers = {origin:baseURL!, 'x-taskcup-request':'1'};
  const ownerContext = await browser.newContext({baseURL});
  await signInOwner(ownerContext.request, baseURL!);
  await ownerContext.close();
  await page.goto('/login');
  await page.getByRole('link', {name:'Забыли пароль?'}).click();
  await expect(page.getByRole('heading', {name:'Восстановление пароля'})).toBeVisible();
  await page.locator('input[type=email]').fill('unknown@example.test');
  await page.getByRole('button', {name:'Отправить ссылку'}).click();
  await expect(page.getByRole('status')).toContainText('Если адрес подтверждён');
  await page.getByRole('link', {name:'Перейти ко входу'}).click();
  await expect(page.getByRole('heading', {name:'Вход в Taskcup'})).toBeVisible();

  await page.locator('input[name=email]').fill(credentials.email);
  await page.locator('input[name=password]').fill(credentials.password);
  await page.getByRole('checkbox', {name:'Запомнить меня'}).check();
  await page.getByRole('button', {name:'Войти', exact:true}).click();
  await expect(page).toHaveURL('/projects');
  expect((await page.context().cookies()).find(cookie => cookie.name === 'taskcup_session')?.expires).toBeGreaterThan(0);

  const other = await browser.newContext();
  try {
    expect((await other.request.post(baseURL + '/api/auth/login', {headers, data:credentials})).status()).toBe(200);
    await page.goto('/profile/security');
    const sessions = page.getByRole('region', {name:'Устройства и сеансы'});
    await expect(sessions.getByText('Текущий сеанс', {exact:true})).toBeVisible();
    const current = sessions.getByRole('listitem').filter({hasText:'Текущий сеанс'});
    await expect(current.getByText('Chrome на Linux', {exact:true})).toBeVisible();
    await expect(current.getByText('IP-адрес', {exact:true}).locator('..').locator('dd')).toHaveText(IP_ADDRESS);
    await expect(current.getByText('Вход', {exact:true}).locator('..').locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/);
    page.once('dialog', dialog => dialog.accept());
    await sessions.getByRole('button', {name:'Завершить другие сеансы'}).click();
    await expect(sessions.getByRole('status').filter({hasText:'Другие сеансы завершены'})).toBeVisible();
    expect((await other.request.get(baseURL + '/api/profile')).status()).toBe(401);
  } finally {
    await other.close();
  }

  await page.goto('/admin/security');
  await expect(page.getByRole('heading', {name:'Политика безопасности', exact:true})).toBeVisible();
  const originalPolicy = await json<Record<string, unknown>>(await page.request.get('/api/admin/security'), 200);
  try {
    await page.getByLabel('Повторное подтверждение, мин').fill('10');
    await page.getByRole('button', {name:'Сохранить изменения'}).click();
    await expect(page.getByRole('status')).toHaveText('Изменения сохранены');
    await page.goto('/admin/security');
    await expect(page.getByRole('heading', {name:'Подтвердите доступ к администрированию'})).toBeVisible();
    await page.getByLabel('Пароль', {exact:true}).fill(credentials.password);
    await page.getByRole('button', {name:'Подтвердить вход'}).click();
    await expect(page.getByRole('heading', {name:'Политика безопасности', exact:true})).toBeVisible();
    await expect(page.getByLabel('Повторное подтверждение, мин')).toHaveValue('10');

    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    for (const theme of ['light', 'dark'] as const) {
      expect((await page.request.patch('/api/profile', {
        headers, data:{name:administrator.name, language:'ru', theme},
      })).status()).toBe(200);
      for (const width of [1440, 390]) {
        const suffix = `ru-${String(width)}-${theme}`;
        await page.setViewportSize({width, height:width === 390 ? 844 : 960});
        await page.goto('/admin/security');
        await expect(page.getByLabel('Повторное подтверждение, мин')).toBeVisible();
        await capture(page, 'policy-' + suffix);
        await page.goto('/profile/security');
        await expect(page.getByText('Текущий сеанс', {exact:true})).toBeVisible();
        await expect(page.getByRole('region', {name:'Ключи доступа'})).toBeVisible();
        await capture(page, 'profile-security-' + suffix);
        expect((await page.request.delete('/api/auth/admin/verify', {headers})).status()).toBe(204);
        await page.goto('/admin/security');
        await expect(page.getByRole('heading', {name:'Подтвердите доступ к администрированию'})).toBeVisible();
        await capture(page, 'admin-verification-' + suffix);
        await page.getByLabel('Пароль', {exact:true}).fill(credentials.password);
        await page.getByRole('button', {name:'Подтвердить вход'}).click();
        await expect(page.getByLabel('Повторное подтверждение, мин')).toBeVisible();

        const anonymous = await browser.newPage({viewport:{width, height:width === 390 ? 844 : 960}, colorScheme:theme});
        await anonymous.goto(baseURL + '/login');
        await expect(anonymous.getByRole('heading', {name:'Вход в Taskcup'})).toBeVisible();
        await capture(anonymous, 'login-' + suffix);
        await anonymous.getByRole('link', {name:'Забыли пароль?'}).click();
        await expect(anonymous.getByRole('heading', {name:'Восстановление пароля'})).toBeVisible();
        await capture(anonymous, 'forgot-' + suffix);
        await anonymous.goto(baseURL + '/reset?token=' + '1'.repeat(64));
        await expect(anonymous.getByRole('heading', {name:'Сбросить пароль'})).toBeVisible();
        await capture(anonymous, 'reset-' + suffix);
        if (width === 1440 && theme === 'light') {
          await anonymous.getByRole('combobox', {name:'Язык', exact:true}).selectOption('en');
          await expect(anonymous.getByRole('heading', {name:'Reset password', exact:true})).toBeVisible();
          await anonymous.goto(baseURL + '/forgot-password');
          await expect(anonymous.getByRole('heading', {name:'Reset your password', exact:true})).toBeVisible();
        }
        await anonymous.close();
      }
    }
    expect((await page.request.patch('/api/profile', {
      headers, data:{name:administrator.name, language:'en', theme:'light'},
    })).status()).toBe(200);
    await page.goto('/profile/security');
    await expect(page.getByRole('heading', {name:'Account security', exact:true})).toBeVisible();
    await expect(page.getByRole('region', {name:'Devices and sessions'})).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await page.request.post('/api/auth/admin/verify', {headers, data:{password:credentials.password}});
    await page.request.put('/api/admin/security', {headers, data:originalPolicy});
    await page.request.patch('/api/profile', {headers, data:{name:administrator.name, language:'ru', theme:'system'}});
  }
});

test('passkey-only accounts complete password sign-in with the key and can recover after administrator MFA reset', async ({browser, baseURL}) => {
  test.setTimeout(180_000);
  const {page, admin, member, userId, absolute, headers} = await setupMember(browser, baseURL!);
  const policyPath = absolute('/admin/security');
  const policy = await json<Record<string, unknown>>(await admin.request.get(policyPath), 200);
  try {
    expect((await page.request.post(absolute('/auth/login'), {headers, data:member})).status()).toBe(200);
    await page.goto(baseURL + '/profile/security');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {options:{
      protocol:'ctap2', transport:'internal', hasResidentKey:true, hasUserVerification:true,
      isUserVerified:true, automaticPresenceSimulation:true,
    }});
    await page.getByRole('button', {name:'Добавить ключ доступа'}).click();
    const keyDialog = page.getByRole('dialog');
    await keyDialog.getByLabel('Название ключа').fill('Ключ редактора');
    await keyDialog.getByLabel('Пароль', {exact:true}).fill(member.password);
    await keyDialog.getByRole('button', {name:'Создать ключ'}).click();
    await expect(page.getByText('Ключ редактора', {exact:true})).toBeVisible();
    await page.request.post(absolute('/auth/logout'), {headers});

    const group = await json<{id:string}>(await admin.request.post(absolute('/permissions/directory/groups'),
      {headers, data:{name:'Редакторы-' + userId.slice(0,8)}}), 201);
    expect((await admin.request.put(absolute('/permissions/directory/groups/' + group.id + '/members/' + userId), {headers})).status()).toBe(204);
    const groups = policy.requireMfaGroupIds as string[];
    expect((await admin.request.put(policyPath, {headers, data:{...policy, requireMfaGroupIds:[...groups,group.id]}})).status()).toBe(200);

    await page.goto(baseURL + '/login');
    await signInForm(page,member);
    await expect(page.getByRole('heading', {name:'Подтвердите вход ключом доступа'})).toBeVisible();
    expect((await page.context().cookies()).some(cookie=>cookie.name === 'taskcup_session')).toBe(false);
    await expect(page.getByRole('button', {name:'Использовать код из приложения или резервный код'})).toHaveCount(0);
    const confirmKey = page.getByRole('button', {name:'Подтвердить ключом'});
    await expect(confirmKey).toBeFocused();
    await captureVariants(page,'passkey-sign-in');
    await confirmKey.click();
    await expect(page).toHaveURL('/projects');

    const adminPage = await admin.newPage();
    await adminPage.goto(baseURL + '/admin/users');
    const actions = await userActions(adminPage, member.email);
    await actions.click();
    await adminPage.getByRole('button', {name:'Сбросить двухэтапную проверку',exact:true}).click();
    const reset = adminPage.getByRole('dialog', {name:'Сбросить двухэтапную проверку'});
    await expect(reset.getByLabel('Пароль', {exact:true})).toBeFocused();
    await captureVariants(adminPage,'reset-mfa');
    await reset.getByRole('button', {name:'Отмена',exact:true}).click();
    await expect(actions).toBeFocused();
    expect((await page.request.get(absolute('/profile'))).status()).toBe(200);
    await actions.press('Enter');
    await adminPage.getByRole('button', {name:'Сбросить двухэтапную проверку',exact:true}).click();
    await reset.getByLabel('Пароль', {exact:true}).fill(credentials.password);
    await reset.getByRole('button', {name:'Сбросить двухэтапную проверку',exact:true}).click();
    await expect(adminPage.getByText('Двухэтапная проверка сброшена', {exact:true})).toBeVisible();
    expect((await page.request.get(absolute('/profile'))).status()).toBe(401);
    await page.context().clearCookies();
    await page.goto(baseURL + '/login');
    await signInForm(page,member);
    await expect(page.getByRole('heading', {name:'Подключите приложение-аутентификатор'})).toBeVisible();
  } finally {
    await admin.request.put(policyPath, {headers, data:policy});
    await admin.close();
    await page.close();
  }
});

async function json<T>(response: APIResponse, status: number) {
  const payload = await response.text();
  expect(response.status(), payload).toBe(status);
  return JSON.parse(payload) as T;
}

async function captureVariants(page: Page, name: string, locale: 'ru' | 'en' = 'ru') {
  for (const width of [1440, 390]) for (const colorScheme of ['light', 'dark'] as const) {
    await page.setViewportSize({width, height:width === 390 ? 844 : 960});
    await page.emulateMedia({colorScheme});
    await capture(page, '' + name + '-' + locale + '-' + String(width) + '-' + colorScheme);
  }
}

async function userActions(page: Page, email: string) {
  await page.getByRole('searchbox', {name:'Поиск по имени или почте'}).fill(email);
  const row = page.getByRole('row').filter({hasText:email});
  await expect(row).toHaveCount(1);
  return row.getByLabel(/Действия/);
}

async function setupMember(browser: Browser, baseURL: string) {
  const headers = {origin:baseURL, 'x-taskcup-request':'1'};
  const page = await browser.newPage({locale:'ru-RU', baseURL});
  const admin = await browser.newContext({baseURL});
  const absolute = (path: string) => baseURL + '/api' + path;
  await signInOwner(admin.request, baseURL);
  const input = {email:'security-' + randomUUID() + '@example.test', name:'Пример Закрытого Аккаунта'};
  const {url, userId} = await json<{url: string; userId: string}>(
    await admin.request.post(absolute('/invites'), {headers, data:input}), 201,
  );
  const member = {email:input.email, password:'Дополнительная парольная фраза 28!'};
  const token = new URL(url).searchParams.get('token');
  expect((await page.request.post(absolute('/invites/accept'), {headers, data:{token, password:member.password}})).status()).toBe(204);
  return {page, admin, member, userId, absolute, headers};
}

async function signInForm(page: Page, member: {email: string; password: string}) {
  await page.locator('input[name=email]').fill(member.email);
  await page.locator('input[name=password]').fill(member.password);
  await page.getByRole('button', {name:'Войти', exact:true}).click();
}

test('delegated access administrators complete WebSudo from the user directory', async ({browser, baseURL}) => {
  const {page, admin, member, userId, absolute, headers} = await setupMember(browser, baseURL!);
  const directory = '/permissions/directory';
  const action = 'permission-directory.users.admin';
  const policyPath = absolute('/admin/security');
  const policy = await json<Record<string, unknown>>(await admin.request.get(policyPath), 200);
  const grants = await json<{items: {action: string; allUsers: boolean; groupIds: string[]}[]}>(
    await admin.request.get(absolute(directory + '/global-grants')), 200);
  const {allUsers, groupIds} = grants.items.find(grant => grant.action === action)!;
  const {id:groupId} = await json<{id: string}>(await admin.request.post(absolute(directory + '/groups'), {
    headers, data:{name:'Делегирование доступа ' + userId.slice(0, 8)},
  }), 201);
  const group = absolute(directory + '/groups/' + groupId);
  const grant = absolute(directory + '/global-grants/' + action);
  try {
    expect((await admin.request.put(group + '/members/' + userId, {headers})).status()).toBe(204);
    expect((await admin.request.put(grant, {headers, data:{allUsers, groupIds:[...groupIds, groupId]}})).status()).toBe(200);
    expect((await page.request.post(absolute('/auth/login'), {headers, data:member})).status()).toBe(200);
    expect((await admin.request.put(policyPath, {headers, data:{...policy, adminReauthMinutes:5}})).status()).toBe(200);
    await page.goto('/admin/users');
    const heading = page.getByRole('heading', {name:'Подтвердите доступ к администрированию'});
    await expect(heading).toBeVisible();
    const password = page.getByLabel('Пароль', {exact:true});
    await expect(password).toBeFocused();
    await captureScreen(page, 'review', 'delegated-websudo');
    await password.fill(member.password);
    await page.getByRole('button', {name:'Подтвердить вход'}).click();
    await expect(page.getByRole('heading', {name:'Пользователи', exact:true})).toBeVisible();
    await page.getByRole('button', {name:'Завершить защищённый сеанс'}).click();
    await expect(heading).toBeVisible();
  } finally {
    const verified = await admin.request.post(absolute('/auth/admin/verify'), {headers, data:{password:credentials.password}});
    expect(verified.status()).toBe(204);
    expect((await admin.request.put(policyPath, {headers, data:policy})).status()).toBe(200);
    expect((await admin.request.put(grant, {headers, data:{allUsers, groupIds}})).status()).toBe(200);
    expect((await admin.request.delete(group, {headers})).status()).toBe(204);
    await admin.close();
    await page.close();
  }
});

test('two-step verification and passkeys work from profile setup through sign-in', async ({browser, baseURL}) => {
  test.setTimeout(180_000);
  const {page, admin, member, absolute, headers} = await setupMember(browser, baseURL!);
  try {
    expect((await page.request.post(absolute('/auth/login'), {headers, data:member})).status()).toBe(200);
    await page.goto(baseURL + '/profile/security');
    const enable = page.getByRole('button', {name:'Настроить двухэтапную проверку'});
    await enable.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Пароль', {exact:true})).toBeFocused();
    await dialog.getByLabel('Пароль', {exact:true}).fill(member.password);
    await dialog.getByRole('button', {name:'Продолжить настройку'}).click();
    const secret = await dialog.getByLabel('Ключ для ручной настройки').inputValue();
    await expect(dialog.getByRole('img', {name:'QR-код для приложения-аутентификатора'})).toBeVisible();
    await captureVariants(page, 'totp-setup');
    await dialog.getByLabel('Код из приложения').fill(authenticatorCode(secret));
    await dialog.getByRole('button', {name:'Подтвердить код'}).click();
    const codes = (await dialog.getByLabel('Резервные коды', {exact:true}).inputValue()).split('\n');
    expect(codes).toHaveLength(10);
    await captureVariants(page, 'recovery-codes');
    await dialog.getByRole('button', {name:'Коды сохранены'}).click();
    await expect(page.getByText('Неиспользованных резервных кодов: 10', {exact:true})).toBeVisible();

    const cdp = await page.context().newCDPSession(page);
    const originTrust = await page.evaluate(() => ({
      secure: window.isSecureContext, supportsWebAuthn: typeof window.PublicKeyCredential, origin:location.origin,
    }));
    expect(originTrust).toEqual({
      secure:true, supportsWebAuthn:'function', origin:baseURL,
    });
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {options:{
      protocol:'ctap2', transport:'internal', hasResidentKey:true, hasUserVerification:true,
      isUserVerified:true, automaticPresenceSimulation:true,
    }});
    await page.getByRole('button', {name:'Добавить ключ доступа'}).click();
    await dialog.getByLabel('Название ключа').fill('Рабочий ноутбук');
    await dialog.getByLabel('Пароль', {exact:true}).fill(member.password);
    await captureVariants(page, 'passkey-register');
    await dialog.getByRole('button', {name:'Создать ключ'}).click();
    await expect(page.getByText('Рабочий ноутбук', {exact:true})).toBeVisible();
    await page.request.post(absolute('/auth/logout'), {headers});
    await page.goto(baseURL + '/login');
    await page.getByRole('button', {name:'Войти с ключом доступа'}).click();
    await expect(page).toHaveURL('/projects');

    await page.request.post(absolute('/auth/logout'), {headers});
    await page.goto(baseURL + '/login');
    await signInForm(page, member);
    await page.getByRole('button', {name:'Использовать код из приложения или резервный код'}).click();
    await expect(page.getByRole('heading', {name:'Двухэтапная проверка', exact:true})).toBeVisible();
    await expect(page.getByLabel('Код из приложения')).toBeFocused();
    await captureVariants(page, 'totp-sign-in');
    await page.getByRole('button', {name:'Использовать резервный код'}).click();
    await page.getByLabel('Резервный код').fill(codes[0]!);
    await page.getByRole('button', {name:'Подтвердить код'}).click();
    await expect(page).toHaveURL('/projects');
    await page.goto(baseURL + '/profile/security');
    await expect(page.getByText('Неиспользованных резервных кодов: 9', {exact:true})).toBeVisible();
    await page.getByRole('button', {name:'Удалить ключ «Рабочий ноутбук»'}).click();
    await dialog.getByLabel('Пароль', {exact:true}).fill(member.password);
    await dialog.getByRole('button', {name:'Удалить ключ доступа'}).click();
    await expect(page.getByText('Ключ доступа удалён', {exact:true})).toBeVisible();
  } finally {
    await admin.close();
    await page.close();
  }
});

test('expired credentials, group enrollment, CAPTCHA and token step-up preserve the sign-in boundary', async ({browser, baseURL}) => {
  test.setTimeout(180_000);
  const {page, admin, member, absolute, headers, userId} = await setupMember(browser, baseURL!);
  const policyPath = absolute('/admin/security');
  const policy = await json<Record<string, unknown>>(await admin.request.get(policyPath), 200);
  try {
    const adminPage = await admin.newPage();
    expect((await page.request.post(absolute('/auth/login'), {headers, data:member})).status()).toBe(200);
    await adminPage.goto(baseURL + '/admin/users');
    const actions = await userActions(adminPage, member.email);
    await actions.click();
    await expect(adminPage.getByRole('button', {name:'Завершить все сеансы', exact:true})).toBeVisible();
    await captureVariants(adminPage, 'user-security-actions');
    adminPage.once('dialog', dialog => dialog.accept());
    await adminPage.getByRole('button', {name:'Завершить все сеансы', exact:true}).click();
    await expect(adminPage.getByText('Все сеансы завершены', {exact:true})).toBeVisible();
    expect((await page.request.get(absolute('/profile'))).status()).toBe(401);
    await actions.click();
    adminPage.once('dialog', dialog => dialog.accept());
    await adminPage.getByRole('button', {name:'Потребовать смену пароля', exact:true}).click();
    await expect(adminPage.getByText('Смена пароля потребуется при следующем входе', {exact:true})).toBeVisible();
    await page.context().clearCookies();
    await page.goto(baseURL + '/login');
    await signInForm(page, member);
    await expect(page.getByRole('heading', {name:'Требуется новый пароль'})).toBeVisible();
    expect((await page.context().cookies()).some(cookie => cookie.name === 'taskcup_session')).toBe(false);
    await captureVariants(page, 'password-renewal');
    member.password = 'Новый надёжный пароль при входе 39!';
    await page.getByLabel('Новый пароль', {exact:true}).fill(member.password);
    await page.getByRole('button', {name:'Сохранить пароль'}).click();
    await expect(page.getByRole('status').filter({hasText:'Пароль сохранён'})).toHaveText('Пароль сохранён. Теперь можно войти.');

    const group = await json<{id:string}>(await admin.request.post(absolute('/permissions/directory/groups'),
      {headers, data:{name:'Операторы-' + userId.slice(0, 8)}}), 201);
    expect((await admin.request.put(absolute('/permissions/directory/groups/' + group.id + '/members/' + userId), {headers})).status()).toBe(204);
    await adminPage.goto(baseURL + '/admin/security');
    await adminPage.getByRole('checkbox', {name:'Операторы-' + userId.slice(0, 8)}).check();
    await adminPage.getByRole('checkbox', {name:/Требовать код из письма/}).check();
    await adminPage.getByRole('button', {name:'Сохранить изменения'}).click();
    await expect(adminPage.getByText('Изменения сохранены', {exact:true})).toBeVisible();
    await signInForm(page, member);
    await expect(page.getByRole('heading', {name:'Подключите приложение-аутентификатор'})).toBeVisible();
    expect((await page.context().cookies()).some(cookie => cookie.name === 'taskcup_session')).toBe(false);
    await expect(page.getByRole('img', {name:'QR-код для приложения-аутентификатора'})).toBeVisible();
    await captureVariants(page, 'required-enrollment');
    await page.getByLabel('Код из приложения').fill(authenticatorCode(await page.getByLabel('Ключ для ручной настройки').inputValue()));
    await page.getByRole('button', {name:'Подтвердить код'}).click();
    await page.getByRole('button', {name:'Коды сохранены'}).click();
    await expect(page).toHaveURL('/projects');

    await page.goto(baseURL + '/profile/tokens');
    await page.getByRole('button', {name:'Создать токен', exact:true}).click();
    await page.getByLabel('Название', {exact:true}).fill('Проверка складского отчёта');
    await page.getByRole('button', {name:'Выпустить токен', exact:true}).click();
    const verification = page.getByRole('dialog', {name:'Подтвердите личность для управления токенами'});
    await expect(verification).toBeVisible();
    await captureVariants(page, 'token-verification');
    await verification.getByRole('button', {name:'Ввести код', exact:true}).click();
    await expect(verification.getByLabel('Код из письма', {exact:true})).toBeFocused();
    await captureVariants(page, 'token-code');

    expect((await admin.request.put(policyPath, {headers, data:{...policy, captchaAfter:1}})).status()).toBe(200);
    await page.request.post(absolute('/auth/logout'), {headers});
    await page.goto(baseURL + '/login');
    const invalid = {email:'captcha-' + userId + '@example.test', password:'Неверный пароль для проверки'};
    await signInForm(page, invalid);
    await expect(page.getByRole('alert')).toContainText('Неверный адрес почты или пароль');
    const challengePath = /\/api\/auth\/captcha$/;
    // Raise the issued difficulty out of reach so the running check stays on screen for the frames.
    await page.route(challengePath, async route => {
      const response = await route.fetch();
      await route.fulfill({response, json:{...await response.json() as object, difficulty:32}});
    });
    await signInForm(page, invalid);
    const check = page.getByRole('region', {name:'Проверяем, что вход выполняет человек'});
    await expect(check.getByRole('progressbar', {name:'Выполнено'})).toBeVisible();
    await expect(page.getByRole('status').filter({hasText:'Началась'})).toHaveText('Началась дополнительная проверка. Вход продолжится сам.');
    await expect(page.getByRole('button', {name:'Идёт проверка…'})).toBeDisabled();
    await expect(check.getByRole('img')).toHaveCount(0);
    await captureVariants(page, 'captcha');
    await page.reload();
    await page.getByRole('combobox', {name:'Язык', exact:true}).selectOption('en');
    await page.locator('input[name=email]').fill(invalid.email);
    await page.locator('input[name=password]').fill(invalid.password);
    await page.getByRole('button', {name:'Sign in', exact:true}).click();
    await expect(page.getByRole('region', {name:'Checking that a person is signing in'}).getByRole('progressbar', {name:'Completed'})).toBeVisible();
    await expect(page.getByRole('button', {name:'Verifying…'})).toBeDisabled();
    await captureVariants(page, 'captcha', 'en');
    await page.unroute(challengePath);
    await page.reload();
    await page.getByRole('combobox', {name:'Language', exact:true}).selectOption('ru');
    await signInForm(page, {...credentials, password:'Неверный пароль администратора'});
    await expect(page.getByRole('alert')).toContainText('Неверный адрес почты или пароль');
    const issued = page.waitForResponse(response => challengePath.test(new URL(response.url()).pathname));
    await signInForm(page, credentials);
    expect((await issued).status()).toBe(201);
    await expect(page).toHaveURL('/projects', {timeout:60_000});
  } finally {
    await admin.request.put(policyPath, {headers, data:policy});
    await admin.close();
    await page.close();
  }
});
