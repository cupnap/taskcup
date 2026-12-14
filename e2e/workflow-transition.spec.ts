import {saveEvidenceScreenshot} from './screenshots';
import {type Page} from '@playwright/test';
import type {Issue, WorkflowState} from '../packages/shared/src';
import {expect, projectEvents, projectKey, signIn, test, type Account} from './fixtures';

async function projectFixture(page: Page, baseURL: string, admin: Account, prefix: string) {
  const {request} = page;
  const headers = await signIn(request, admin, baseURL);
  const create = async (url: string, data: object) => {
    const response = await request.post(url, {headers, data});
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const project = await create('/api/projects', {key: projectKey(prefix), name: 'Приёмка поставок'});
  return {headers, create, path: '/api/projects/' + project.id};
}

test('publishing a status migration refreshes the open issue list, filters and card', async ({page, baseURL, administrator}) => {
  const {headers, create, path} = await projectFixture(page, baseURL!, administrator, 'PERE');
  const {live, version} = await (await page.request.get(path + '/workflow')).json() as WorkflowState;
  const working = live.statuses.find(({category}) => category === 'in_progress')!;
  const todo = live.statuses.find(({category}) => category === 'todo')!;
  const issue: Issue = await create(path + '/issues', {title: 'Проверить возврат на склад', statusId: working.id});
  live.statuses = live.statuses.filter(({id}) => id !== working.id);
  const flow = live.workflows[0]!;
  flow.statusIds = flow.statusIds.filter((id) => id !== working.id);
  flow.transitions = flow.transitions.filter(({from, to}) => from !== working.id && to !== working.id);
  const draft = await page.request.put(path + '/workflow/draft', {headers, data: {version, scheme: live}});
  expect(draft.ok(), await draft.text()).toBe(true);

  await projectEvents(page, path.slice('/api'.length) + '/issues?issue=' + issue.key);
  const rowStatus = page.getByRole('row').filter({hasText: issue.title}).locator('.issue-status');
  const card = page.locator('.issue-card');
  const cardStatus = card.locator('.issue-status-trigger');
  const retiredOption = page.locator(`.issue-filters select option[value="${working.id}"]`);
  await expect(rowStatus).toHaveText(working.name);
  await expect(cardStatus).toHaveText(working.name);
  await expect(retiredOption).toHaveCount(1);

  await create(path + '/workflow/publish', {version: (await draft.json()).version, moves: {[working.id]: todo.id}});
  await expect(rowStatus).toHaveText(todo.name);
  await expect(cardStatus).toHaveText(todo.name);
  const migratedHistory = card.locator('.issue-history-values').filter({hasText: working.name});
  await expect(migratedHistory.first().locator('dd')).toHaveText([working.name, todo.name]);
  await expect(retiredOption).toHaveCount(0);
});

test('Russian issue card opens a transition screen and submits its required custom field', async ({page, baseURL, administrator}) => {
  const {request} = page;
  const {headers, create, path} = await projectFixture(page, baseURL!, administrator, 'PRIEM');
  const field = await create(path + '/custom-fields', {kind: 'text', name: 'Номер акта приёмки'});
  const {live, version} = await (await request.get(path + '/workflow')).json() as WorkflowState;
  const done = live.statuses.find((s) => s.category === 'done')!;
  const working = live.statuses.find((s) => s.category === 'in_progress')!;
  Object.assign(live.workflows[0]!.transitions.find((e) => e.to === done.id)!, {
    name: 'Подтвердить приёмку', screenFields: [field.id, 'description'], requiredFields: [field.id],
  });
  const draft = await request.put(path + '/workflow/draft', {headers, data: {version, scheme: live}});
  expect(draft.ok(), await draft.text()).toBe(true);
  await create(path + '/workflow/publish', {version: (await draft.json()).version});
  const issue: Issue = await create(path + '/issues', {title: 'Принять поставку для северного склада'});
  await page.goto('/browse/' + issue.key);
  const trigger = page.locator('.issue-status-trigger');
  await trigger.click();
  await page.getByRole('button', {name: working.name, exact: true}).click();
  await expect(trigger).toContainText(working.name);
  await trigger.click();
  await page.getByRole('button', {name: done.name, exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Подтвердить приёмку'});
  await expect(dialog).toBeVisible();
  const number = dialog.getByRole('textbox', {name: /Номер акта приёмки/});
  await expect(number).toBeEmpty();
  await dialog.getByRole('button', {name: done.name, exact: true}).click();
  await expect(number).toBeFocused();
  await number.fill('СП-148/26');
  await dialog.getByRole('textbox', {name: /Описание/}).fill('Комплектность и маркировка проверены.');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    await expect(dialog).toBeInViewport({ratio: 1});
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await saveEvidenceScreenshot(page, 'transition-dialog-ru-' + width + '.png');
  }
  await dialog.getByRole('button', {name: done.name, exact: true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toContainText(done.name);
  await expect(page.getByText('СП-148/26', {exact: true}).first()).toBeVisible();
  const saved: Issue = await (await request.get('/api/issues/' + issue.key)).json();
  // Text custom fields use the visual editor by default, so the screen stores a document.
  expect(saved.extensions?.customFields).toEqual({[field.id]: {
    type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: 'СП-148/26'}]}],
  }});
  expect(saved.description).toBe('Комплектность и маркировка проверены.');
});

