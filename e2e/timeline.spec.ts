import {join} from 'node:path';
import {readFile} from 'node:fs/promises';
import type {APIResponse} from '@playwright/test';
import type {Board, Issue, IssueOptions, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU', acceptDownloads: true});

async function payload<T>(result: Promise<APIResponse>, status: number): Promise<T> {
  const response = await result;
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return (body ? JSON.parse(body) : undefined) as T;
}

function relativeDate(offset: number) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

test('Project Timeline displays dependencies, progress, sprints and release markers and exports the selected view', async ({page, baseURL, administrator}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await payload(request.patch('/api/profile', {headers, data:{name: administrator.name, language: 'ru', theme:'system'}}), 200);
  const project = await payload<Project>(request.post('/api/projects', {
    headers, data:{key: projectKey('TL'), name: 'Переезд распределительного центра'},
  }), 201);
  const path = '/projects/' + project.id;
  const config = await payload<IssueOptions>(request.get('/api' + path + '/issue-options'), 200);
  const issue = (data: Record<string, unknown>) => payload<Issue>(request.post('/api' + path + '/issues', {headers,data}), 201);
  const epic = await issue({title: 'Открыть новый терминал', typeId: config.types.find(type => type.epic)!.id});
  const first = await issue({
    title: 'Подготовить зону погрузки', parentId: epic.id, dueDate: relativeDate(2),
    labels: ['склад'], extensions: {startDate: relativeDate(-3)},
  });
  const second = await issue({
    title: 'Принять первую поставку', parentId: epic.id, dueDate: relativeDate(7),
    labels: ['склад'], extensions: {startDate: relativeDate(2)},
  });
  const done = config.statuses.find(status => status.category === 'done')!;
  const completed = await issue({title:'Проверить пропуска', labels:['склад']});
  await payload(request.patch('/api/issues/' + completed.key, {headers,data:{statusId: done.id}}), 200);
  await payload(request.patch('/api/issues/' + first.key, {headers,data:{statusId: done.id}}), 200);
  await payload(request.post('/api/issues/' + first.key + '/links', {headers,data:{type:'blocks', targetKey:second.key}}), 201);
  const {items: [board]} = await payload<{items: Board[]}>(request.get('/api' + path + '/boards'), 200);
  await payload(request.post('/api/boards/' + board!.id + '/sprints', {
    headers, data:{name: 'Переезд · первая неделя', startDate: relativeDate(-5), endDate: relativeDate(9)},
  }), 201);
  await payload(request.post('/api' + path + '/versions', {
    headers, data:{name: 'Открытие терминала', releaseDate: relativeDate(5)},
  }), 201);
  const open = async () => {
    await page.goto(path);
    await page.getByRole('link', {name:'Таймлайн', exact:true}).click();
    await expect(page.getByRole('heading', {name:'Таймлайн', exact:true})).toBeVisible();
  };
  await open();
  const plot = (key: string) => page.locator('.timeline-plot-row[data-issue-key="' + key + '"]');
  const dependency = page.locator('.timeline-dependency[data-source-key="' + first.key + '"][data-target-key="' + second.key + '"]');
  await expect(plot(first.key)).toHaveAttribute('data-start-date', relativeDate(-3));
  await expect(plot(epic.key)).toHaveAttribute('data-due-date', relativeDate(7));
  await expect(page.locator('.timeline-epic-count[title="Выполнено 1 из 2"]')).toBeVisible();
  await expect(dependency).toHaveAttribute('data-conflict', 'true');
  await expect(page.locator('.timeline-release-marker')).toHaveCount(1);
  await expect(page.locator('.timeline-sprint-bar')).toHaveCount(1);
  await expect(page.locator('.timeline-today')).toHaveCount(1);
  await captureScreen(page, 'timeline', 'roadmap', undefined, async () => {
    await expect.poll(async () => {
      const today = await page.locator('.timeline-today').boundingBox();
      const labels = await page.locator('.timeline-frozen').boundingBox();
      const chart = await page.locator('.timeline-gantt').boundingBox();
      return !!today && !!labels && !!chart && today.x >= labels.x + labels.width && today.x < chart.x + chart.width;
    }).toBe(true);
  });
  const view = page.locator('summary').filter({hasText:'Настройки вида'});
  await view.click();
  await captureScreen(page, 'timeline', 'view');
  await page.getByRole('checkbox', {name:'Маркеры релизов',exact:true}).uncheck();
  await expect(page.locator('.timeline-release-marker')).toHaveCount(0);
  await page.getByRole('checkbox', {name:'Маркеры релизов',exact:true}).check();
  await view.press('Escape');
  await expect(view).toBeFocused();
  await expect(page.locator('.timeline-release-marker')).toHaveCount(1);

  await page.getByRole('button', {name:'Свернуть ' + epic.key}).press('Enter');
  await expect(plot(first.key)).toHaveCount(0);
  const collapsedLinks = page.getByRole('button', {name:'Зависимости задачи ' + epic.key, exact:true});
  await collapsedLinks.press('Enter', {timeout: 5000});
  const collapsedDetails = page.getByRole('dialog', {name:'Зависимости задачи ' + epic.key, exact:true});
  await expect(collapsedDetails.getByRole('link', {name:first.key, exact:true})).toBeVisible();
  await expect(collapsedDetails.getByRole('link', {name:second.key, exact:true})).toBeVisible();
  await expect(collapsedDetails.getByText('Сроки задач пересекаются.', {exact:false})).toBeVisible();
  await captureScreen(page, 'timeline', 'collapsed-dependencies');
  await page.keyboard.press('Escape');
  await expect(collapsedLinks).toBeFocused();
  await page.getByRole('button', {name:'Развернуть ' + epic.key}).press('Enter');
  await expect(plot(first.key)).toBeVisible();
  for (const scale of ['Недели', 'Кварталы', 'Месяцы'])
    await page.getByRole('button', {name:scale,exact:true}).click();
  await page.getByRole('button', {name:'Следующий период'}).click();
  await expect(page.locator('.timeline-today')).toHaveCount(0);
  await page.getByRole('button', {name:'Сегодня',exact:true}).click();
  await expect(page.locator('.timeline-today')).toHaveCount(1);

  await page.getByRole('button', {name:new RegExp('^Изменить даты ' + first.key)}).press('Enter');
  const dates = page.getByRole('dialog', {name:'Сроки задачи ' + first.key});
  await expect(dates.getByLabel('Дата начала', {exact:true})).toBeFocused();
  await captureScreen(page, 'timeline', 'dates');
  const newDate = relativeDate(1).split('-').reverse().join('.');
  await dates.getByLabel('Срок', {exact:true}).fill(newDate);
  await dates.getByRole('button', {name:'Сохранить даты',exact:true}).click();
  await expect(dates).toBeHidden();
  await expect(plot(first.key)).toHaveAttribute('data-due-date', relativeDate(1));
  await expect(dependency).toHaveAttribute('data-conflict', 'false');

  const bar = plot(first.key).locator('.timeline-schedule-bar');
  await bar.scrollIntoViewIfNeeded();
  const barBox = (await bar.boundingBox())!;
  await page.mouse.move(barBox.x + barBox.width / 2, barBox.y + barBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(barBox.x + barBox.width / 2 - 14, barBox.y + barBox.height / 2, {steps:4});
  await page.mouse.up();
  await expect(plot(first.key)).toHaveAttribute('data-start-date', relativeDate(-5));
  await expect(plot(first.key)).toHaveAttribute('data-due-date', relativeDate(-1));

  await dependency.press('Enter');
  const detail = page.getByRole('dialog', {name:'Зависимость', exact:true});
  await expect(detail.getByRole('link', {name: first.key})).toBeVisible();
  await captureScreen(page, 'timeline', 'dependency');
  await detail.getByRole('button', {name:'Удалить зависимость',exact:true}).click();
  await expect(dependency).toHaveCount(0);

  await page.getByRole('button', {name:'Добавить зависимость',exact:true}).click();
  const add = page.getByRole('dialog', {name:'Добавить зависимость',exact:true});
  await add.getByRole('searchbox', {name:'Блокирующая задача',exact:true}).fill(first.key);
  await add.getByRole('button', {name:new RegExp(first.key)}).click();
  await add.getByRole('searchbox', {name:'Заблокированная задача',exact:true}).fill(second.key);
  await add.getByRole('button', {name:new RegExp(second.key)}).click();
  await captureScreen(page, 'timeline', 'add-dependency');
  await add.getByRole('button', {name:'Добавить зависимость',exact:true}).click();
  await expect(dependency).toHaveAttribute('data-conflict', 'false');

  await page.getByRole('button', {name:'Фильтры',exact:true}).click();
  await expect(plot(completed.key)).toBeVisible();
  await page.getByLabel('Метка', {exact:true}).fill('склад');
  await page.getByLabel('Завершённые задачи', {exact:true}).uncheck();
  await expect(plot(completed.key)).toHaveCount(0);
  await expect(plot(first.key)).toBeVisible();
  await expect(plot(second.key)).toBeVisible();
  await captureScreen(page, 'timeline', 'filters', undefined, async () => {
    await expect(plot(second.key)).toBeVisible();
  });
  await page.getByLabel('Метка', {exact:true}).fill('архивные планы');
  const empty = page.getByRole('heading', {name:'Нет задач по выбранным фильтрам',exact:true});
  await expect(empty).toBeVisible();
  await captureScreen(page, 'timeline', 'empty-filter', undefined, async () => {
    await expect(empty).toBeVisible();
  });
  await empty.locator('..').getByRole('button', {name:'Сбросить фильтры',exact:true}).click();
  await expect(plot(first.key)).toBeVisible();
  await page.getByRole('button', {name:'Фильтры',exact:true}).click();

  await page.getByLabel('Название эпика', {exact:true}).fill('Согласовать вторую очередь');
  await page.getByLabel('Название эпика', {exact:true}).press('Enter');
  await expect(page.getByRole('link', {name:/Согласовать вторую очередь/})).toBeVisible();
  await page.getByRole('button', {name:'Добавить задачу в ' + epic.key,exact:true}).click();
  const childTitle = page.getByLabel('Название задачи для ' + epic.key, {exact:true});
  await expect(childTitle).toBeFocused();
  await childTitle.fill('Сверить ключи от ворот');
  await childTitle.press('Enter');
  await expect(page.getByRole('link', {name:/Сверить ключи от ворот/})).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', {name:'Скачать PNG',exact:true}).click();
  const png = await download;
  expect(png.suggestedFilename()).toMatch(/\.png$/);
  expect(await png.failure()).toBeNull();
  const bytes = await readFile((await png.path())!);
  expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  if (process.env.EVIDENCE_DIR) await png.saveAs(join(process.env.EVIDENCE_DIR, 'timeline', 'exported-roadmap.png'));

  await page.evaluate(() => {
    window.print = () => {document.documentElement.dataset.timelinePrinted = 'true';};
  });
  await page.getByRole('button', {name:'Печать',exact:true}).click();
  await expect(page.locator('html')).toHaveAttribute('data-timeline-printed', 'true');
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));

  await payload(request.patch('/api/profile', {headers, data:{name:administrator.name,language:'en',theme:'system'}}), 200);
  await page.reload();
  await expect(page.getByRole('heading', {name:'Timeline',exact:true})).toBeVisible();
  await expect(page.getByRole('button', {name:'Download PNG',exact:true})).toBeVisible();
});
