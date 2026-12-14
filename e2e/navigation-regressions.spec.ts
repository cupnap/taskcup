import type {APIResponse} from '@playwright/test';
import type {Issue, IssueOptions, Page as Results, Project, RecentIssue} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

async function read<T>(pending: Promise<APIResponse>, expected = 201): Promise<T> {
  const result = await pending;
  const body = await result.text();
  expect(result.status(), body).toBe(expected);
  return (body ? JSON.parse(body) : undefined) as T;
}

test('the project feed focuses the linked comment and the summary opens the linked epic', async ({page, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await read<Project>(page.request.post('/api/projects', {
    headers, data: {key: projectKey('FEED'), name: 'Приёмка лабораторных приборов'},
  }));
  const base = '/projects/' + project.id;
  const options = await read<IssueOptions>(page.request.get('/api' + base + '/issue-options'), 200);
  const epic = await read<Issue>(page.request.post('/api' + base + '/issues', {
    headers, data: {title: 'Поверка лабораторных приборов', typeId: options.types.find(type => type.epic)!.id},
  }));
  const issue = await read<Issue>(page.request.post('/api' + base + '/issues', {
    headers, data: {title: 'Проверить паспорта приборов', parentId: epic.id},
  }));
  const comment = await read<{id: string}>(page.request.post('/api/issues/' + issue.key + '/comments', {
    headers, data: {body: 'Сверили накладную и подтвердили комплектацию.'},
  }));
  await page.goto(base + '/activity');
  await page.getByLabel('Тип действия').selectOption('commented');
  await page.getByRole('link', {name: new RegExp(issue.key)}).press('Enter');
  const anchor = '#comment-' + comment.id;
  const target = page.locator(anchor);
  await expect(target).toHaveText(/подтвердили комплектацию/);
  await expect(page).toHaveURL('/browse/' + issue.key + anchor);
  await expect(target).toBeFocused();
  await captureScreen(page, 'review-navigation-screens', 'linked-comment', undefined, () => expect(target).toBeFocused());

  await page.goto(base);
  await page.locator('.project-summary-breakdowns').getByRole('link', {name: new RegExp(epic.key)}).press('Enter');
  await expect(page).toHaveURL('/browse/' + epic.key);
  await expect(page.getByText(epic.title, {exact: true}).first()).toBeVisible();
});

test('viewed issues and both quick search modes discard a revoked issue', async ({page, browser, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await read<Project>(page.request.post('/api/projects', {
    headers, data: {key: projectKey('ACL'), name: 'Журнал поверки на складе'},
  }));
  const base = '/projects/' + project.id;
  const title = 'Закрытая ведомость поверки весов';
  const issue = await read<Issue>(page.request.post('/api' + base + '/issues', {headers, data: {title}}));
  const level = await read<{id: string}>(page.request.post('/api' + base + '/permission-levels', {
    headers, data: {name: 'Только руководитель', principals: ['role:admin']},
  }));
  const viewer = {name: 'Пример Читателя', email: uniqueEmail('viewer'), password: 'Пароль-проверки-2027'};
  const invite = await read<{url: string; userId: string}>(page.request.post('/api/invites', {
    headers, data: {name: viewer.name, email: viewer.email},
  }));
  const context = await browser.newContext({baseURL});
  try {
    await read(context.request.post('/api/invites/accept', {
      headers, data: {token: new URL(invite.url).searchParams.get('token'), password: viewer.password},
    }), 204);
    await read(page.request.post('/api' + base + '/members', {
      headers, data: {userId: invite.userId, role: 'viewer'},
    }));
    await signIn(context.request, viewer, baseURL!);
    const viewed = await context.newPage();
    await viewed.goto('/browse/' + issue.key);
    await expect(viewed.getByText(title, {exact: true}).first()).toBeVisible();
    const recent = () => read<Results<RecentIssue>>(context.request.get('/api/views/recent-issues'), 200);
    await expect.poll(async () => (await recent()).items.some(item => item.id === issue.id)).toBe(true);
    await viewed.goto('/your-work?section=viewed');
    const stored = viewed.locator('.views-work-panel').getByRole('link', {name: new RegExp(issue.key)});
    await expect(stored).toBeVisible();
    const quickSearch = () => ({name: 'Поиск задач', exact: true});
    await viewed.getByRole('button', quickSearch()).click();
    const quickRecent = viewed.locator('.issue-search-popup').getByText(title, {exact: true});
    await expect(quickRecent).toBeVisible();
    const typed = await context.newPage();
    await typed.goto('/your-work');
    await typed.getByRole('button', quickSearch()).click();
    await typed.getByRole('searchbox').fill(issue.key);
    const quickTyped = typed.locator('.issue-search-popup').getByText(title, {exact: true});
    await expect(quickTyped).toBeVisible();
    await read(page.request.put('/api/issues/' + issue.key + '/security', {
      headers, data: {levelId: level.id},
    }), 204);
    expect((await recent()).items.some(item => item.id === issue.id)).toBe(false);
    await Promise.all([expect(stored).toHaveCount(0), expect(quickRecent).toHaveCount(0), expect(quickTyped).toHaveCount(0)]);
    await typed.getByRole('searchbox').press('Escape');
    await typed.getByRole('button', quickSearch()).click();
    await expect(typed.locator('.issue-search-popup').getByText('Задачи не найдены')).toBeVisible();
    await expect(quickTyped).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('Assigned to me shows open work and ignores completed work', async ({page, administrator, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const owner = await read<{id: string}>(page.request.get('/api/profile'), 200);
  const project = await read<Project>(page.request.post('/api/projects', {
    headers, data: {key: projectKey('DONE'), name: 'Документы складской инвентаризации'},
  }));
  const base = '/api/projects/' + project.id;
  const create = (title: string) => read<Issue>(page.request.post(base + '/issues', {headers, data: {title, assigneeId: owner.id}}));
  const open = await create('Согласовать опись склада');
  const closed = await create('Проверить нумерацию накладных');
  const options = await read<IssueOptions>(page.request.get(base + '/issue-options'), 200);
  const done = options.statuses.find(status => status.category === 'done')!;
  await read(page.request.patch('/api/issues/' + closed.key, {headers, data: {statusId: done.id}}), 200);
  await page.goto('/your-work?section=assigned');
  const panel = page.locator('.views-work-panel');
  await expect(panel.getByRole('link', {name: new RegExp(open.key)})).toBeVisible();
  await expect(panel.getByRole('link', {name: new RegExp(closed.key)})).toHaveCount(0);
});