test('published status colors, long field labels and transition editor insets on desktop and mobile', async ({page, baseURL, administrator}) => {
  const {headers, create, path} = await projectFixture(page, baseURL!, administrator, 'RAZM');
  const fieldName = 'Согласование сопроводительных документов для отправки поставщику';
  await create(path + '/custom-fields', {kind: 'text', name: fieldName});
  const {live, version}: WorkflowState = await (await page.request.get(path + '/workflow')).json();
  const initial = live.statuses.find((s) => s.id === live.workflows[0]!.initialStatusId)!;
  initial.color = '#7542ab';
  const draft = await page.request.put(path + '/workflow/draft', {headers, data: {version, scheme: live}});
  expect(draft.ok(), await draft.text()).toBe(true);
  await create(path + '/workflow/publish', {version: (await draft.json()).version});
  const issue: Issue = await create(path + '/issues', {title: 'Проверить документы к поставке'});
  const projectPath = '/projects/' + issue.projectId;
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => consoleErrors.push(error.message));
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    const capture = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await saveEvidenceScreenshot(page, name + '-ru-' + width + '.png');
    };
    for (const [view, url] of [['list', projectPath + '/issues'], ['card', '/browse/' + issue.key]] as const) {
      await page.goto(url);
      const badge = page.locator('.issue-status').filter({hasText: initial.name});
      await badge.waitFor({state: 'visible'});
      expect.soft(await badge.evaluate((el) => getComputedStyle(el).backgroundColor), view + ' status color').toBe('rgb(117, 66, 171)');
      if (view === 'card') {
        const label = page.getByText(fieldName, {exact: true});
        await label.waitFor({state: 'visible'});
        const splitWords = await label.evaluate((el) => {
          const node = el.firstChild!;
          return Array.from(node.textContent!.matchAll(/\S+/g)).filter((match) => {
            const range = document.createRange();
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            return range.getClientRects().length > 1;
          }).map((match) => match[0]);
        });
        expect.soft(splitWords, 'word wrapping on card').toEqual([]);
      }
      await capture('review-status-' + view);
    }
    await page.goto(projectPath + '/settings/workflow');
    if (width === 1440) await page.getByRole('button', {name: 'Создать черновик'}).click();
    await page.getByRole('button', {name: 'Добавить переход'}).click();
    const dialog = page.getByRole('dialog', {name: 'Добавить переход'});
    const nameInput = dialog.getByRole('textbox', {name: 'Название'});
    await nameInput.waitFor({state: 'visible'});
    const control = (await nameInput.boundingBox())!;
    const frame = (await dialog.boundingBox())!;
    expect.soft(control.x - frame.x, 'left inset of the transition name').toBeGreaterThanOrEqual(12);
    expect.soft(frame.x + frame.width - control.x - control.width, 'right inset of the transition name').toBeGreaterThanOrEqual(12);
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const shortCheck = dialog.getByRole('checkbox', {name: 'Заголовок', exact: true}).first();
    const longCheck = dialog.getByRole('checkbox', {name: fieldName, exact: true}).first();
    await longCheck.waitFor({state: 'visible'});
    expect.soft((await longCheck.boundingBox())!.width, 'checkbox beside a wrapped field name').toBe((await shortCheck.boundingBox())!.width);
    await capture('review-transition-form');
    await dialog.getByRole('button', {name: 'Отмена'}).click();
  }
  expect(consoleErrors).toEqual([]);
});

test('resolution choices and a custom resolution remain available on the transition screen and issue card', async ({page, baseURL, administrator}) => {
  const {request} = page;
  const {headers, create, path} = await projectFixture(page, baseURL!, administrator, 'ACT');
  const label = 'Поставка принята с замечаниями';
  const resolution = await create('/api/admin/issue-config/resolutions', {name: label});
  const {live, version}: WorkflowState = await (await request.get(path + '/workflow')).json();
  const done = live.statuses.find(status => status.category === 'done')!;
  Object.assign(live.workflows[0]!.transitions.find(edge => edge.to === done.id)!, {
    name: 'Подтверждение акта', screenFields: ['resolutionId'], requiredFields: ['resolutionId'],
  });
  const draft = await request.put(path + '/workflow/draft', {headers, data: {version, scheme: live}});
  expect(draft.ok(), await draft.text()).toBe(true);
  await create(path + '/workflow/publish', {version: (await draft.json()).version});
  const issue: Issue = await create(path + '/issues', {title: 'Оформить акт приёмки палет'});
  await page.goto('/browse/' + issue.key);
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await page.locator('.issue-status-trigger').click();
  await page.getByRole('button', {name: done.name, exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Подтверждение акта'});
  const choice = dialog.getByRole('combobox', {name: /Резолюция/});
  await expect(choice).toBeVisible();
  await choice.focus();
  await expect(choice).toBeFocused();
  await choice.selectOption({label});
  await expect(choice).toHaveValue(resolution.id);

  const capture = async (name: string) => {
    for (const width of [1440, 390]) {
      await page.setViewportSize({width, height: width === 390 ? 844 : 960});
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({colorScheme});
        expect(await page.evaluate(() => ({
          fits: document.documentElement.scrollWidth <= innerWidth,
          theme: getComputedStyle(document.documentElement).colorScheme,
        }))).toEqual({fits: true, theme: colorScheme});
        await saveEvidenceScreenshot(page, 'resolution-' + name + '-ru-' + width + '-' + colorScheme + '.png');
      }
    }
  };
  await capture('transition');
  await dialog.getByRole('button', {name: done.name, exact: true}).click();
  await expect(dialog).toHaveCount(0);
  const field = page.locator('.issue-fields').getByText(label, {exact: true});
  await expect(field).toBeVisible();
  await field.scrollIntoViewIfNeeded();
  await capture('card');
  const saved: Issue = await (await request.get('/api/issues/' + issue.key)).json();
  expect(saved.resolution?.id).toBe(resolution.id);
});
