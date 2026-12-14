import {saveEvidenceScreenshot} from './screenshots';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type APIResponse, type Page } from '@playwright/test';
import { markdownToDocument, type MailPreferences, type MailQueueLimits, type Project } from '../packages/shared/src';
import { renderMail } from '../apps/api/src/modules/mail/template';
import { createGreenmailAccount, greenmailHost, greenmailImapPort, greenmailSmtpPort, readMailbox }
  from '../apps/api/test/fixtures/greenmail';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';

test.use({actionTimeout: 12_000, navigationTimeout: 15_000});

async function payload<T>(response: APIResponse, status: number) {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function capture(page: Page, name: string) {
  const width = page.viewportSize()!.width;
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await saveEvidenceScreenshot(page, name + '.png', {fullPage: true});
}

test('mail queue limits save from the keyboard and recover from a concurrent change', {tag:'@fixture:greenmail'}, async ({page, baseURL, administrator}) => {
  const request = page.request;
  const headers = await signIn(request,administrator,baseURL!);
  const path = '/api/admin/mail/queue/limits';
  const read = async () => payload<MailQueueLimits>(await request.get(path),200);
  const update = async (limits:MailQueueLimits) => payload<MailQueueLimits>(await request.patch(path,{headers,data:limits}),200);
  const configure = async (language:'ru'|'en', theme:'light'|'dark') => payload(
    await request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme}}),200);
  const original = await read();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const panel = page.getByRole('region',{name:'Лимиты почтовой очереди'});
    const batchLimit = panel.getByRole('spinbutton',{name:'Параллельные отправки на экземпляр'});
    for (const theme of ['light','dark'] as const) {
      await configure('ru',theme);
      for (const width of [1440,390]) {
        await page.setViewportSize({width,height:width===390 ? 844 : 960});
        await page.goto('/admin/mail');
        await expect(batchLimit).toHaveValue(String(original.workerBatch));
        await expect(page.locator('html')).toHaveAttribute('data-theme',theme);
        await panel.scrollIntoViewIfNeeded();
        await capture(page,`mail-queue-limits-ru-${width}-${theme}`);
      }
    }
    const save = panel.getByRole('button',{name:'Сохранить лимиты'});
    const batch = original.workerBatch===64 ? 63 : original.workerBatch+1;
    await batchLimit.fill(String(batch));
    await save.press('Enter');
    await expect(panel.getByRole('status')).toHaveText('Изменения сохранены');
    await expect(save).toBeFocused();
    const saved = await read();
    expect(saved).toEqual({...original,workerBatch:batch,version:original.version+1});

    const owner = saved.ownerInFlight===2147483647 ? saved.ownerInFlight-1 : saved.ownerInFlight+1;
    await update({...saved,ownerInFlight:owner});
    await batchLimit.fill(String(original.workerBatch));
    await save.press('Enter');
    await expect(panel.getByRole('alert')).toContainText('Лимиты очереди изменились.');
    await expect(batchLimit).toHaveValue(String(original.workerBatch));
    await expect(save).toBeDisabled();
    await panel.getByRole('button',{name:'Загрузить актуальные лимиты'}).press('Enter');
    await expect(batchLimit).toBeFocused();
    await expect(batchLimit).toHaveValue(String(batch));
    await expect(panel.getByRole('spinbutton',{name:'Параллельные отправки на владельца'})).toHaveValue(String(owner));
    await expect(panel.getByRole('status')).toHaveText('Актуальные лимиты загружены');

    await configure('en','light');
    await page.reload();
    await expect(page.getByRole('region',{name:'Mail queue limits'}).getByRole('spinbutton',{name:'Subscription emails per owner'}))
      .toHaveValue(String(original.subscriptionPending));
    expect(errors).toEqual([]);
  } finally {
    const current = await read();
    if (current.workerBatch!==original.workerBatch || current.ownerInFlight!==original.ownerInFlight)
      await update({...original,version:current.version});
  }
});

