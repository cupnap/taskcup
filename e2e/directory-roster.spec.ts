import type {LinkResult, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({trace: 'off', locale: 'ru-RU'});

test('project colleagues can open the profile without seeing hidden contact details', async ({page, browser, baseURL, administrator}) => {
  test.setTimeout(120_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const created = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('HR'), name: 'Планирование кадровой поддержки'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const project = await created.json() as Project;
  const person = {name: 'Пример Участника Каталога', email: uniqueEmail('roster')};
  const issued = await page.request.post('/api/invites', {headers, data: person});
  expect(issued.status(), await issued.text()).toBe(201);
  const invitation = await issued.json() as LinkResult;

  const context = await browser.newContext({baseURL});
  try {
    const password = 'Дежурство-По-Средам-742';
    const claimed = await context.request.post('/api/invites/accept', {
      headers, data: {token: new URL(invitation.url).searchParams.get('token'), password},
    });
    expect(claimed.status(), await claimed.text()).toBe(204);
    await signIn(context.request, {...person, password}, baseURL!);
    const saved = await context.request.patch('/api/profile', {
      headers, data: {name: person.name, theme: 'system', language: 'ru', jobTitle: 'Инженер системной поддержки', emailVisibility: 'hidden'},
    });
    expect(saved.status(), await saved.text()).toBe(200);
  } finally {
    await context.close();
  }

  const path = '/projects/' + project.id + '/settings/members';
  const added = await page.request.post('/api/projects/' + project.id + '/members', {
    headers, data: {userId: invitation.userId, role: 'member'},
  });
  expect(added.status(), await added.text()).toBe(201);
  await page.goto(path);
  const name = page.getByRole('button', {name: person.name, exact: true});
  await name.click();
  const profile = page.getByRole('dialog', {name: person.name});
  await expect(profile.getByText('Инженер системной поддержки')).toBeVisible();
  await expect(page.getByText(person.email)).toHaveCount(0);
  await captureScreen(page, 'directory', 'project-person');
  await page.keyboard.press('Escape');
  await expect(name).toBeFocused();
});
