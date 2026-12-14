import { expect, signIn, test } from './fixtures';
import { inspect } from './screen-audit';

test.use({trace: 'off', locale: 'ru-RU'});

const fragment = (attributes: string) => `<style>.topbar{display:flex;width:420px}.name{max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}</style>
  <header class="topbar"><span class="name" ${attributes}>Пример Владельца Администратор склада</span></header>`;

test('header audit accepts a deliberate ellipsis with the full name in title and still catches an accidental cut', async ({page}) => {
  await page.setContent(fragment('title="Пример Владельца Администратор склада"'));
  expect((await inspect(page)).truncatedHeader).toEqual([]);
  await page.setContent(fragment(''));
  expect((await inspect(page)).truncatedHeader).toHaveLength(1);
  await page.setContent(fragment('title="Другое имя"'));
  expect((await inspect(page)).truncatedHeader).toHaveLength(1);
});

test('a long user name is shortened in the header and complete in the tooltip and the profile menu', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const name = 'Пример Очень-Длинного-Имени, администратор центрального склада';
  expect((await page.request.patch('/api/profile', {headers, data: {name, language: 'ru', theme: 'system'}})).status()).toBe(200);
  await page.setViewportSize({width: 1440, height: 960});
  await page.goto('/');
  const label = page.locator('.user-menu summary > span:nth-child(2)');
  await expect(label).toHaveAttribute('title', name);
  await expect(label).toHaveText(name);
  expect(await label.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  await page.locator('.user-menu summary').click();
  await expect(page.locator('.user-menu .popover')).toContainText(name);
  expect((await inspect(page)).truncatedHeader).toEqual([]);
});
