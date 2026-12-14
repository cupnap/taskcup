import {saveEvidenceScreenshot, screenshotBuffer} from './screenshots';
import { type APIResponse, type Page } from '@playwright/test';
import type { Issue, IssueOptions, Project } from '../packages/shared/src';
import { expect, projectEvents, projectKey, signIn, test } from './fixtures';

const issueTitles = [
  'Сверить интервалы доставки в календаре',
  'Добавить фильтр по способу получения',
  'Уточнить подсказку при выборе склада',
  'Синхронизировать справочник пунктов выдачи',
  'Проверить возвраты после смены статуса',
  'Восстановить историю отменённых заказов',
  'Согласовать порядок ночной приёмки',
  'Поправить отображение времени в накладной',
  'Показать предельный вес в карточке заказа',
  'Проверить уведомления в мобильном кабинете',
  'Обновить справочник складских зон',
  'Разобрать дубли в отчёте по доставке',
];

async function payload<T>(response: APIResponse, status: number): Promise<T> {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return JSON.parse(body) as T;
}

async function capture(page: Page, name: string, fullPage = false) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await expect.poll(() => page.evaluate(() => ({
        fits: document.documentElement.scrollWidth <= window.innerWidth,
        theme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits: true, theme});
      const breadcrumbs = page.locator('.topbar .project-crumbs');
      if (await breadcrumbs.count()) {
        await expect(breadcrumbs.getByText('Платформа доставки', {exact: true})).toBeInViewport();
        const [trail, actions] = await Promise.all([
          breadcrumbs.boundingBox(), page.locator('.toolbar-slots').boundingBox(),
        ]);
        expect(trail && actions && (
          trail.y >= actions.y + actions.height || trail.x + trail.width <= actions.x
        )).toBeTruthy();
      }
      await saveEvidenceScreenshot(page, name + '-' + width + '-' + theme + '.png', {animations: 'disabled', fullPage});
    }
  }
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme: 'light'});
}

