import { type APIResponse } from '@playwright/test';
import type { Issue, IssueComment, MailPreferences, Page, Project } from '../packages/shared/src';
import {
  createGreenmailAccount, greenmailHost, greenmailImapPort, greenmailSmtpPort, readMailbox, sendGreenmail,
} from '../apps/api/test/fixtures/greenmail';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';
import { verifyMailAddress } from './mail-verification';

async function payload<T>(response: APIResponse, status: number) {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return JSON.parse(body) as T;
}

test('issue edit sends localized mail and a reply reaches the issue through GreenMail', {tag:'@fixture:greenmail'}, async ({page, browser, baseURL, administrator}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);

  const sender = await createGreenmailAccount(uniqueEmail('roundtrip-sender'));
  const receiver = await createGreenmailAccount(uniqueEmail('roundtrip-reader'));
  const inbox = await createGreenmailAccount(uniqueEmail('inbox'));
  await payload(await request.put('/api/admin/mail/smtp', {headers, data: {
    host: greenmailHost, port: greenmailSmtpPort, security: 'tls', from: sender.email,
    username: sender.login, password: sender.password,
  }}), 200);

  const project = await payload<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey('MROUND'), name: 'Почтовая обработка заявок'},
  }), 201);
  const projectPath = '/api/projects/' + project.id;
  const reader = {name: 'Пример Получателя', email: receiver.email};
  const invite = await payload<{url: string; userId: string}>(await request.post('/api/invites', {headers, data: reader}), 201);
  const context = await browser.newContext({baseURL});
  try {
    const readerPassword = 'Пароль-Подтверждения-72';
    expect((await context.request.post('/api/invites/accept', {
      headers, data: {token: new URL(invite.url).searchParams.get('token'), password: readerPassword},
    })).status()).toBe(204);
    expect((await context.request.post('/api/auth/login', {
      headers, data: {email: reader.email, password: readerPassword},
    })).status()).toBe(200);
    await payload(await request.post(projectPath + '/members', {headers, data: {userId: invite.userId, role: 'member'}}), 201);
    await payload(await context.request.patch('/api/profile', {
      headers, data: {name: reader.name, language: 'en', timeZone: 'Asia/Yekaterinburg', theme: 'system'},
    }), 200);
    const issue = await payload<Issue>(await request.post(projectPath + '/issues', {
      headers, data: {title: 'Уточнить время разгрузки', assigneeId: invite.userId},
    }), 201);

    await verifyMailAddress(context.request, headers, receiver);

    const preferences = await payload<MailPreferences>(await context.request.get('/api/mail/preferences'), 200);
    await payload(await context.request.put('/api/mail/preferences', {headers, data: {...preferences, enabled: true, timing:'immediate'}}), 200);
    const handler = await payload<{id: string}>(await request.post(projectPath + '/mail/handlers', {headers, data: {
      enabled: true, host: greenmailHost, port: greenmailImapPort, username: inbox.login, password: inbox.password,
      address: inbox.email, folder: 'INBOX', successFolder: null, errorFolder: 'Errors', intervalSeconds: 15,
      createIssue: false, commentOnReply: true, issueTypeId: null, componentId: null,
      unknownSender: 'reject', serviceAccountId: null, requireAuthentication: false, authservId: null, senderLimitPerHour: 20,
    }}), 201);

    await page.goto('/browse/' + issue.key);
    await page.getByRole('button', {name: 'Изменить поле «Заголовок»'}).click();
    const updatedTitle = 'Согласовать время разгрузки на терминале № 4';
    await page.getByLabel('Заголовок', {exact: true}).fill(updatedTitle);
    await page.locator('.issue-title-block').getByRole('button', {name: 'Сохранить', exact: true}).click();
    await expect(page.getByRole('heading', {name: updatedTitle, exact: true})).toBeVisible();

    const subject = '[' + issue.key + '] ' + updatedTitle;
    const mailbox = async () => (await readMailbox(receiver)).find(mail => mail.subject === subject && mail.text?.includes('Fields updated'));
    await expect.poll(async () => !!await mailbox(), {timeout: 20_000}).toBe(true);
    const notification = (await mailbox())!;
    expect(notification.html).toContain('<html lang="en">');
    expect(notification.html).toContain('href="' + baseURL + '/browse/' + issue.key + '"');
    expect(notification.text).toContain(baseURL + '/browse/' + issue.key);
    expect(notification.headers.get('auto-submitted')).toBe('auto-generated');
    expect(notification.messageId).toBeTruthy();
    const reply = notification.replyTo?.value[0]?.address;
    expect(reply).toMatch(new RegExp('^' + inbox.email.split('@')[0] + '\\+[^@]+@example\\.test$'));

    const comment = 'Разгрузка подтверждена на 18:45, водитель предупреждён.';
    await sendGreenmail(receiver, {
      to: reply, envelope: {from: receiver.email, to: inbox.email}, subject: 'Re: ' + subject,
      inReplyTo: notification.messageId, references: notification.messageId,
      text: comment + '\n\nOn Sat, Nov 28, 2026 at 6:40 PM Taskcup wrote:\n> ' + updatedTitle + '\n\n-- \nПолучатель',
    });
    expect((await request.post(projectPath + '/mail/handlers/' + handler.id + '/check', {headers, data: {}})).status()).toBe(202);
    await expect.poll(async () => {
      const result = await request.get('/api/issues/' + issue.key + '/comments');
      if (!result.ok()) return undefined;
      const {items} = await result.json() as Page<IssueComment>;
      return items.find(item => item.authorId === invite.userId)?.body;
    }, {timeout: 25_000}).toBe(comment);
    await page.reload();
    await expect(page.getByText(comment, {exact: true})).toBeVisible();
  } finally {
    await context.close();
  }
});
