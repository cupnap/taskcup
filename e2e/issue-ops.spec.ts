import type {APIRequestContext, APIResponse, Page} from '@playwright/test';
import type {Issue, IssueOptions, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

async function payload<T>(response: APIResponse, status: number) {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return (body ? JSON.parse(body) : undefined) as T;
}

async function project(request: APIRequestContext, headers: Record<string, string>, name: string) {
  return payload<Project>(await request.post('/api/projects',{
    headers, data:{key:projectKey('PACK'),name},
  }),201);
}

async function issue(request: APIRequestContext, headers: Record<string, string>, project: Project, title: string) {
  return payload<Issue>(await request.post('/api/projects/' + project.id + '/issues',{headers,data:{title}}),201);
}

async function operate(page: Page, title: string) {
  await page.getByRole('button',{name:'Действия с задачей'}).click();
  await page.getByRole('button',{name:title,exact:true}).click();
  return page.getByRole('dialog',{name:title,exact:true});
}

async function screenshot(page: Page, name: string) {
  await captureScreen(page,'ui',name);
}

test('issue actions copy the key and reveal the archive confirmation', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const warehouse = await project(page.request,headers,'Складская логистика');
  const operation = await issue(page.request,headers,warehouse,'Согласовать выдачу заказа в ночную смену');
  await page.addInitScript(() => {
    // Capture the text written to the clipboard. The Docker browser uses an insecure origin.
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async (text: string) => {
      document.documentElement.dataset.copied = text;
    }}});
  });
  // The watch button joins the toolbar after a separate read, which can finish while the menu is open.
  const watchersPath = '**/api/issues/' + operation.key + '/watchers';
  let releaseWatchers = () => {};
  const watchers = new Promise<void>(resolve => {releaseWatchers = resolve;});
  await page.route(watchersPath, async route => {
    await watchers;
    await route.continue();
  });
  await page.goto('/browse/' + operation.key);
  const actions = page.getByRole('button', {name:'Действия с задачей'});
  const assign = page.getByRole('button', {name:'Поручить агенту',exact:true});
  await expect(assign).toBeVisible();
  await expect(actions).toBeVisible();
  await actions.focus();
  await actions.press('Enter');
  await expect(page.getByRole('button', {name:'Копировать ключ'})).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440);
  releaseWatchers();
  await expect(page.getByRole('button', {name:/^(не )?наблюдать/i})).toBeVisible();
  await page.unroute(watchersPath);
  await screenshot(page,'card-actions');
  await page.getByRole('button', {name:'Копировать ключ'}).click();
  await expect(page.locator('html')).toHaveAttribute('data-copied',operation.key);
  await actions.click();
  await page.getByRole('button', {name:'Копировать ссылку'}).click();
  await expect(page.locator('html')).toHaveAttribute('data-copied',baseURL + '/browse/' + operation.key);
  let dialog = await operate(page,'В архив');
  await expect(dialog).toContainText(operation.key);
  await screenshot(page,'archive-confirmation');
  await page.keyboard.press('Escape');
  await expect(actions).toBeFocused();

  dialog = await operate(page,'В архив');
  await dialog.getByRole('button',{name:'В архив',exact:true}).click();
  await expect(page.getByText('Задача в архиве',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Удалить задачу',exact:true})).toHaveCount(0);
  await expect(page.locator('.issue-card [role=alert]')).toHaveCount(0);
  await screenshot(page,'archived-card');
  await page.getByRole('link',{name:'Архив задач',exact:true}).click();
  await expect(page.getByRole('link',{name:new RegExp(operation.key)})).toBeVisible();
  await screenshot(page,'archived-list');
  await page.getByRole('button',{name:'Восстановить ' + operation.key}).click();
  dialog = page.getByRole('dialog',{name:'Восстановить'});
  await screenshot(page,'restore-confirmation');
  await dialog.getByRole('button',{name:'Восстановить',exact:true}).click();
  await expect(page.getByText('В архиве пока нет задач.')).toBeVisible();

  await page.goto('/browse/' + operation.key);
  await page.getByRole('button',{name:'Удалить задачу',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Удалить',exact:true}).click();
  await page.getByLabel('Действия со списком задач').click();
  await page.getByRole('link',{name:'Корзина',exact:true}).click();
  await expect(page.getByText(operation.title,{exact:true})).toBeVisible();
  await screenshot(page,'trash-list');
  await page.getByRole('button',{name:'Восстановить ' + operation.key}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Восстановить',exact:true}).click();
  await expect(page.getByText('Корзина пуста.')).toBeVisible();

  const obsolete = await payload<Issue>(await page.request.post('/api/projects/' + warehouse.id + '/issues',{
    headers,data:{title:'Ошибочный акт приёмки'},
  }),201);
  await payload(await page.request.delete('/api/issues/' + obsolete.key,{headers}),204);
  await page.reload();
  const purgeButton = page.getByRole('button',{name:'Удалить ' + obsolete.key + ' навсегда'});
  await purgeButton.click();
  const permanent = page.getByRole('dialog',{name:'Удалить навсегда'});
  await expect(permanent.getByRole('button',{name:'Отмена',exact:true})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(permanent).toHaveCount(0);
  await expect(purgeButton).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(permanent).toBeVisible();
  await screenshot(page,'permanent-delete-confirmation');
  await permanent.getByRole('button',{name:'Удалить навсегда',exact:true}).click();
  await expect(page.getByText('Корзина пуста.')).toBeVisible();

  await payload(await page.request.patch('/api/profile',{
    headers,data:{name:administrator.name, language:'en', theme:'system'},
  }),200);
  await page.goto('/browse/' + operation.key);
  await expect(page.locator('html')).toHaveAttribute('lang','en');
  await page.getByRole('button',{name:'Issue actions'}).click();
  await expect(page.getByRole('button',{name:'Copy key',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Archive',exact:true})).toBeVisible();
});

test('description templates, pasted summaries and TQL bulk archiving work from the project screens', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const warehouse = await project(page.request,headers,'Приёмка оборудования');
  const path = '/projects/' + warehouse.id;
  const template = '## Приёмка\n\nЗапишите номер накладной и время прибытия.';
  await page.goto(path + '/settings/description-templates');
  await expect(page.getByRole('heading',{name:'Шаблоны описания'})).toBeVisible();
  await page.getByRole('textbox',{name:'Описание',exact:true}).fill(template);
  await screenshot(page,'description-templates');
  await page.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'Шаблон сохранён'})).toBeVisible();

  await page.getByRole('button',{name:'Создать задачу',exact:true}).click();
  let dialog = page.getByRole('dialog',{name:'Создать задачу',exact:true});
  await expect(dialog.getByRole('textbox',{name:'Описание',exact:true})).toContainText('Запишите номер накладной и время прибытия.');
  await screenshot(page,'create-with-template');
  await page.keyboard.press('Escape');

  await page.goto(path + '/issues');
  await page.getByLabel('Действия со списком задач').click();
  await page.getByRole('button',{name:'Создать несколько задач',exact:true}).click();
  dialog = page.getByRole('dialog',{name:'Создать несколько задач'});
  await dialog.getByRole('textbox',{name:'Названия задач'}).fill('Сверить накладную № 41\n\nПодтвердить место разгрузки');
  await expect(dialog.getByText('Задач к созданию: 2')).toBeVisible();
  await screenshot(page,'bulk-create');
  await dialog.getByRole('button',{name:'Создать несколько задач',exact:true}).click();
  await expect(page.getByText('Сверить накладную № 41',{exact:true})).toBeVisible();
  await expect(page.getByText('Подтвердить место разгрузки',{exact:true})).toBeVisible();

  await page.getByLabel('Действия со списком задач').click();
  await page.getByRole('button',{name:'Архивировать задачи',exact:true}).click();
  dialog = page.getByRole('dialog',{name:'Архивировать задачи'});
  await expect(dialog.getByRole('textbox',{name:'Запрос TQL'})).toHaveValue(new RegExp('project = "' + warehouse.key + '"'));
  await screenshot(page,'bulk-archive');
  await dialog.getByRole('button',{name:'Архивировать задачи',exact:true}).click();
  await expect(page.getByText('Архивация завершена',{exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:/Сверить накладную/u})).toBeVisible();
  await expect(page.getByRole('link',{name:'Скачать список в CSV'})).toHaveAttribute('href',new RegExp('/archive/export'));
  await screenshot(page,'bulk-archive-result');
});

test('bulk archive reports skipped keys as a count', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const warehouse = await project(page.request,headers,'Проверка грузовых документов');
  const visible = await issue(page.request,headers,warehouse,'Сверить документы разгрузки');
  const unavailable = warehouse.key + '-999';
  await page.goto('/projects/' + warehouse.id + '/issues/archive');
  await page.getByRole('button',{name:'Архивировать задачи',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'Архивировать задачи'});
  await dialog.getByRole('combobox',{name:'Какие задачи архивировать'}).selectOption('keys');
  await dialog.getByRole('textbox',{name:'Ключи задач'}).fill(visible.key + '\n' + unavailable);
  await dialog.getByRole('button',{name:'Архивировать задачи',exact:true}).click();
  const result = page.getByRole('status').filter({hasText:'Архивация завершена'});
  await expect(result).toContainText('Пропущено задач: 1');
  await expect(result).not.toContainText(unavailable);
  await expect(page.getByRole('link',{name:/Сверить документы разгрузки/u})).toBeVisible();
  await screenshot(page,'bulk-archive-skipped');
});

test('cloning, splitting, linked creation, conversion, move and share use the issue card', async ({page, baseURL, administrator}) => {
  test.setTimeout(180000);
  const headers = await signIn(page.request,administrator,baseURL!);
  const source = await project(page.request,headers,'Комплектация заказов');
  const target = await project(page.request,headers,'Курьерская доставка');
  const parent = await issue(page.request,headers,source,'Подготовить маршрут на вторник');
  const work = await issue(page.request,headers,source,'Проверить накладные ночной смены');
  const original = '/browse/' + work.key;
  const options = await payload<IssueOptions>(await page.request.get('/api/projects/' + source.id + '/issue-options'),200);

  await page.goto(original);
  let dialog = await operate(page,'Клонировать');
  await expect(dialog.getByRole('textbox',{name:'Заголовок'})).toHaveValue('Копия: ' + work.title);
  await dialog.getByRole('textbox',{name:'Заголовок'}).fill('Проверить накладные дневной смены');
  await dialog.getByRole('checkbox',{name:'Вложения'}).check();
  await screenshot(page,'clone');
  await dialog.getByRole('button',{name:'Клонировать',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Проверить накладные дневной смены'})).toBeVisible();

  await page.goto(original);
  dialog = await operate(page,'Разделить');
  await dialog.getByRole('textbox',{name:'Заголовок'}).fill('Сверить накладные подрядчика');
  await dialog.getByRole('spinbutton',{name:'Баллы новой задачи'}).fill('3');
  await screenshot(page,'split');
  await dialog.getByRole('button',{name:'Разделить',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Сверить накладные подрядчика'})).toBeVisible();

  await page.goto(original);
  dialog = await operate(page,'Создать связанную задачу');
  await dialog.getByRole('textbox',{name:'Заголовок'}).fill('Уточнить накладные у поставщика');
  await expect(dialog.getByRole('combobox',{name:'Связь с ' + work.key})).toBeVisible();
  await screenshot(page,'create-linked');
  await dialog.getByRole('button',{name:'Создать связанную задачу',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Уточнить накладные у поставщика'})).toBeVisible();

  await page.goto(original);
  dialog = await operate(page,'Поделиться');
  await expect(dialog.getByRole('textbox',{name:'Ссылка на задачу'})).toHaveValue(baseURL + original);
  const search = dialog.getByRole('searchbox',{name:'Найти получателя'});
  await search.fill('получатель из несуществующего отдела');
  await expect(dialog.getByText('Получатели не найдены.')).toBeVisible();
  await search.clear();
  await expect(dialog.getByRole('button',{name:'Отправить письмо',exact:true})).toBeDisabled();
  await screenshot(page,'share');
  await page.keyboard.press('Escape');

  dialog = await operate(page,'Преобразовать в подзадачу');
  await dialog.getByRole('combobox',{name:'Тип',exact:true}).selectOption(options.types.find(({subtask}) => subtask)!.id);
  await dialog.getByRole('searchbox',{name:'Родитель',exact:true}).fill(parent.key);
  await dialog.getByRole('button',{name:new RegExp(parent.key)}).click();
  await dialog.getByRole('combobox',{name:'Статус',exact:true}).selectOption(options.statuses.find(({category}) => category === 'in_progress')!.id);
  await screenshot(page,'convert-to-subtask');
  await dialog.getByRole('button',{name:'Сохранить',exact:true}).click();
  const fields = page.getByRole('region',{name:'Поля задачи',exact:true});
  await expect(fields.getByRole('definition').filter({has:page.getByRole('button',{name:'Изменить поле «Тип»'})})).toHaveText(new RegExp('^Подзадача'));

  dialog = await operate(page,'Преобразовать в задачу');
  await dialog.getByRole('combobox',{name:'Тип',exact:true}).selectOption(options.types.find(({isDefault}) => isDefault)!.id);
  await expect(dialog.getByRole('combobox',{name:'Статус',exact:true})).toBeVisible();
  await screenshot(page,'convert-to-work-item');
  await dialog.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(fields.getByRole('definition').filter({has:page.getByRole('button',{name:'Изменить поле «Тип»'})})).toHaveText(new RegExp('^Задача'));

  dialog = await operate(page,'Изменить тип');
  await dialog.getByRole('combobox',{name:'Тип',exact:true}).selectOption(options.types.find(({name}) => name === 'Баг')!.id);
  await expect(dialog.getByRole('combobox',{name:'Статус',exact:true})).toBeVisible();
  await screenshot(page,'change-type');
  await dialog.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(fields.getByRole('definition').filter({has:page.getByRole('button',{name:'Изменить поле «Тип»'})})).toHaveText(new RegExp('^Баг'));

  dialog = await operate(page,'Перенести в другой проект');
  await dialog.getByRole('combobox',{name:'Проект назначения'}).selectOption(target.id);
  await expect(dialog.getByRole('combobox',{name:'Статус',exact:true})).toBeVisible();
  const move = dialog.getByRole('button',{name:'Перенести в другой проект',exact:true});
  await captureScreen(page,'ui','move',undefined,async () => {
    await expect(move).toBeInViewport({ratio:1});
  });
  await move.click();
  await expect(page).toHaveURL(new RegExp('/browse/' + target.key + '-[0-9]+$'));
  const newPath = new URL(page.url()).pathname;
  await page.goto(original);
  await expect(page).toHaveURL(new RegExp(newPath + '$'));
  await expect(page.getByRole('heading',{name:work.title})).toBeVisible();
});