test('mail templates editor supports preview, keyboard save, reset and responsive layouts', {tag:'@fixture:greenmail'}, async ({page, baseURL, administrator}) => {
  const request = page.request;
  const headers = await signIn(request, administrator, baseURL!);
  const {name} = administrator;
  const path = '/api/admin/mail/templates/digest/ru';
  const original = await payload<{version: number; configured: boolean; template: unknown}>(await request.get(path), 200);
  async function configure(theme: 'light'|'dark') {
    await payload(await request.patch('/api/profile', {headers, data:{name, language:'ru', theme}}), 200);
    await page.emulateMedia({colorScheme:theme});
  }
  await configure('light');
  try {
    await page.goto('/admin/mail');
    await page.getByRole('link', {name:'Шаблоны писем'}).click();
    await page.getByLabel('Вид письма').selectOption('digest');
    await page.getByLabel('Язык письма').selectOption('ru');
    const subject = page.getByLabel('Тема письма', {exact:true});
    await subject.fill('Логистика · {{subject}}');
    await page.getByLabel('Оформление HTML').fill('Данные по вечерней смене\n{{content}}\nОбновите ведомость после приёмки.');
    await page.getByRole('button', {name:'Предпросмотр'}).press('Enter');
    await expect(page.getByRole('region', {name:'Предпросмотр письма'})).toContainText('Логистика · Дайджест Taskcup за день');
    await expect(page.frameLocator('iframe').getByText('Данные по вечерней смене')).toBeVisible();
    await page.getByRole('button', {name:'Сохранить изменения'}).press('Enter');
    await expect(page.getByRole('status')).toHaveText('Изменения сохранены');
    for (const theme of ['light','dark'] as const) {
      if (theme === 'dark') {
        await configure(theme);
        await page.reload();
        await expect(subject).toHaveValue('Логистика · {{subject}}');
        await page.getByRole('button', {name:'Предпросмотр'}).click();
      }
      for (const width of [1440,390]) {
        await page.setViewportSize({width,height:960});
        const frame = page.locator('iframe');
        await frame.scrollIntoViewIfNeeded();
        await expect(page.frameLocator('iframe').getByText('Данные по вечерней смене')).toBeInViewport();
        await capture(page, `mail-templates-ru-${width}-${theme}`);
      }
    }
    await page.getByRole('button', {name:'Восстановить стандартный'}).click();
    await expect(subject).toHaveValue('{{subject}}');
  } finally {
    const latest = await payload<{version: number; configured: boolean}>(await request.get(path), 200);
    if (latest.configured || original.configured)
      await payload(await request.put(path, {headers, data:{version:latest.version, template:original.configured ? original.template : null}}), 200);
  }
});