test('project issues, inline preview and full issue card work in Russian at both widths and themes', async ({page, baseURL, administrator}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  const actor = await payload<{id: string}>(await request.get('/api/profile'), 200);
  const project = await payload<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey('DOST'), name:'Платформа доставки', description:'Кабинет службы доставки'},
  }), 201);
  const path = '/projects/' + project.id;
  const options = await payload<IssueOptions>(await request.get('/api' + path + '/issue-options'), 200);
  const list = '/api' + path + '/issues';
  const items = await Promise.all(issueTitles.map(async (title, index) =>
    payload<Issue>(await request.post(list, {
      headers, data: {
        title,
        typeId: options.types[index % 4]!.id,
        statusId: options.statuses[index % 3]!.id,
        priorityId: options.priorities[index % 5]!.id,
        assigneeId: index % 4 === 0 ? null : actor.id,
        labels: index % 3 === 0 ? ['склад', 'регламент'] : ['доставка'],
        dueDate: index % 3 === 0 ? '2026-12-14' : null,
      },
    }), 201),
  ));
  const description = 'Проверить расчёт интервалов после обновления расписания складов.\n\n- Сверить слоты на будни и выходные.\n- Сохранить результаты для команды поддержки.\n\n**Готово**, когда ближайший интервал совпадает с данными в накладной.';
  const issue = await payload<Issue>(await request.post(list, {
    headers, data: {
      title: 'Проверить ближайший интервал доставки',
      description, labels: ['доставка', 'интервалы'],
      typeId: options.types[1]!.id,
      priorityId: options.priorities[1]!.id,
      statusId: options.statuses[1]!.id,
      assigneeId: actor.id,
      dueDate: '2026-12-16',
    },
  }), 201);
  const child = await payload<Issue>(await request.post(list, {
    headers, data: {title:'Сверить расписание северного склада', parentId: issue.id, typeId: options.types.find((type) => type.subtask)!.id},
  }), 201);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(path);
  const issuesTab = page.getByRole('link', {name: 'Задачи', exact: true});
  await expect(issuesTab).toBeVisible();
  await issuesTab.click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByText(issue.title, {exact: true})).toBeVisible();
  await expect.soft(page.locator('header.topbar').getByRole('navigation', {name: 'Хлебные крошки'})).toContainText('Платформа доставки');
  const icons = await page.locator('tbody .issue-type').evaluateAll((badges) => {
    const icons = new Map<string, {path: string | null; color: string}>();
    for (const badge of badges) {
      const type = badge.getAttribute('data-type');
      const icon = badge.querySelector('svg');
      if (type && icon) icons.set(type, {path: icon.querySelector('path')?.getAttribute('d') ?? null, color: getComputedStyle(icon).color});
    }
    return Object.fromEntries(icons);
  });
  expect.soft(Object.keys(icons).sort()).toEqual(['bug', 'epic', 'story', 'subtask', 'task']);
  expect.soft(new Set(Object.values(icons).map(({path}) => path)).size).toBe(5);
  expect.soft(new Set(Object.values(icons).map(({color}) => color)).size).toBe(5);
  await capture(page, 'issues-list');

  await test.step('refresh the open list when another client updates an issue', async () => {
    const title = 'Сверить интервалы доставки по обновлённому календарю';
    const updated = await request.patch('/api/issues/' + items[0]!.key, {headers, data: {title}});
    expect(updated.status()).toBe(200);
    await expect(page.getByText(title, {exact: true})).toBeVisible();
  });

  await test.step('open and close issue preview using Escape', async () => {
    await page.getByText(issue.title, {exact: true}).click();
    await expect(page.getByText('Сверить слоты на будни и выходные.', {exact: true})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText('Сверить слоты на будни и выходные.', {exact: true})).toHaveCount(0);
  });

  const issueApi = '/api/issues/' + issue.key;
  const link = await request.post(issueApi + '/links', {headers, data: {targetKey: items[1]!.key, type: 'relates'}});
  expect(link.status()).toBe(201);
  const comment = await request.post(issueApi + '/comments', {
    headers, data: {body: 'В расписании на выходные подтверждены два слота. Проверю праздничные дни отдельно.'},
  });
  expect(comment.status()).toBe(201);
  const listPreview = await screenshotBuffer(page, {animations: 'disabled'});
  const image = await request.post(issueApi + '/attachments', {
    headers,
    multipart: {file: {name: 'Проверка интервалов.png', mimeType: 'image/png', buffer: listPreview}},
  });
  expect(image.status()).toBe(201);
  await page.goto('/browse/' + issue.key);
  await expect(page.getByRole('heading', {name: issue.title, exact: true})).toBeVisible();
  const breadcrumb = page.locator('header.topbar').getByRole('navigation', {name: 'Хлебные крошки'});
  await expect.soft(breadcrumb.getByRole('link', {name: 'Платформа доставки'})).toBeVisible({timeout: 2000});
  await expect.soft(breadcrumb.locator('[aria-current=page]')).toHaveText(issue.key, {timeout: 2000});
  const status = page.getByRole('button', {name: 'В работе', exact: true});
  await expect(status).toBeVisible();
  await test.step('choose an available transition using the status button', async () => {
    await status.click();
    await expect(page.getByRole('button', {name: 'Готово', exact: true})).toBeVisible();
    await expect(page.getByRole('button', {name: 'К выполнению', exact: true})).toBeVisible();
    await expect(page.locator('.issue-status').first()).toHaveCSS('white-space', 'nowrap');
    await page.getByRole('button', {name: 'Готово', exact: true}).click();
    await expect(page.getByRole('button', {name: 'Готово', exact: true})).toBeVisible();
  });
  await expect(page.getByText(child.title, {exact: true})).toBeVisible();
  const preview = page.getByRole('img', {name: 'Проверка интервалов.png'});
  await expect(preview).toBeVisible();
  await expect.poll(() => preview.evaluate((element) => (element as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  await capture(page, 'issue-card', true);

  const newDescriptionVersion = await test.step('recover from a concurrent description edit', async () => {
    await page.getByRole('button', {name: 'Изменить поле «Описание»'}).click();
    await page.getByRole('textbox', {name: 'Описание', exact: true}).fill('Черновик с уточнением накладной.');
    const description = 'Коллега уже сверил интервалы в накладной.';
    const edited = await payload<Issue>(await request.patch(issueApi, {
      headers, data: {description, descriptionVersion: issue.descriptionVersion},
    }), 200);
    await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
    await expect(page.getByRole('alert').filter({hasText: 'Текст изменился, пока вы редактировали'})).toBeVisible();
    await expect(page.getByRole('button', {name: 'Сравнить', exact: true})).toBeFocused();
    await page.getByRole('button', {name: 'Взять текущую', exact: true}).click();
    await expect(page.getByRole('textbox', {name: 'Описание', exact: true})).toContainText(description);
    await page.getByRole('button', {name: 'Отмена', exact: true}).click();
    await expect(page.locator('.issue-description .issue-markdown').getByText(description, {exact: true})).toBeVisible();
    return edited.descriptionVersion;
  });

  await test.step('render script markup as text in description, comment and filename', async () => {
    const script = '<script>window.__taskcupXss = 1</script>';
    const badName = '<script>.txt';
    const patch = await request.patch(issueApi, {headers, data:{description: script, descriptionVersion: newDescriptionVersion}});
    expect(patch.status()).toBe(200);
    const posted = await request.post(issueApi + '/comments', {headers, data:{body: script}});
    expect(posted.status()).toBe(201);
    const upload = await request.post(issueApi + '/attachments', {
      headers,
      multipart: {file: {name: badName, mimeType: 'text/plain', buffer: Buffer.from('акт приёмки')}},
    });
    expect(upload.status()).toBe(201);
    await page.reload();
    await page.getByRole('button', {name: 'Комментарии', exact: true}).click();
    await expect(page.getByText(script, {exact: true})).toHaveCount(2);
    await expect(page.getByText(badName, {exact: true})).toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, '__taskcupXss'))).toBeUndefined();
    expect(await page.locator('script').filter({hasText:'window.__taskcupXss = 1'}).count()).toBe(0);
  });
  await test.step('update a second-page row in place without changing the scroll offset', async () => {
    const events = await projectEvents(page, path + '/issues');
    const backlog: Issue[] = [];
    for (let offset = 0; offset < 75; offset += 25) {
      backlog.push(...await Promise.all(Array.from({length: 25}, async (_, index) => payload<Issue>(
        await request.post(list, {headers, data: {title: 'Проверить готовность зоны отправления ' + (offset + index + 1)}}), 201,
      ))));
    }
    await events.delivered('issue.created', backlog.map(({id}) => id));
    await page.goto(path + '/issues');
    await expect(page.locator('tbody tr')).toHaveCount(50);
    const scroll = () => page.evaluate(() => {
      const content = document.querySelector('main')!;
      return {page: scrollY, content: content.scrollTop};
    });
    await page.locator('tbody tr').last().scrollIntoViewIfNeeded();
    await expect(page.getByText(issue.title, {exact: true})).toBeAttached();
    await page.getByText(issue.title, {exact: true}).scrollIntoViewIfNeeded();
    const before = await scroll();
    const count = await page.locator('tbody tr').count();
    const untouched = page.getByText('Проверить готовность зоны отправления 60', {exact: true});
    const marker = await untouched.evaluateHandle((element) => element);
    const updatedTitle = 'Интервалы переданы диспетчеру второй смены';
    const refreshes: (string | null)[] = [];
    const record = (next: {url: () => string}) => {
      const url = new URL(next.url());
      if (url.pathname === list) refreshes.push(url.searchParams.get('ids'));
    };
    page.on('request', record);
    expect((await request.patch(issueApi, {headers, data: {title: updatedTitle}})).status()).toBe(200);
    await expect.soft(page.getByText(updatedTitle, {exact: true})).toBeAttached({timeout: 3500});
    await expect.soft(page.locator('tbody tr')).toHaveCount(count, {timeout: 2000});
    expect.soft(await scroll()).toEqual(before);
    expect.soft(await marker.evaluate((element) => element.isConnected)).toBe(true);
    page.off('request', record);
    expect.soft(refreshes).toEqual([issue.id]);
    await page.goto('/browse/' + issue.key);
  });
  await test.step('find and create issues with the toolbar shortcuts', async () => {
    await page.locator('main').focus();
    await page.keyboard.press('/');
    const search = page.getByRole('searchbox', {name: 'Поиск задач', exact: true});
    await expect.soft(search).toBeFocused({timeout: 2000});
    await search.fill(issue.key);
    await search.dispatchEvent('keydown', {code: 'KeyC', key: 'с', bubbles: true});
    await expect(page.getByRole('dialog', {name: 'Создать задачу'})).toHaveCount(0);
    const match = page.locator('.issue-search-results').getByRole('link', {name: new RegExp(issue.key)});
    await expect(match).toBeVisible();
    await search.press('Escape');
    await expect(search).toHaveCount(0);

    await page.locator('main').dispatchEvent('keydown', {code: 'KeyC', key: 'с', bubbles: true});
    const dialog = page.getByRole('dialog', {name: 'Создать задачу'});
    await expect.soft(dialog).toBeVisible({timeout: 2000});
    await dialog.getByLabel('Проект', {exact: true}).selectOption(project.id);
    const title = 'Согласовать окна выдачи посылок на выходных';
    await dialog.getByLabel('Заголовок', {exact: true}).fill(title);
    await dialog.getByRole('button', {name: 'Создать задачу', exact: true}).click();
    await expect(page.getByRole('heading', {name: title, exact: true})).toBeVisible();
    await expect(page).toHaveURL(new RegExp('/browse/' + project.key + '-[1-9][0-9]*$'));
  });
  expect(errors).toEqual([]);
});
