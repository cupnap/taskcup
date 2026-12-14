import { type APIResponse } from '@playwright/test';
import type { Board, Issue, Project } from '../packages/shared/src';
import { expect, projectEvents, projectKey, signIn, test } from './fixtures';

async function payload<T>(response: APIResponse, status: number): Promise<T> {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return JSON.parse(body) as T;
}

test('five board viewers keep independently paged columns during live edits, moves and deletions', async ({page, browser, baseURL, administrator}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  const project = await payload<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey('SCL'), name: 'Складская логистика'},
  }), 201);
  const path = '/projects/' + project.id;
  const board = await payload<Board>(await request.post('/api' + path + '/boards', {
    headers, data: {kind: 'kanban', name: 'Выдача грузов'},
  }), 201);
  const [todo, working] = board.columns;
  const events = await projectEvents(page, path + '/issues');
  await expect(page.getByRole('heading', {name: 'Задач пока нет'})).toBeVisible();
  const listRequests: URL[] = [];
  let releaseReads = () => {};
  const holdReads = new Promise<void>(resolve => { releaseReads = resolve; });
  const pendingReads: Promise<void>[] = [];
  const listPath = (url: URL) => url.pathname === '/api' + path + '/issues';
  await page.route(listPath, route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET') {
      listRequests.push(url);
      const read = holdReads.then(() => route.continue());
      pendingReads.push(read);
      return read;
    }
    return route.continue();
  });
  let first: Issue;
  const tail: Issue[] = [];
  try {
    first = await payload<Issue>(await request.post('/api' + path + '/issues', {
      headers, data: {title: 'Проверить маркировку контейнеров'},
    }), 201);
    for (let index = 1; index <= 51; index++) {
      tail.push(await payload<Issue>(await request.post('/api' + path + '/issues', {
        headers, data: {title: 'Согласовать разгрузку по накладной № ' + (5100 + index)},
      }), 201));
    }
    await events.delivered('issue.created', [first, ...tail].map(({id}) => id));
    await expect.poll(() => listRequests.some(url => url.searchParams.has('ids'))).toBe(true);
    expect(listRequests.filter(url => !url.searchParams.has('ids'))).toHaveLength(1);
    expect(listRequests.filter(url => url.searchParams.has('ids'))).toHaveLength(1);
  } finally {
    releaseReads();
    await Promise.all(pendingReads);
    await page.unroute(listPath);
  }
  await expect(page.getByRole('button', {name: tail.at(-1)!.title, exact: true})).toBeVisible();
  const state = await page.context().storageState();
  const contexts = await Promise.all(Array.from({length: 5}, () => browser.newContext({baseURL, storageState: state})));
  try {
    const viewers = await Promise.all(contexts.map(async (context) => {
      const viewer = await context.newPage();
      const requests: URL[] = [];
      viewer.on('request', (req) => {
        const url = new URL(req.url());
        if (url.pathname === '/api/boards/' + board.id + '/cards') requests.push(url);
      });
      await projectEvents(viewer, path + '/boards?board=' + board.id);
      await expect(viewer.locator('.board-card[aria-label="' + first.key + '"]')).toBeVisible();
      expect.soft(requests.map((url) => url.searchParams.get('columnId')).sort())
        .toEqual(board.columns.map(({id}) => id).sort());
      const more = viewer.locator('.board-column-pagination[data-column-id="' + todo!.id + '"] button');
      await expect(more).toBeVisible();
      const before = requests.length;
      await more.click();
      await expect(viewer.locator('.board-card[aria-label="' + tail.at(-1)!.key + '"]')).toBeVisible();
      expect(requests.slice(before).map((url) => url.searchParams.get('columnId'))).toEqual([todo!.id]);
      return {viewer, requests, count: requests.length};
    }));
    const title = 'Проверить пломбы после сортировки';
    const issuePath = '/api/issues/' + first.key;
    await payload(await request.patch(issuePath, {headers, data: {title}}), 200);
    await Promise.all(viewers.map(({viewer}) =>
      expect(viewer.locator('.board-card[aria-label="' + first.key + '"]')).toContainText(title)));
    await payload(await request.post('/api/boards/' + board.id + '/move', {
      headers, data: {version: board.version, issueIds: [first.id], columnId: working!.id},
    }), 200);
    await Promise.all(viewers.map(({viewer}) =>
      expect(viewer.getByRole('group', {name: working!.name, exact: true}).locator('.board-card')).toHaveAttribute('aria-label', first.key)));
    expect((await request.delete(issuePath, {headers})).status()).toBe(204);
    await Promise.all(viewers.map(async ({viewer, requests, count}) => {
      await expect(viewer.locator('.board-card[aria-label="' + first.key + '"]')).toHaveCount(0);
      expect.soft(requests.slice(count).map((url) => url.pathname + url.search)).toEqual([]);
      await expect(viewer.locator('.board-card[aria-label="' + tail.at(-1)!.key + '"]')).toBeVisible();
    }));
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});
