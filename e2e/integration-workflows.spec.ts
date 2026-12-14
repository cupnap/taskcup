import { type APIRequestContext, type Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  AuditEntry, Board, Issue, IssueComment, MailPreferences, Page as ResultPage, Project, Sprint,
  VcsConnection, VcsRepositorySummary,
} from '../packages/shared/src';
import {
  createGreenmailAccount, greenmailHost, greenmailImapPort, greenmailSmtpPort, readMailbox, sendGreenmail,
  type GreenmailAccount,
} from '../apps/api/test/fixtures/greenmail';
import { authenticatorCode } from './authenticator';
import { expect, projectKey, test, uniqueEmail, uniqueTag } from './fixtures';
import { verifyMailAddress } from './mail-verification';
import {
  body, bridgeGet, callWithToken, capture, issueKeys, receiptsOf, receiverOrigin, signedPayload,
} from './integration-workflows-kit';
import { expectWebhookDelivered, watchWebhookCreation } from './webhook-journal';

test.use({locale: 'ru-RU', trace: 'off'});

const contractor = {name: 'Пример Получателя', email: uniqueEmail('mail-contractor'), password: 'Склад-Подрядчик-5821'};
const bot = {name: 'Интеграция склада ' + uniqueTag(), token: 'Обмен статусами'};
const projectSpec = {key: projectKey('SHIP'), name: 'Платформа доставки'};
const gitlab = {origin: 'http://vcs-gitlab:3200', token: 'fixture-gitlab-token', secret: 'fixture-gitlab-webhook-secret'};
const titles = {
  api: 'Приёмка заказов на складе',
  hidden: 'Пересмотреть тариф перевозчика «Север-Транс»',
  visible: 'Подготовить рампу № 3 к разгрузке',
  hiddenEdited: 'Пересмотреть тариф перевозчика «Север-Транс» на 2027 год',
  visibleEdited: 'Подготовить рампу № 3 к разгрузке рефрижераторов',
};
const mailReply = 'Приёмку начнём в 07:30, кладовщик предупреждён.';
const commitNote = 'Груз сверили с накладной, расхождений нет.';
const panelTitle = 'Сводка задачи';

type Headers = Record<string, string>;

async function profile(request: APIRequestContext, headers: Headers, name: string) {
  await body(await request.patch('/api/profile', {headers, data: {name, language: 'ru', theme: 'system'}}), 200);
  return body<{id: string}>(await request.get('/api/profile'), 200);
}

async function receiveMailImmediately(request: APIRequestContext, headers: Headers, mailbox: GreenmailAccount,
  events: Partial<MailPreferences['events']> = {}) {
  await verifyMailAddress(request, headers, mailbox);
  const preferences = await body<MailPreferences>(await request.get('/api/mail/preferences'), 200);
  await body(await request.put('/api/mail/preferences', {headers, data: {
    ...preferences, enabled: true, timing: 'immediate', events: {...preferences.events, ...events},
  }}), 200);
}

async function comments(request: APIRequestContext, key: string) {
  return (await body<ResultPage<IssueComment>>(await request.get('/api/issues/' + key + '/comments'), 200)).items;
}

function pluginPanel(page: Page) {
  return page.locator(`iframe[title="${panelTitle}"]`);
}

function panelTheme(page: Page) {
  return async (theme: 'light' | 'dark') =>
    expect(pluginPanel(page).contentFrame().locator('iframe').contentFrame().locator('html')).toHaveAttribute('data-theme', theme);
}

