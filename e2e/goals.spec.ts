import type {Page} from '@playwright/test';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU'});

async function capture(page: Page, name: string, beforeCapture?: () => Promise<void>) {
  const variants = await captureScreen(page, 'goals', name, ['light','dark'], beforeCapture);
  for (const finding of Object.values(variants)) {
    expect(finding.truncated).toEqual([]);
    expect(finding.nativeControls).toEqual([]);
  }
}

test('goal hierarchy, issue links and stakeholder updates are accessible by keyboard', async ({page, baseURL, administrator}) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  const schedule = await page.request.get('/api/admin/goals/schedule',{headers});
  expect(schedule.status()).toBe(200);
  const settings = await schedule.json() as Record<string,unknown>;
  expect((await page.request.put('/api/admin/goals/schedule',{headers,data:{...settings,scoreMode:'score'}})).status()).toBe(200);
  const response = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('GLS'), name: 'Логистика возвратов'},
  });
  expect(response.status(), await response.text()).toBe(201);
  const {id} = await response.json() as {id: string};
  const project = '/projects/' + id;
  await page.goto(project + '/goals');
  const create = page.getByRole('button', {name: 'Создать цель', exact: true});
  await expect(page.getByRole('heading', {name: 'Цели', exact: true})).toBeVisible();
  await expect(page.getByText('Целей пока нет', {exact: true})).toBeVisible();
  await capture(page, 'project-goals-empty');
  await create.press('Enter');
  const editor = page.getByRole('dialog', {name: 'Создать цель', exact: true});
  const name = editor.getByLabel('Название', {exact: true});
  await expect(name).toBeFocused();
  await name.fill('Ускорить обработку возвратов');
  await editor.getByLabel('Описание', {exact: true}).fill('Сократить срок обработки с пяти дней до двух.');
  await editor.getByLabel('Плановая дата', {exact: true}).fill('25.02.2030');
  await capture(page, 'goal-editor');
  await editor.getByRole('button', {name: 'Создать цель', exact: true}).click();
  await expect(editor).toHaveCount(0);
  await expect(create).toBeFocused();
  await expect(page.getByRole('link', {name: 'Ускорить обработку возвратов', exact: true})).toBeVisible();
  await capture(page, 'project-goals');
  await page.getByRole('link', {name: 'Ускорить обработку возвратов', exact: true}).click();
  const parent = page.url();
  await expect(page.locator('time[datetime="2030-02-25"]')).toHaveText('25.02.2030');
  await page.getByRole('button', {name: 'Добавить подцель'}).click();
  const child = page.getByRole('dialog', {name: 'Добавить подцель'});
  await child.getByLabel('Название', {exact: true}).fill('Автоматизировать сверку накладных');
  await child.getByRole('button', {name: 'Добавить подцель', exact: true}).click();
  await expect(page.getByRole('link', {name: 'Автоматизировать сверку накладных'})).toBeVisible();

  await page.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const issue = page.getByRole('dialog', {name: 'Создать задачу'});
  await issue.getByLabel('Заголовок').fill('Уточнить регламент возврата');
  await issue.getByText('Выбрать цели', {exact: true}).click();
  const pasted = page.waitForResponse(reply => new URL(reply.url()).pathname === '/api' + new URL(parent).pathname &&
    reply.request().method() === 'GET');
  await issue.getByRole('searchbox', {name: 'Поиск целей'}).fill(parent);
  expect((await pasted).status()).toBe(200);
  await issue.getByRole('checkbox', {name: 'Ускорить обработку возвратов'}).check();
  await issue.getByRole('searchbox', {name: 'Поиск целей'}).clear();
  await issue.getByRole('button', {name: 'Создать цель', exact: true}).press('Enter');
  const inline = page.getByRole('dialog', {name: 'Создать цель'});
  await inline.getByLabel('Название', {exact: true}).press('Escape');
  await expect(inline).toHaveCount(0);
  await expect(issue).toBeVisible();
  await issue.getByRole('button', {name: 'Создать цель', exact: true}).press('Enter');
  await inline.getByLabel('Название', {exact: true}).fill('Сократить количество повторных обращений');
  await inline.getByRole('button', {name: 'Создать цель', exact: true}).click();
  await expect(inline).toHaveCount(0);
  await expect(issue.getByRole('button', {name: 'Убрать «Сократить количество повторных обращений»'})).toBeVisible();
  await capture(page, 'issue-goals-create');
  const created = page.waitForResponse(reply => new URL(reply.url()).pathname === '/api' + project + '/issues' &&
    reply.request().method() === 'POST');
  await issue.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  expect((await created).status()).toBe(201);
  await expect(page.getByRole('region', {name: 'Поля задачи'}).getByRole('link', {name: 'Ускорить обработку возвратов'})).toBeVisible();
  const editIssue = page.getByRole('button', {name: 'Изменить поле «Цели»'});
  await editIssue.press('Enter');
  await expect(page.getByRole('searchbox', {name: 'Поиск целей'})).toBeFocused();
  await expect(page.getByRole('checkbox', {name: 'Ускорить обработку возвратов'})).toBeChecked();
  await page.getByRole('checkbox', {name: 'Автоматизировать сверку накладных'}).check();
  await capture(page, 'issue-goals-edit');
  await page.getByRole('region', {name: 'Поля задачи'}).getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(editIssue).toBeFocused();
  await page.goto(project + '/issues?columns=goals');
  const editCell = page.getByRole('button', {name: 'Изменить поле «Цели»'});
  await editCell.press('Enter');
  const cell = page.getByRole('dialog', {name: 'Изменить поле «Цели»'});
  await expect(cell.getByRole('searchbox', {name: 'Поиск целей'})).toBeFocused();
  await cell.getByRole('checkbox', {name: 'Автоматизировать сверку накладных'}).uncheck();
  await capture(page, 'issue-goals-list');
  await cell.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(cell).toHaveCount(0);
  await expect(editCell).toBeFocused();
  await page.goto(parent);
  await expect(page.getByRole('main').getByRole('link', {name: /Уточнить регламент возврата/})).toBeVisible();
  await page.getByRole('button', {name: 'Опубликовать обновление'}).click();
  const goalUpdate = page.getByRole('dialog', {name: 'Опубликовать обновление'});
  await goalUpdate.getByLabel('Статус', {exact: true}).selectOption('on_track');
  await goalUpdate.getByLabel('Оценка', {exact: true}).selectOption('0.8');
  await goalUpdate.getByLabel('Текст обновления').fill('Сверка по трём складам уже работает.');
  await capture(page, 'goal-update-editor');
  await goalUpdate.getByRole('button', {name: 'Опубликовать', exact: true}).click();
  await expect(page.getByText('Сверка по трём складам уже работает.')).toBeVisible();
  await capture(page, 'goal-detail');
  await page.getByRole('button', {name: 'Изменить обновление', exact: true}).press('Enter');
  const editUpdate = page.getByRole('dialog', {name: 'Изменить обновление'});
  await editUpdate.getByLabel('Текст обновления').fill('Сверка по четырём складам уже работает.');
  await editUpdate.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByText('Сверка по четырём складам уже работает.')).toBeVisible();
  const history = page.locator('details').filter({has: page.getByText('История цели', {exact: true})});
  await history.getByText('История цели', {exact: true}).press('Enter');
  await expect(history.getByText('По плану', {exact: true})).toBeVisible();
  await capture(page, 'goal-history');
  await page.getByRole('button', {name: 'Архивировать цель', exact: true}).press('Enter');
  const restore = page.getByRole('button', {name: 'Восстановить цель', exact: true});
  await expect(restore).toBeVisible();
  await expect(page.getByRole('button', {name: 'Опубликовать обновление'})).toHaveCount(0);
  await capture(page, 'archived-goal');
  await restore.press('Enter');
  await expect(page.getByRole('button', {name: 'Опубликовать обновление'})).toBeVisible();

  await page.goto(project + '/status-updates');
  await expect(page.getByRole('button', {name: /^(Подписаться|Отписаться)$/})).toBeVisible();
  const follow = page.getByRole('button', {name: 'Подписаться', exact: true});
  if (await follow.isVisible()) await follow.click();
  await expect(page.getByRole('button', {name: 'Отписаться', exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Опубликовать обновление'}).click();
  const projectUpdate = page.getByRole('dialog', {name: 'Опубликовать обновление'});
  await projectUpdate.getByLabel('Статус', {exact: true}).selectOption('at_risk');
  await projectUpdate.getByLabel('Текст обновления').fill('Пилот перенесли на неделю из-за логистики.');
  await projectUpdate.getByRole('button', {name: 'Опубликовать', exact: true}).click();
  await expect(page.getByText('Пилот перенесли на неделю из-за логистики.')).toBeVisible();
  await capture(page, 'project-status');
  await page.goto('/status-updates');
  await expect(page.getByRole('main').getByRole('link', {name: 'Логистика возвратов', exact: true})).toBeVisible();
  await expect(page.getByText('Пилот перенесли на неделю из-за логистики.')).toBeVisible();
  await capture(page, 'status-home');
  await page.getByRole('navigation', {name: 'Статус-апдейты'}).getByRole('link', {name: 'Проекты', exact: true}).click();
  await page.getByRole('searchbox', {name: 'Поиск проектов'}).fill('Логистика возвратов');
  const homeProject = page.getByRole('main').getByRole('link', {name: /Логистика возвратов/});
  await expect(homeProject).toBeVisible();
  await expect(page.getByText('Под угрозой', {exact: true})).toBeVisible();
  await capture(page, 'status-project-directory');
  await homeProject.click();
  await page.getByRole('button', {name: 'Удалить обновление', exact: true}).press('Enter');
  const deleteDialog = page.getByRole('dialog', {name: 'Удалить обновление?'});
  await expect(deleteDialog.getByRole('button', {name: 'Отмена'})).toBeFocused();
  await capture(page, 'delete-update');
  await deleteDialog.getByRole('button', {name: 'Удалить', exact: true}).click();
  await expect(page.getByText('Пилот перенесли на неделю из-за логистики.')).toHaveCount(0);

  await page.goto('/goals');
  await expect(page.getByRole('link', {name: 'Ускорить обработку возвратов', exact: true})).toBeVisible();
  await capture(page, 'goals-directory');
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'en', theme: 'system'},
  })).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Goals', exact: true})).toBeVisible();
  expect(errors).toEqual([]);
});

