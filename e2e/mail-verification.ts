import { expect, type APIRequestContext } from '@playwright/test';
import { readMailbox, type GreenmailAccount } from '../apps/api/test/fixtures/greenmail';

const subjects = ['Verify your Taskcup email', 'Подтверждение почты Taskcup'];

export async function verifyMailAddress(request: APIRequestContext, headers: Record<string, string>, mailbox: GreenmailAccount) {
  if ((await (await request.get('/api/mail/verification')).json() as {verified: boolean}).verified) return;
  expect((await request.post('/api/mail/verification/request', {headers, data: {}})).status()).toBe(202);
  let code = '';
  await expect.poll(async () => {
    const message = (await readMailbox(mailbox)).find(mail => subjects.includes(mail.subject ?? ''));
    code = message?.text?.match(/^\d{8}$/m)?.[0] ?? '';
    return code;
  }).toMatch(/^\d{8}$/);
  expect((await request.post('/api/mail/verification/confirm', {headers, data: {code}})).status()).toBe(204);
  expect(await (await request.get('/api/mail/verification')).json()).toEqual({verified: true});
}