test('token, webhook, mail, Git, plugin and audit respect the audience of a secured issue',
  {tag:['@fixture:greenmail','@fixture:vcs-gitlab','@fixture:webhook-receiver']}, async ({page, browser, baseURL, administrator: admin}) => {
  test.setTimeout(420_000);
  const {request} = page;
  const headers = {origin: baseURL!, 'x-taskcup-request': '1'};
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));

  const adminId = await test.step('Администратор входит в систему', async () => {
    await page.goto('/login');
    await page.getByLabel('Электронная почта', {exact: true}).fill(admin.email);
    await page.getByLabel('Пароль', {exact: true}).fill(admin.password);
    await capture(page, '01-login', {dark: true});
    await page.getByRole('button', {name: 'Войти', exact: true}).click();
    await expect(page).toHaveURL(/\/projects\/?$/);
    return (await profile(request, headers, admin.name)).id;
  });

  const {project, adminMail, inbox, handlerId} = await test.step('Подготовка: проект, SMTP и ящик входящей почты', async () => {
    const sender = await createGreenmailAccount('taskcup-notify@example.test');
    const adminMail = await createGreenmailAccount(admin.email);
    const inbox = await createGreenmailAccount('ship-inbox@example.test');
    await body(await request.put('/api/admin/mail/smtp', {headers, data: {
      host: greenmailHost, port: greenmailSmtpPort, security: 'tls', from: sender.email,
      username: sender.login, password: sender.password,
    }}), 200);
    await receiveMailImmediately(request, headers, adminMail);
    const project = await body<Project>(await request.post('/api/projects', {headers, data: projectSpec}), 201);
    const handler = await body<{id: string}>(await request.post('/api/projects/' + project.id + '/mail/handlers', {headers, data: {
      enabled: true, host: greenmailHost, port: greenmailImapPort, username: inbox.login, password: inbox.password,
      address: inbox.email, folder: 'INBOX', successFolder: null, errorFolder: 'Errors', intervalSeconds: 15,
      createIssue: false, commentOnReply: true, issueTypeId: null, componentId: null,
      unknownSender: 'reject', serviceAccountId: null, requireAuthentication: false, authservId: null, senderLimitPerHour: 20,
    }}), 201);
    return {project, adminMail, inbox, handlerId: handler.id};
  });
  const projectApi = '/api/projects/' + project.id;

  const {tokenSecret, botId} = await test.step('Сервисная учётка и её API-токен', async () => {
    await page.goto('/admin/service-accounts');
    await page.getByRole('button', {name: 'Создать учётку'}).click();
    const form = page.locator('form').filter({has: page.getByLabel('Название', {exact: true})});
    await form.getByLabel('Название', {exact: true}).fill(bot.name);
    await form.getByRole('button', {name: 'Создать учётку'}).click();
    await page.getByRole('button', {name: 'Создать токен', exact: true}).click();
    await page.getByLabel('Название', {exact: true}).fill(bot.token);
    await page.getByRole('checkbox', {name: 'Запись', exact: true}).check();
    await capture(page, '02-token-form');
    await page.getByRole('button', {name: 'Выпустить токен', exact: true}).click();
    const secretField = page.getByLabel('Секрет токена', {exact: true});
    const tokenSecret = await secretField.inputValue();
    expect(tokenSecret).toMatch(/^trk_[A-Za-z0-9_-]+$/);
    await page.getByRole('button', {name: 'Скрыть секрет', exact: true}).click();
    await expect(secretField).toHaveCount(0);
    await expect(page.getByText(bot.token, {exact: true})).toBeVisible();
    await capture(page, '03-service-account-token', {dark: true});
    const accounts = await body<ResultPage<{id: string; name: string}>>(await request.get('/api/service-accounts'), 200);
    const botId = accounts.items.find(item => item.name === bot.name)!.id;
    await body(await request.post(projectApi + '/members', {headers, data: {userId: botId, role: 'member'}}), 201);
    return {tokenSecret, botId};
  });

  const adminTag = randomBytes(6).toString('hex');
  const {hookSecret, subscriptionId} = await test.step('Вебхук проекта на локальный приёмник', async () => {
    await page.goto('/projects/' + project.id + '/settings/webhooks');
    await page.getByRole('button', {name: 'Создать вебхук', exact: true}).click();
    await page.getByLabel('Название', {exact: true}).fill('Склад: новые и изменённые задачи');
    await page.getByLabel('URL получателя', {exact: true}).fill(receiverOrigin + '/events/' + adminTag);
    await page.getByLabel('Задача создана', {exact: true}).check();
    await page.getByLabel('Задача обновлена', {exact: true}).check();
    await capture(page, '04-webhook-form');
    const saved = watchWebhookCreation(page, projectApi + '/webhooks');
    await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
    const id = await saved;
    const secretInput = page.getByLabel('Секрет подписи', {exact: true});
    await expect(secretInput).toBeVisible();
    const secret = await secretInput.inputValue();
    expect(secret).toMatch(/^whsec_[\w-]{43}$/);
    await page.getByRole('button', {name: 'Готово', exact: true}).click();
    await expect(secretInput).toHaveCount(0);
    return {hookSecret: secret, subscriptionId: id};
  });

  const issue = await test.step('Задача создаётся API-токеном учётки', async () => {
    const created = callWithToken(baseURL!, tokenSecret, 'POST', '/projects/' + project.id + '/issues',
      {title: titles.api, assigneeId: adminId});
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const issue = created.body as Issue;
    expect(issue.key).toBe(projectSpec.key + '-1');
    const read = callWithToken(baseURL!, tokenSecret, 'GET', '/issues/' + issue.key);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({key: issue.key, title: titles.api, authorId: botId, assigneeId: adminId});
    return issue;
  });

  await test.step('Вебхук доставлен с верной подписью, журнал доставок', async () => {
    const created = async () => (await receiptsOf(page, adminTag))
      .find(receipt => receipt.body.includes('"issue.created"') && receipt.body.includes(issue.id));
    await expect.poll(async () => !!await created(), {timeout: 20_000}).toBe(true);
    const payload = signedPayload((await created())!, hookSecret);
    expect(payload).toMatchObject({event: 'issue.created', actor: {id: botId}});
    expect(issueKeys(payload)).toEqual([issue.key]);
    await expectWebhookDelivered(page, projectApi + '/webhooks/' + subscriptionId, payload.id, 'Задача создана', 15_000);
    await capture(page, '05-webhook-journal', {dark: true, fullPage: true});
  });

  await test.step('Письмо уведомления и ответ на него становится комментарием', async () => {
    const subject = '[' + issue.key + '] ' + titles.api;
    const notification = async () => (await readMailbox(adminMail)).find(mail => mail.subject === subject);
    await expect.poll(async () => !!await notification(), {timeout: 30_000}).toBe(true);
    const mail = (await notification())!;
    expect(mail.html).toContain('<html lang="ru">');
    expect(mail.text).toContain(baseURL + '/browse/' + issue.key);
    const replyTo = mail.replyTo?.value[0]?.address;
    expect(replyTo).toMatch(/^ship-inbox\+[^@]+@example\.test$/);
    const letter = await browser.newPage({viewport: {width: 1440, height: 960}});
    try {
      await letter.setContent(mail.html || '');
      await capture(letter, '06-notification-mail', {dark: true, fullPage: true, app: false});
    } finally {
      await letter.close();
    }
    await sendGreenmail(adminMail, {
      to: replyTo, envelope: {from: adminMail.email, to: inbox.email}, subject: 'Re: ' + subject,
      inReplyTo: mail.messageId, references: mail.messageId,
      text: mailReply + '\n\n28 нояб. 2026 г. в 09:12 Taskcup написал:\n> ' + titles.api + '\n\n-- \nВладелец',
    });
    await body(await request.post(projectApi + '/mail/handlers/' + handlerId + '/check', {headers, data: {}}), 202);
    await expect.poll(async () => (await comments(request, issue.key))
      .find(item => item.authorId === adminId && item.body === mailReply)?.body, {timeout: 30_000}).toBe(mailReply);
  });

  await test.step('Команда #comment в сообщении коммита GitLab и панель «Разработка»', async () => {
    const connection = await body<VcsConnection>(await request.post('/api/vcs/connections', {headers, data: {
      name: 'Складской GitLab', provider: 'gitlab', baseUrl: gitlab.origin, apiToken: gitlab.token,
      webhookSecret: gitlab.secret, smartCommits: true,
    }}), 201);
    const connectionApi = '/api/vcs/connections/' + connection.id;
    const repository = async () => (await body<ResultPage<VcsRepositorySummary>>(await request.get(connectionApi + '/repositories'), 200))
      .items.find(item => item.path === 'warehouse/dispatch');
    await expect.poll(async () => (await repository())?.path, {timeout: 20_000}).toBe('warehouse/dispatch');
    await body(await request.put(connectionApi + '/repositories/' + (await repository())!.id + '/projects',
      {headers, data: {projectIds: [project.id]}}), 200);
    await body(await request.post(connectionApi + '/sync', {headers, data: {}}), 202);
    await expect.poll(async () => (await body<VcsConnection>(await request.get(connectionApi), 200))
      .jobs.find(job => job.kind === 'sync')?.status, {timeout: 20_000}).toBe('completed');
    const sha = 'da1560886d4f094c3e6c9ef40349f7d38b5d27d7';
    const repoUrl = gitlab.origin + '/warehouse/dispatch';
    const push = await request.post(connection.webhookPath, {
      headers: {'x-gitlab-token': gitlab.secret, 'x-gitlab-event': 'Push Hook', 'x-gitlab-event-uuid': randomUUID()},
      data: {
        object_kind: 'push', event_name: 'push', ref: 'refs/heads/' + issue.key + '-priemka',
        before: '0'.repeat(40), after: sha, project_id: 15,
        project: {id: 15, name: 'Складская платформа', path_with_namespace: 'warehouse/dispatch', web_url: repoUrl},
        user_id: 4, user_name: admin.name, user_username: 'example-owner', user_email: admin.email,
        commits: [{id: sha, message: issue.key + ' #comment ' + commitNote, timestamp: '2026-11-28T08:32:00+02:00',
          url: repoUrl + '/-/commit/' + sha, author: {name: admin.name, email: admin.email}}],
        total_commits_count: 1,
      },
    });
    expect(push.status(), await push.text()).toBe(202);
    await expect.poll(async () => (await comments(request, issue.key))
      .find(item => item.authorId === adminId && item.body === commitNote)?.body, {timeout: 30_000}).toBe(commitNote);
    await page.goto('/browse/' + issue.key);
    await expect(page.getByRole('heading', {name: 'Разработка', exact: true})).toBeVisible();
    await expect(page.getByRole('link', {name: issue.key + '-priemka', exact: true})).toBeVisible();
    await expect(page.getByText(new RegExp('#comment ' + commitNote))).toBeVisible();
    await expect(page.getByText(commitNote, {exact: true})).toBeVisible();
    await expect(page.getByText(mailReply, {exact: true})).toBeVisible();
    await capture(page, '07-issue-development', {dark: true, fullPage: true});
  });

  await test.step('Плагин-пример ставится и показывает панель в задаче', async () => {
    const installed = async () => (await body<{items: {key: string; enabled: boolean}[]}>(await request.get('/api/admin/plugins'), 200))
      .items.some(item => item.key === 'issue-panel' && item.enabled);
    const sample = join(process.cwd(), 'examples/plugins/issue-panel');
    await page.goto('/admin/plugins');
    await page.getByTestId('plugin-install').click();
    await page.getByTestId('plugin-manifest-file').setInputFiles(join(sample, 'manifest.json'));
    await page.getByTestId('plugin-preview').click();
    await page.getByTestId('plugin-archive').setInputFiles(join(sample, 'panel.zip'));
    await page.getByTestId('plugin-scope').selectOption('projects');
    await page.getByTestId('plugin-project-' + project.id).check();
    await expect(page.getByText('Действует в проектах: ' + project.key)).toBeVisible();
    await capture(page, '08-plugin-consent', {fullPage: true});
    await page.getByTestId('plugin-consent').click();
    await expect.poll(installed, {timeout: 20_000}).toBe(true);
    await expect(page.getByTestId('plugin-row-issue-panel')).toBeVisible();
    await capture(page, '09-plugin-catalog');
    await page.goto('/browse/' + issue.key);
    const panel = pluginPanel(page);
    await expect(panel.contentFrame().locator('iframe').contentFrame().locator('#key')).toHaveText(issue.key);
    await expect(panel.contentFrame().locator('iframe').contentFrame().locator('#title')).toHaveText(titles.api);
    await capture(page, '10-issue-plugin-panel', {dark: true, fullPage: true, settle: panelTheme(page)});
  });

  await test.step('Журнал аудита: токен, вебхук и плагин', async () => {
    const audit = async (action: string) =>
      (await body<ResultPage<AuditEntry>>(await request.get('/api/admin/audit?action=' + action), 200)).items;
    await expect.poll(async () => (await audit('tokens.accounts'))
      .some(entry => entry.event === 'tokenCreated' && entry.objectName === bot.token)).toBe(true);
    const recorded = async (action: string, route: string) => (await audit(action))
      .some(entry => entry.details.method === 'POST' && entry.details.route === route && entry.actorId === adminId);
    await expect.poll(() => recorded('webhook.project.manage', '/projects/:projectId/webhooks')).toBe(true);
    await expect.poll(() => recorded('plugins.configure', '/admin/plugins')).toBe(true);
    await page.goto('/admin/audit');
    // Other suites share this instance and add newer entries, so narrow the journal to account credentials.
    await page.getByLabel('Действие', {exact: true}).selectOption('tokens.accounts');
    await page.getByRole('button', {name: 'Применить', exact: true}).click();
    await expect(page.getByText('Создан токен «' + bot.token + '»', {exact: true}).first()).toBeVisible();
    await expect(page.getByText('Создана сервисная учётка «' + bot.name + '»', {exact: true}).first()).toBeVisible();
    await capture(page, '11-audit', {dark: true});
    for (const [action, step] of [['webhook.project.manage', '12-audit-webhook'], ['plugins.configure', '13-audit-plugin']] as const) {
      await page.getByLabel('Действие', {exact: true}).selectOption(action);
      const filtered = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/admin/audit' && new URL(response.url()).searchParams.get('action') === action);
      await page.getByRole('button', {name: 'Применить', exact: true}).click();
      await body(await filtered, 200);
      await expect(page.getByText('Записей по заданным условиям нет')).toHaveCount(0);
      await expect(page.locator('tbody tr').first()).toBeVisible();
      await capture(page, step);
    }
  });

  const context = await browser.newContext({baseURL, locale: 'ru-RU', viewport: {width: 1440, height: 960}});
  try {
    const colleague = await context.newPage();
    colleague.on('pageerror', error => errors.push(error.message));
    const {hidden, visible, contractorTag, contractorSecret, contractorMail} = await test.step('Негатив: участник без доступа к уровню безопасности', async () => {
      const contractorMail = await createGreenmailAccount(contractor.email);
      const invite = await body<{url: string; userId: string}>(await request.post('/api/invites', {
        headers, data: {name: contractor.name, email: contractor.email},
      }), 201);
      await body(await context.request.post('/api/invites/accept', {
        headers, data: {token: new URL(invite.url).searchParams.get('token'), password: contractor.password},
      }), 204);
      await body(await request.post(projectApi + '/members', {headers, data: {userId: invite.userId, role: 'admin'}}), 201);
      await colleague.goto('/login');
      await colleague.getByLabel('Электронная почта', {exact: true}).fill(contractor.email);
      await colleague.getByLabel('Пароль', {exact: true}).fill(contractor.password);
      await colleague.getByRole('button', {name: 'Войти', exact: true}).click();
      await expect(colleague).toHaveURL(/\/projects\/?$/);
      await profile(context.request, headers, contractor.name);
      // Only field edits made after the level is set reach the contractor's mailbox.
      await receiveMailImmediately(context.request, headers, contractorMail, {created: false, assigned: false});

      const level = await body<{id: string}>(await request.post(projectApi + '/permission-levels', {
        headers, data: {name: 'Коммерческая тайна', principals: ['user:' + adminId]},
      }), 201);
      const hidden = await body<Issue>(await request.post(projectApi + '/issues', {headers, data: {title: titles.hidden, assigneeId: invite.userId}}), 201);
      const visible = await body<Issue>(await request.post(projectApi + '/issues', {headers, data: {title: titles.visible, assigneeId: invite.userId}}), 201);
      await body(await request.put('/api/issues/' + hidden.key + '/security', {headers, data: {levelId: level.id}}), 204);
      await body(await context.request.get('/api/issues/' + hidden.key), 404);
      await body(await context.request.get('/api/issues/' + visible.key), 200);

      const contractorTag = randomBytes(6).toString('hex');
      const hook = await body<{item: {id: string}; secret: string}>(await context.request.post(projectApi + '/webhooks', {
        headers, data: {name: 'Подрядчик: изменения задач', url: receiverOrigin + '/events/' + contractorTag, events: ['issue.updated']},
      }), 201);
      // The secured issue changes first, so the later visible notification proves the mail subscriber passed it.
      for (const [item, title] of [[hidden, titles.hiddenEdited], [visible, titles.visibleEdited]] as const)
        await body(await request.patch('/api/issues/' + item.key, {headers, data: {title}}), 200);
      return {hidden, visible, contractorTag, contractorSecret: hook.secret, contractorMail};
    });

    await test.step('Вебхук подрядчика: та же пачка событий без скрытой задачи', async () => {
      const boards = await body<ResultPage<Board>>(await request.get(projectApi + '/boards'), 200);
      const board = await body<Board>(await request.get('/api/boards/' + boards.items[0]!.id), 200);
      const sprint = await body<Sprint>(await request.post('/api/boards/' + board.id + '/sprints', {
        headers, data: {name: 'Декабрьская приёмка', startDate: '2026-12-01', endDate: '2026-12-14'},
      }), 201);
      // One request moves both issues, so both webhooks receive the same coalesced event.
      await body(await request.post('/api/boards/' + board.id + '/move', {
        headers, data: {version: board.version, issueIds: [hidden.id, visible.id], sprintId: sprint.id},
      }), 200);
      const pair = [hidden.key, visible.key].sort();
      const full = async () => (await receiptsOf(page, adminTag)).map(receipt => signedPayload(receipt, hookSecret))
        .find(payload => payload.event === 'issue.updated' && JSON.stringify(issueKeys(payload)) === JSON.stringify(pair));
      await expect.poll(async () => !!await full(), {timeout: 20_000}).toBe(true);
      const eventId = (await full())!.id;
      const mine = async () => (await receiptsOf(page, contractorTag)).map(receipt => signedPayload(receipt, contractorSecret));
      await expect.poll(async () => (await mine()).find(payload => payload.id === eventId)?.objects.length, {timeout: 20_000}).toBe(1);
      const delivered = await mine();
      expect(issueKeys(delivered.find(payload => payload.id === eventId)!)).toEqual([visible.key]);
      expect(delivered.some(payload => payload.objects.some(item => item.kind === 'issue' && item.key === visible.key
        && item.changes?.some(change => change.field === 'title' && change.after === titles.visibleEdited)))).toBe(true);
      for (const receipt of await receiptsOf(page, contractorTag)) {
        expect(receipt.body).not.toContain(hidden.id);
        expect(receipt.body).not.toContain(hidden.key);
        expect(receipt.body).not.toContain(titles.hidden);
      }
    });

    await test.step('Почта подрядчика: письмо о видимой задаче есть, о скрытой — нет', async () => {
      const issueMail = async () => (await readMailbox(contractorMail)).filter(mail => mail.subject?.startsWith('[' + projectSpec.key + '-'));
      await expect.poll(async () => (await issueMail()).some(mail => mail.subject === '[' + visible.key + '] ' + titles.visibleEdited),
        {timeout: 30_000}).toBe(true);
      for (const mail of await readMailbox(contractorMail)) {
        expect(mail.subject ?? '').not.toContain(hidden.key);
        expect(mail.text ?? '').not.toContain(hidden.key);
        expect(mail.text ?? '').not.toContain(titles.hidden);
      }
    });

    await test.step('Панель плагина подрядчика: видимая задача читается, скрытая — нет', async () => {
      await colleague.goto('/browse/' + visible.key);
      const panel = pluginPanel(colleague);
      await expect(panel.contentFrame().locator('iframe').contentFrame().locator('#title')).toHaveText(titles.visibleEdited);
      expect(await bridgeGet(panel, '/issues/' + visible.key)).toMatchObject({ok: true, title: titles.visibleEdited});
      expect(await bridgeGet(panel, '/issues/' + hidden.key)).toMatchObject({ok: false, status: 404});
      await capture(colleague, '14-contractor-visible-issue', {dark: true, fullPage: true, settle: panelTheme(colleague)});
      await colleague.goto('/browse/' + hidden.key);
      await expect(colleague.locator('main').getByRole('alert')).toContainText('Запись не найдена или недоступна');
      await expect(colleague.getByText(titles.hidden)).toHaveCount(0);
      await expect(colleague.locator('iframe')).toHaveCount(0);
      await capture(colleague, '15-contractor-hidden-issue', {dark: true});
    });

    await test.step('Администратор удаляет плагин-пример', async () => {
      const removal = await body<{id: string}>(await request.delete('/api/admin/plugins/issue-panel', {headers, data: {confirm: true}}), 202);
      await expect.poll(async () => (await body<{status: string}>(await request.get('/api/admin/plugins/operations/' + removal.id), 200)).status,
        {timeout: 20_000}).toBe('done');
    });

    await test.step('Администратор включает двухэтапную проверку и входит с кодом из приложения', async () => {
      await page.goto('/profile/security');
      await page.getByRole('button', {name: 'Настроить двухэтапную проверку'}).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Пароль', {exact: true}).fill(admin.password);
      await dialog.getByRole('button', {name: 'Продолжить настройку'}).click();
      const secret = await dialog.getByLabel('Ключ для ручной настройки').inputValue();
      await dialog.getByLabel('Код из приложения').fill(authenticatorCode(secret));
      await dialog.getByRole('button', {name: 'Подтвердить код'}).click();
      const recovery = (await dialog.getByLabel('Резервные коды', {exact: true}).inputValue()).split('\n');
      expect(recovery).toHaveLength(10);
      await dialog.getByRole('button', {name: 'Коды сохранены'}).click();
      await expect(page.getByText('Неиспользованных резервных кодов: 10', {exact: true})).toBeVisible();
      let disabled: Awaited<ReturnType<typeof request.delete>> | undefined;
      try {
        await body(await request.post('/api/auth/logout', {headers}), 204);
        await page.goto('/login');
        await page.getByLabel('Электронная почта', {exact: true}).fill(admin.email);
        await page.getByLabel('Пароль', {exact: true}).fill(admin.password);
        await page.getByRole('button', {name: 'Войти', exact: true}).click();
        await expect(page.getByRole('heading', {name: 'Двухэтапная проверка', exact: true})).toBeVisible();
        await capture(page, '16-admin-two-step-sign-in', {dark: true});
        await page.getByLabel('Код из приложения').fill(authenticatorCode(secret, 1));
        await page.getByRole('button', {name: 'Подтвердить код'}).click();
        await expect(page).toHaveURL(/\/projects\/?$/);
        expect((await body<{id: string}>(await request.get('/api/profile'), 200)).id).toBe(adminId);
      } finally {
        disabled = await request.delete('/api/profile/mfa/totp', {headers, data: {password: admin.password, code: recovery[0]}});
      }
      await body(disabled, 204);
    });
  } finally {
    await context.close();
  }
  expect(errors).toEqual([]);
});
