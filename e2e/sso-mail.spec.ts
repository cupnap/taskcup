import {saveEvidenceScreenshot} from './screenshots';
import type {Page} from '@playwright/test';
import {createGreenmailAccount, greenmailHost, greenmailSmtpPort, readMailbox} from '../apps/api/test/fixtures/greenmail';
import {inspect} from './screen-audit';
import {expect, owner, signInOwner, test} from './fixtures';

async function capture(page:Page,name:string) {
  await page.evaluate(()=>document.fonts.ready);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  const findings = await inspect(page);
  expect(findings.rawKeys,name).toEqual([]);
  expect(findings.truncatedHeader,name).toEqual([]);
  await saveEvidenceScreenshot(page, name+'.png', {fullPage:true, animations:'disabled'});
}

test('administrator configures a provider and domain, and a new user registers with a mailbox code',
  {tag:['@fixture:greenmail','@fixture:dns-fixture']},async ({page,browser,baseURL})=>{
  test.setTimeout(240_000);
  page.setDefaultTimeout(10_000);
  const headers = await signInOwner(page.request,baseURL!);
  const original = await (await page.request.get('/api/admin/sso/policy')).json();
  const mailbox = await createGreenmailAccount();
  const sender = await createGreenmailAccount();
  const signupName = 'Пример Регистрируемого';
  const password = 'Проверка почты 9831-закончена!';
  const guest = await browser.newPage({baseURL});
  const errors:string[] = [];
  page.on('pageerror',e=>errors.push(e.message));
  guest.on('pageerror',e=>errors.push(e.message));
  const providerQuery = '/admin/sso?section=providers';
  const admin = '/admin/sso';
  const label = 'Корпоративный портал';
  let providerId:string|undefined;
  let domainId:string|undefined;
  try {
    await page.goto(admin);
    await expect(page.getByRole('heading',{name:'Единый вход и домены'})).toBeVisible();
    await page.getByRole('button',{name:'Добавить провайдера'}).click();
    const editor = page.getByRole('dialog');
    await editor.getByLabel('Имя',{exact:true}).fill(label);
    await editor.getByLabel('Адрес издателя (Issuer)').fill('https://id.example.test');
    await editor.getByLabel('Идентификатор клиента').fill('taskcup-ui');
    await editor.getByLabel('Секрет клиента').fill('непубликуемый тестовый секрет');
    await editor.getByLabel('Разрешить вход').check();
    await editor.getByLabel('Создавать учётную запись при первом входе').check();
    const [provider] = await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/admin/sso/providers') && r.request().method()==='POST'),
      editor.getByRole('button',{name:'Сохранить изменения'}).click()]);
    expect(provider.status(),await provider.text()).toBe(201);
    providerId = (await provider.json()).id as string;
    await expect(page.getByText(label,{exact:true})).toBeVisible();
    await page.getByLabel('Поиск по провайдерам').fill('несуществующий сервис');
    await expect(page.getByText('Совпадений нет. Измените запрос или очистите поиск.')).toBeVisible();
    await page.getByLabel('Поиск по провайдерам').fill('корпоративный');
    await page.getByLabel('Сортировать по').selectOption('protocol');
    await page.getByLabel('Порядок сортировки').selectOption('desc');
    await expect(page.getByText(label,{exact:true})).toBeVisible();
    await page.getByRole('link',{name:'Домены',exact:true}).click();
    await page.getByRole('button',{name:'Добавить домен'}).click();
    await editor.getByLabel('Домен почты').fill('taskcup.test');
    await editor.getByLabel('Разрешить регистрацию для домена').check();
    const [domain] = await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/admin/sso/domains') && r.request().method()==='POST'),
      editor.getByRole('button',{name:'Добавить домен'}).click()]);
    expect(domain.status(),await domain.text()).toBe(201);
    const createdDomain = await domain.json() as {id:string;name:string;challenge:string};
    domainId = createdDomain.id;
    await expect(editor.getByLabel('Имя записи')).toHaveValue('_taskcup-verification.taskcup.test');
    await expect(editor.getByLabel('Разрешить регистрацию для домена')).toBeChecked();
    await editor.getByLabel('Разрешить регистрацию для домена').uncheck();
    await editor.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(editor).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByLabel('Поиск по доменам').fill('taskcup');
    await page.getByLabel('Сортировать по').selectOption('approved');
    await expect(page.getByText('taskcup.test',{exact:true})).toBeVisible();
    await page.getByRole('link',{name:'Правила доступа',exact:true}).click();
    await page.getByLabel('Самостоятельная регистрация').selectOption('public');
    await page.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(page.getByRole('status')).toContainText('Изменения сохранены');
    const smtp = await page.request.put('/api/admin/mail/smtp',{headers,data:{
      host:greenmailHost,port:greenmailSmtpPort,security:'tls',from:sender.email,username:sender.login,password:sender.password,
    }});
    expect(smtp.status(),await smtp.text()).toBe(200);
    await guest.goto('/login');
    await expect(guest.getByRole('button',{name:'Войти через '+label})).toBeVisible();
    await guest.getByRole('link',{name:'Создать учётную запись'}).click();
    const signupNameField = guest.getByLabel('Имя',{exact:true});
    const sendCode = guest.getByRole('button',{name:'Получить код'});
    await expect(sendCode).toBeVisible();
    await expect(signupNameField).toHaveCount(0);
    const signupEmail = guest.getByLabel('Электронная почта');
    await expect(signupEmail).toBeFocused();
    await signupEmail.fill(mailbox.email);
    await sendCode.click();
    await expect(guest.getByRole('heading',{name:'Подтвердите почту'})).toBeVisible({timeout:30_000});
    const codeField = guest.getByLabel('Код из письма');
    await expect(codeField).toBeFocused();
    await expect(codeField).toHaveValue('');
    await expect(signupNameField).toHaveValue('');
    await expect(guest.locator('input[name=password]')).toHaveValue('');
    let code = '';
    await expect.poll(async ()=>{
      code = (await readMailbox(mailbox))[0]?.text?.match(/^\d{8}$/m)?.[0] ?? '';
      return code;
    },{timeout:25_000}).toMatch(/^\d{8}$/);
    for (const theme of ['light','dark'] as const) {
      expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,theme,language:'ru'}})).status()).toBe(200);
      await guest.emulateMedia({colorScheme:theme});
      for (const width of [1440,390]) {
        const size = {width,height:width===390?844:960};
        await page.setViewportSize(size);
        await guest.setViewportSize(size);
        const suffix = '-ru-'+width+'-'+theme;
        await capture(guest,'signup-confirm'+suffix);
        await page.goto(providerQuery);
        await expect(page.getByText(label,{exact:true})).toBeVisible();
        await capture(page,'providers'+suffix);
        await page.getByRole('button',{name:'Настроить',exact:true}).click();
        await expect(editor.getByLabel('Секрет клиента')).toHaveValue('');
        await capture(page,'provider-settings'+suffix);
        await page.keyboard.press('Escape');
        await page.getByRole('button',{name:'Добавить провайдера'}).click();
        await editor.getByLabel('Протокол').selectOption('saml');
        await expect(editor.getByLabel('Сертификат провайдера (PEM)')).toBeVisible();
        await capture(page,'saml-settings'+suffix);
        await page.keyboard.press('Escape');
        await page.getByRole('link',{name:'Домены',exact:true}).click();
        await expect(page.getByText('taskcup.test',{exact:true})).toBeVisible();
        await capture(page,'domains'+suffix);
        await page.getByRole('button',{name:'Настроить',exact:true}).click();
        await expect(editor.getByLabel('Значение TXT')).toBeVisible();
        await capture(page,'domain-settings'+suffix);
        await page.keyboard.press('Escape');
        await page.getByRole('link',{name:'Управляемые учётные записи',exact:true}).click();
        await expect(page.getByText(/После подтверждения домена/)).toBeVisible();
        await capture(page,'managed-accounts'+suffix);
        await page.getByRole('link',{name:'Правила доступа',exact:true}).click();
        await expect(page.getByLabel('Самостоятельная регистрация')).toHaveValue('public');
        await capture(page,'signup-policy'+suffix);
        const anon = await browser.newPage({baseURL,colorScheme:theme,viewport:size});
        await anon.goto('/login');
        await expect(anon.getByRole('button',{name:'Войти через '+label})).toBeVisible();
        await capture(anon,'sso-login'+suffix);
        await anon.getByRole('link',{name:'Создать учётную запись'}).click();
        await expect(anon.getByRole('button',{name:'Получить код'})).toBeVisible();
        await capture(anon,'signup'+suffix);
        if (width===1440 && theme==='light') {
          await anon.getByRole('combobox',{name:'Язык'}).selectOption('en');
          await expect(anon.getByRole('button',{name:'Send code'})).toBeVisible();
        }
        await anon.close();
      }
    }
    await codeField.fill(code);
    await codeField.press('Tab');
    await expect(signupNameField).toBeFocused();
    await signupNameField.fill(signupName);
    await guest.locator('input[name=password]').fill(password);
    await guest.getByRole('button',{name:'Создать учётную запись'}).click();
    await expect(guest.getByRole('heading',{name:'Вход в Taskcup'})).toBeVisible();
    await guest.locator('input[name=password]').fill(password);
    await guest.getByRole('button',{name:'Войти',exact:true}).click();
    await expect(guest).toHaveURL('/projects');
    await guest.goto('/profile');
    await expect(guest.locator('.profile-heading')).toContainText(mailbox.email);
    await expect(guest.locator('.profile-heading')).toContainText(signupName);
    await expect(guest.getByText('Учётной записью управляет организация taskcup.test')).toHaveCount(0);
    const dns = await page.request.put('http://dns-fixture:8053/_taskcup-verification.taskcup.test',{data:{records:[[createdDomain.challenge]]}});
    expect(dns.status()).toBe(200);
    await page.goto(admin+'?section=domains');
    await page.getByRole('button',{name:'Настроить',exact:true}).click();
    await editor.getByRole('button',{name:'Проверить DNS'}).click();
    await expect(editor.getByLabel('Управлять учётными записями домена')).not.toBeChecked();
    await editor.getByLabel('Управлять учётными записями домена').check();
    await editor.getByLabel('Разрешить регистрацию для домена').check();
    await editor.getByLabel('Провайдер для входа').selectOption(providerId);
    await editor.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(editor).toHaveCount(0);
    await page.goto(providerQuery);
    await page.getByRole('button',{name:'Настроить',exact:true}).click();
    await expect(editor.getByLabel('Только для привязанных доменов')).toBeChecked();
    await page.keyboard.press('Escape');
    for (const theme of ['light','dark'] as const) {
      expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,theme,language:'ru'}})).status()).toBe(200);
      for (const width of [1440,390]) {
        const size = {width,height:width===390?844:960};
        await page.setViewportSize(size);
        await page.goto(admin+'?section=domains');
        await page.getByRole('button',{name:'Настроить',exact:true}).click();
        await expect(editor.getByRole('option',{name:label})).toHaveCount(1);
        await expect(editor.getByLabel('Провайдер для входа')).toHaveValue(providerId!);
        await capture(page,'domain-verified-settings-ru-'+width+'-'+theme);
        await page.keyboard.press('Escape');
        await page.getByRole('link',{name:'Управляемые учётные записи',exact:true}).click();
        await expect(page.getByText(mailbox.email,{exact:true})).toBeVisible();
        await capture(page,'managed-accounts-list-ru-'+width+'-'+theme);
        await guest.setViewportSize(size);
        await guest.emulateMedia({colorScheme:theme});
        await guest.goto('/profile');
        await expect(guest.getByText('Учётной записью управляет организация taskcup.test')).toBeVisible();
        await capture(guest,'managed-profile-ru-'+width+'-'+theme);
      }
    }
    await page.getByLabel('Поиск по учётным записям').fill(mailbox.email);
    await page.getByLabel('Сортировать по').selectOption('domain');
    await page.getByLabel('Порядок сортировки').selectOption('desc');
    await page.getByRole('link',{name:'Управлять учётной записью'}).click();
    await expect(page.getByRole('table').getByText(mailbox.email,{exact:true})).toBeVisible();
    await expect(page.getByRole('table').getByText(owner.email,{exact:true})).toHaveCount(0);
    const visitor = await browser.newPage({baseURL});
    await visitor.goto('/login');
    await expect(visitor.getByRole('link',{name:'Создать учётную запись'})).toBeVisible();
    await expect(visitor.getByRole('button',{name:'Войти через '+label})).toHaveCount(0);
    await visitor.getByLabel('Электронная почта').fill(mailbox.email);
    await expect(visitor.getByRole('button',{name:'Войти через '+label})).toBeVisible();
    await visitor.close();
    expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,theme:'system',language:'en'}})).status()).toBe(200);
    await page.goto(providerQuery);
    await expect(page.getByRole('heading',{name:'Single sign-on and domains'})).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await guest.close();
    await page.request.put('/api/admin/sso/policy',{headers,data:original});
    await page.request.delete('/api/admin/mail/smtp',{headers});
    if (domainId) await page.request.delete('/api/admin/sso/domains/'+domainId,{headers});
    if (providerId) await page.request.delete('/api/admin/sso/providers/'+providerId,{headers});
    await page.request.patch('/api/profile',{headers,data:{name:owner.name,theme:'system',language:'ru'}});
  }
});