test('status projects and the administration schedule work at desktop and mobile widths', async ({page, baseURL, administrator}) => {
  test.setTimeout(240_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name,language:'ru',theme:'system'},
  })).status()).toBe(200);
  await page.goto('/status-updates/home-projects');
  await expect(page.getByRole('link',{name:'Проекты для статус-апдейтов',exact:true})).toBeVisible();
  await capture(page,'home-project-directory');
  await page.getByRole('button',{name:'Создать проект для статус-апдейтов',exact:true}).press('Enter');
  const editor = page.getByRole('dialog',{name:'Создать проект для статус-апдейтов',exact:true});
  await expect(editor.getByLabel('Название',{exact:true})).toBeFocused();
  await editor.getByLabel('Название',{exact:true}).fill('Переоборудование распределительного центра');
  await editor.getByLabel('Описание',{exact:true}).fill('Общие отчёты для логистики и службы закупок.');
  await capture(page,'home-project-editor');
  await editor.getByRole('button',{name:'Создать проект для статус-апдейтов',exact:true}).click();
  const heading = page.getByRole('heading',{name:'Переоборудование распределительного центра'});
  await expect(heading).toBeVisible();
  await page.getByRole('button',{name:'Опубликовать обновление'}).press('Enter');
  const update = page.getByRole('dialog',{name:'Опубликовать обновление'});
  await expect(update.getByLabel('Статус',{exact:true})).toBeFocused();
  await expect(update.getByLabel('Статус',{exact:true})).toHaveValue('on_track');
  const body = 'С новой недели центр начнёт принимать поставки второго региона.';
  await update.getByLabel('Текст обновления').fill(body);
  await capture(page,'home-project-update');
  await update.getByRole('button',{name:'Опубликовать',exact:true}).click();
  await expect(page.getByText(body,{exact:true})).toBeVisible();
  await capture(page,'home-project-detail', async () => {
    if (page.viewportSize()?.width !== 390) return;
    const widths = await heading.evaluate(el => ({
      title:el.getBoundingClientRect().width, header:el.parentElement!.getBoundingClientRect().width,
    }));
    expect(widths.title).toBeGreaterThanOrEqual(widths.header-1);
  });
  await page.goto('/status-updates');
  await expect(page.getByRole('link',{name:'Переоборудование распределительного центра'})).toBeVisible();
  await page.goto('/admin/goals/schedule');
  await expect(page.getByRole('heading',{name:'Расписание статус-апдейтов'})).toBeVisible();
  await expect(page.getByLabel('Отправлять напоминания и сводки')).toBeChecked();
  await capture(page,'home-project-schedule');
});
