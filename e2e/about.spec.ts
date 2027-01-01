import {expect, signIn, taskcupHeaders, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

test('the version is shown after sign-in and only administrators see the system state', async ({page, administrator, baseURL, browser, request}) => {
  await page.goto('/login');
  await expect(page.getByRole('button', {name: 'Войти', exact: true})).toBeVisible();
  await expect(page.locator('.side-version')).toHaveCount(0);
  expect((await request.get('/api/about')).status()).toBe(401);

  const headers = await signIn(page.request, administrator, baseURL!);
  await page.goto('/');
  await page.locator('.side-version:visible').click();
  await expect(page).toHaveURL(/\/about$/);
  await expect(page.getByRole('heading', {level: 1})).toBeVisible();
  await expect(page.locator('header .crumb')).toContainText('О системе');
  await expect(page.locator('.about-facts').nth(1)).toContainText('PostgreSQL');
  await captureScreen(page, 'about-screens', 'about-admin');

  const person = {name: 'Кладовщик', email: uniqueEmail('about-member'), password: 'Длинный-Пароль-Склада-721'};
  const invitation = await page.request.post('/api/invites', {headers, data: {name: person.name, email: person.email}});
  expect(invitation.status()).toBe(201);
  const {url} = await invitation.json() as {url: string};
  const accepted = await request.post('/api/invites/accept', {headers: taskcupHeaders(baseURL!), data: {
    token: new URL(url).searchParams.get('token'), password: person.password,
  }});
  expect(accepted.status()).toBe(204);
  const context = await browser.newContext({baseURL, locale: 'ru-RU'});
  try {
    await signIn(context.request, person, baseURL!);
    const member = await context.newPage();
    await member.goto('/about');
    await expect(member.locator('.about-facts')).toHaveCount(1);
    await captureScreen(member, 'about-screens', 'about-member', ['light']);
  } finally {
    await context.close();
  }
});