test('mail administration and profile show the SMTP state and save email preferences independently', {tag:'@fixture:greenmail'}, async ({page, browser, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const request = page.request;
  const headers = await signIn(request, administrator, baseURL!);
  const {email, name} = administrator;

  const setProfile = async (language: 'ru'|'en', theme: 'light'|'dark'|'system') => payload(await request.patch('/api/profile', {
    headers, data: {name, language, theme, timeZone: 'Europe/Athens'}, timeout: 5000,
  }), 200);
  await setProfile('ru', 'light');
  expect((await request.delete('/api/admin/mail/smtp', {headers, timeout: 5000})).status()).toBe(204);
  const old = await payload<MailPreferences>(await request.get('/api/mail/preferences'), 200);
  await payload(await request.put('/api/mail/preferences', {headers, data: {
    ...old, enabled: false, digest: 'instant', events: {...old.events, commented: true},
  }}), 200);

  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/admin/mail');
  await expect(page.getByRole('heading', {name: 'Почта', exact: true})).toBeVisible();
  await expect(page.getByRole('link', {name: 'Почта', exact: true})).toBeVisible();
  await expect(page.getByText('Почта выключена', {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Отправить тестовое письмо'})).toBeDisabled();
  await capture(page, 'mail-smtp-disabled-ru-1440-light');

  await page.goto('/profile');
  const mail = page.getByRole('region', {name: 'Уведомления по почте', exact: true});
  await expect(mail.getByText('Почта выключена администратором.')).toBeVisible();
  await mail.getByRole('checkbox', {name: 'Получать письма'}).check();
  const timing = mail.getByLabel('Частота доставки');
  await expect(timing).toHaveValue('grouped');
  await timing.selectOption('immediate');
  await mail.getByRole('button', {name:'Сохранить настройки почты'}).click();
  await expect(mail.getByRole('status')).toHaveText('Изменения сохранены');
  expect(await payload(await request.get('/api/mail/preferences'),200)).toMatchObject({timing:'immediate'});
  await timing.selectOption('daily');
  await mail.getByRole('checkbox', {name: 'Новые комментарии'}).uncheck();
  await mail.getByRole('button', {name: 'Сохранить настройки почты'}).click();
  await expect(mail.getByRole('status')).toHaveText('Изменения сохранены');
  expect(await payload(await request.get('/api/mail/preferences'), 200))
    .toMatchObject({enabled: true, digest: 'daily', events: {commented: false}});
  expect(await payload(await request.get('/api/notifications/preferences'), 200))
    .toMatchObject({events: {commented: true}});

  const sender = await createGreenmailAccount(uniqueEmail('ui-sender'));
  const recipient = await createGreenmailAccount(email);
  const inbound = await createGreenmailAccount(uniqueEmail('ui-inbox'));
  try {
    await page.goto('/admin/mail');
    const smtp = page.getByRole('region', {name: 'Исходящий SMTP-сервер'});
    await smtp.getByLabel('Хост', {exact: true}).fill(greenmailHost);
    await smtp.getByLabel('Порт', {exact: true}).fill(String(greenmailSmtpPort));
    await smtp.getByLabel('Шифрование').selectOption('tls');
    await smtp.getByLabel('Адрес отправителя').fill(sender.email);
    await smtp.getByLabel('Логин').fill(sender.login);
    await smtp.getByLabel('Пароль', {exact: true}).fill(sender.password);
    await smtp.getByRole('button', {name: 'Сохранить изменения'}).click();
    await expect(smtp.getByRole('status')).toHaveText('Изменения сохранены');
    await expect(smtp.getByLabel('Пароль', {exact: true})).toHaveValue('');
    await page.getByRole('button', {name: 'Отправить тестовое письмо'}).click();
    await expect(page.getByText('Письмо принято SMTP-сервером')).toBeVisible();
    await expect.poll(async () => (await readMailbox(recipient)).some(message => message.subject === 'Проверка почты Taskcup'))
      .toBe(true);

    const smtpInput = {host:greenmailHost, security:'tls', from:sender.email, username:sender.login};
    await payload(await request.put('/api/admin/mail/smtp',{headers,data:{...smtpInput,port:1}}),200);
    await page.getByRole('button',{name:'Отправить тестовое письмо'}).click();
    await expect(page.getByText('Не удалось отправить письмо',{exact:true})).toBeVisible({timeout:35_000});
    await expect(page.getByText('Сбойные отправки: 1')).toBeVisible();
    await page.getByRole('link',{name:'Очередь',exact:true}).click();
    await page.getByLabel('Состояние',{exact:true}).selectOption('failed');
    await expect(page.getByRole('row').filter({hasText:email})).toHaveCount(1);
    await capture(page,'mail-queue-failed-ru-1440-light');
    await page.setViewportSize({width:390,height:844});
    const firstCell = page.locator('.mail-queue-table tbody td').first();
    await expect(firstCell).toHaveCSS('display','grid');
    await capture(page,'mail-queue-failed-ru-390-light');
    await page.setViewportSize({width:1440,height:960});
    await payload(await request.put('/api/admin/mail/smtp',{headers,data:{...smtpInput,port:greenmailSmtpPort}}),200);
    await page.getByRole('button',{name:'Повторить сбойные'}).click();
    await expect(page.getByText('Отправок поставлено на повтор: 1')).toBeVisible();
    await expect.poll(async () => (await readMailbox(recipient)).filter(message => message.subject === 'Проверка почты Taskcup').length)
      .toBe(2);
    await page.goto('/profile');
    await mail.getByRole('button', {name: 'Отправить код'}).click();
    await expect(mail.getByText('Код поставлен в очередь на отправку.')).toBeVisible();
    let code = '';
    await expect.poll(async () => {
      code = (await readMailbox(recipient)).flatMap(message => message.text?.match(/^\d{8}$/m)?.[0] ?? [])[0] ?? '';
      return code;
    }).toMatch(/^\d{8}$/);
    await mail.getByLabel('Код из письма').fill(code);
    await mail.getByRole('button', {name: 'Подтвердить адрес'}).click();
    await expect(mail.getByText('Адрес подтверждён', {exact: true})).toBeVisible();

    const project = await payload<Project>(await request.post('/api/projects', {
      headers, data: {key: projectKey('MUI'), name: 'Доставка на северный терминал'},
    }), 201);
    const projectPath = '/projects/' + project.id + '/settings/mail';
    await page.goto('/projects/' + project.id + '/settings');
    await page.getByRole('link', {name: 'Обработчики почты'}).click();
    await expect(page).toHaveURL(projectPath);
    await expect(page.getByText('В проекте ещё нет обработчиков почты.')).toBeVisible();
    await page.getByRole('button', {name: 'Добавить обработчик'}).click();
    const editor = page.getByRole('region', {name: 'Добавить обработчик'});
    await expect(editor.getByText('Проверка подлинности отправителя выключена.',{exact:false})).toBeVisible();
    await editor.getByLabel('Хост', {exact: true}).fill(greenmailHost);
    await editor.getByLabel('Порт', {exact: true}).fill(String(greenmailImapPort));
    await editor.getByLabel('Логин').fill(inbound.login);
    await editor.getByLabel('Пароль', {exact: true}).fill(inbound.password);
    await editor.getByLabel('Адрес ящика').fill(inbound.email);
    await editor.getByRole('button', {name: 'Сохранить изменения'}).click();
    const journal = page.getByRole('region', {name: 'Журнал обработки', exact: true});
    await expect(journal).toBeVisible();
    await journal.getByRole('button', {name: 'Проверить соединение'}).click();
    await expect(journal.getByText('Подключение к ящику прошло успешно').first()).toBeVisible({timeout: 20_000});

    const samples = await browser.newPage();
    try {
      const variants = {
        ru: {
          smtp: 'Исходящий SMTP-сервер', profile: 'Уведомления по почте', journal: 'Журнал обработки',
          connected: 'Подключение к ящику прошло успешно', edit: 'Настроить', editor: 'Настройки обработчика',
        },
        en: {
          smtp: 'Outgoing SMTP server', profile: 'Email notifications', journal: 'Processing log',
          connected: 'Connected to the mailbox', edit: 'Edit', editor: 'Handler settings',
        },
      };
      for (const language of ['ru', 'en'] as const) {
        const localized = language === 'ru';
        const issueUrl = baseURL + '/browse/MUI-204';
        const notices = (['commented','updated'] as const).map(kind => [kind,renderMail({
          language, zone:'Europe/Athens', digest:false, preferencesUrl:baseURL + '/profile#notifications',
          groups:[{
            key:'MUI-204', title:localized ? 'Уточнить время разгрузки у северного терминала'
              : 'Confirm unloading at the north terminal',
            url:issueUrl, at:new Date('2026-11-28T12:24:00Z'), counts:{[kind]:1},
            details:[kind === 'commented' ? {
              kind, actor:localized ? 'Пример Автора' : 'Example Author',
              document:{context:{}, document:markdownToDocument(localized ? 'Терминал подтвердил разгрузку в 18:45. Водитель ждёт у северных ворот.'
                : 'The terminal confirmed unloading at 18:45. The driver is waiting at the north gate.')},
              url:issueUrl + '#comment-5607cb78-3758-4c36-8082-f69e7cffc53e',
            } : {
              kind, actor:localized ? 'Пример Автора' : 'Example Author',
              fields:[
                {field:'title',before:localized ? 'Перенести разгрузку' : 'Reschedule unloading',
                  after:localized ? 'Уточнить время разгрузки' : 'Confirm unloading time'},
                {field:'dueDate',before:'2026-11-27',after:'2026-11-28'},
              ],
            }],
          }],
        })] as const);
        if (process.env.EVIDENCE_DIR) for (const [kind,out] of notices)
          await writeFile(join(process.env.EVIDENCE_DIR, 'mail-' + kind + '-' + language + '.html'), out.html);
        for (const theme of ['light', 'dark'] as const) {
          await setProfile(language, theme);
          for (const width of [1440, 390]) {
            const viewport = {width, height: width === 390 ? 844 : 960};
            const suffix = `${language}-${width}-${theme}`;
            await page.setViewportSize(viewport);
            await page.goto('/admin/mail');
            await expect(page.getByRole('heading', {name: variants[language].smtp})).toBeVisible();
            await capture(page, 'mail-smtp-' + suffix);

            await page.goto('/profile#notifications');
            const panel = page.getByRole('region', {name: variants[language].profile, exact: true});
            await expect(panel.getByRole('checkbox').first()).toBeChecked();
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
            await panel.evaluate(el => el.scrollIntoView({block: 'center'}));
            await saveEvidenceScreenshot(page, 'mail-profile-' + suffix + '.png');

            await page.goto(projectPath);
            await page.getByRole('button', {name: variants[language].journal}).click();
            await expect(page.getByRole('heading', {name: variants[language].journal})).toBeVisible();
            await expect(page.getByText(variants[language].connected).first()).toBeVisible();
            await capture(page, 'mail-handlers-' + suffix);
            await page.getByRole('button', {name: variants[language].edit, exact: true}).click();
            await expect(page.getByRole('heading', {name: variants[language].editor})).toBeVisible();
            await capture(page, 'mail-handlers-editor-' + suffix);

            await samples.setViewportSize(viewport);
            await samples.emulateMedia({colorScheme: theme});
            for (const [kind,out] of notices) {
              await samples.setContent(out.html);
              expect(await samples.getByRole('heading', {level: 1}).count()).toBe(1);
              expect(await samples.locator('body').evaluate(el => getComputedStyle(el).backgroundColor))
                .toBe(theme === 'dark' ? 'rgb(21, 25, 29)' : 'rgb(247, 248, 250)');
              await capture(samples, 'mail-' + kind + '-' + suffix);
            }
          }
        }
      }
    } finally { await samples.close(); }
    expect(errors).toEqual([]);
  } finally {
    await setProfile('ru', 'system');
    expect((await request.delete('/api/admin/mail/smtp', {headers, timeout: 5000})).status()).toBe(204);
  }
});

test('project settings customize one notification event with a safe HTML preview', {tag:'@fixture:greenmail'}, async ({page, baseURL, administrator}) => {
  const request = page.request;
  const headers = await signIn(request, administrator, baseURL!);
  const {name} = administrator;
  const previous = await payload<{language:string;theme:string}>(await request.get('/api/profile'),200);
  const project = await payload<Project>(await request.post('/api/projects',{headers,
    data:{key:projectKey('MAIL'),name:'Приёмка груза в порту'}}),201);
  const settings = '/projects/' + project.id + '/settings';
  const configure = async (theme:'light'|'dark') => {
    await payload(await request.patch('/api/profile',{headers,data:{name,language:'ru',theme}}),200);
    await page.emulateMedia({colorScheme:theme});
  };
  try {
    await configure('light');
    await page.goto(settings + '/notifications');
    await page.getByRole('link',{name:'Шаблоны писем',exact:true}).click();
    const scope = page.getByLabel('Событие уведомления');
    await scope.focus();
    await expect(scope).toBeFocused();
    await scope.selectOption('created');
    await expect(page.getByText('Применяется общий шаблон',{exact:true})).toBeVisible();
    const subject = page.getByLabel('Тема письма',{exact:true});
    await subject.fill('Порт · {{subject}}');
    await page.getByLabel('Оформление HTML').fill('<p><strong>Приёмка груза</strong></p>\n{{content}}');
    await page.getByRole('button',{name:'Сохранить изменения'}).press('Enter');
    await expect(page.getByRole('status')).toHaveText('Изменения сохранены');
    for (const theme of ['light','dark'] as const) {
      if (theme === 'dark') {
        await configure(theme);
        await page.reload();
      }
      await expect(scope).toHaveValue('created');
      await expect(subject).toHaveValue('Порт · {{subject}}');
      await page.getByRole('button',{name:'Предпросмотр',exact:true}).press('Enter');
      const preview = page.frameLocator('iframe');
      await expect(preview.getByText('Задача создана',{exact:true})).toBeVisible();
      for (const width of [1440,390]) {
        await page.setViewportSize({width,height:960});
        await page.locator('iframe').scrollIntoViewIfNeeded();
        await expect(preview.locator('strong').filter({hasText:'Приёмка груза'})).toBeInViewport();
        await capture(page,`project-mail-templates-ru-${width}-${theme}`);
      }
    }
    await page.getByRole('button',{name:'Сбросить переопределение'}).click();
    await expect(subject).toHaveValue('{{subject}}');
  } finally {
    await payload(await request.patch('/api/profile',{headers,data:{name,language:previous.language,theme:previous.theme}}),200);
  }
});
