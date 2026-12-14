import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'en-US', timezoneId: 'UTC'});

test('Russian date fields use the interface locale and support validation, keyboard selection and clearing', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  const created = await page.request.post('/api/projects', {
    headers, data: {name: 'Складские работы', key: projectKey('DATES')},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {id} = await created.json() as {id: string};
  const project = '/projects/' + id;
  await page.goto(project + '/issues');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  expect(await page.evaluate(() => navigator.language)).toBe('en-US');
  await page.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const create = page.getByRole('dialog', {name: 'Создать задачу'});
  const due = create.getByRole('textbox', {name: 'Срок'});
  const title = 'Обновить график приёмки в порту';
  await create.getByLabel('Заголовок').fill(title);
  await expect(create.locator('input:is([type=date],[type=datetime-local],[type=time])')).toHaveCount(0);
  await expect(due).toHaveAttribute('placeholder', 'ДД.ММ.ГГГГ');
  const forms = await captureScreen(page, 'date-fields', 'issue-create');
  for (const findings of Object.values(forms)) expect(findings).toMatchObject({nativeControls: [], truncated: []});

  const submit = create.getByRole('button', {name: 'Создать задачу', exact: true});
  await due.fill('31.02.2028');
  await submit.press('Enter');
  await expect(due).toBeFocused();
  await expect(due).toHaveAttribute('aria-invalid', 'true');
  await due.fill('28.02.2028');
  await due.press('Tab');
  const calendarButton = create.getByRole('button', {name: 'Открыть календарь'}).first();
  await expect(calendarButton).toBeFocused();
  await calendarButton.press('Enter');
  const calendar = page.getByRole('dialog', {name: 'Календарь'});
  await expect(calendar).toBeVisible();
  await expect(calendar.getByText('февраль 2028 г.', {exact: true})).toBeVisible();
  const picker = await captureScreen(page, 'date-fields', 'calendar');
  for (const findings of Object.values(picker)) expect(findings).toMatchObject({nativeControls: [], truncated: []});
  const selected = calendar.getByRole('button', {name: 'понедельник, 28 февраля 2028 г.'});
  await expect(selected).toBeFocused();
  await selected.press('ArrowRight');
  const leapDay = calendar.getByRole('button', {name: 'вторник, 29 февраля 2028 г.'});
  await expect(leapDay).toBeFocused();
  await leapDay.press('Enter');
  await expect(calendar).toHaveCount(0);
  await expect(calendarButton).toBeFocused();
  await expect(due).toHaveValue('29.02.2028');

  const posted = page.waitForResponse(res =>
    new URL(res.url()).pathname === '/api' + project + '/issues' && res.request().method() === 'POST');
  await submit.click();
  const issue = await posted;
  expect(issue.status(), await issue.text()).toBe(201);
  const record = await issue.json() as {key: string; dueDate: string};
  expect(record.dueDate).toBe('2028-02-29');

  await page.goto('/browse/' + record.key);
  await page.getByRole('button', {name: 'Изменить поле «Срок»'}).click();
  const fields = page.getByRole('region', {name: 'Поля задачи'});
  const edited = fields.getByRole('textbox', {name: 'Срок'});
  await expect(edited).toHaveValue('29.02.2028');
  const clear = fields.getByRole('button', {name: 'Очистить дату'});
  await clear.press('Enter');
  await expect(edited).toBeFocused();
  await expect(edited).toHaveValue('');
  const patched = page.waitForResponse(res =>
    new URL(res.url()).pathname === '/api/issues/' + record.key && res.request().method() === 'PATCH');
  await fields.getByRole('button', {name: 'Сохранить', exact: true}).click();
  const saved = await patched;
  expect(saved.status(), await saved.text()).toBe(200);
  expect(await saved.json()).toMatchObject({dueDate: null});

  await page.goto(project + '/reports?kind=flow');
  const reportDate = page.getByRole('textbox', {name: 'Начало периода', exact: true});
  await expect(reportDate).toHaveValue(/^\d{2}\.\d{2}\.\d{4}$/);
  const reports = await captureScreen(page, 'date-fields', 'report-range');
  for (const findings of Object.values(reports)) expect(findings).toMatchObject({nativeControls: [], truncated: []});

  const custom = await page.request.post('/api' + project + '/custom-fields', {
    headers, data: {name: 'Время прибытия груза', kind: 'datetime'},
  });
  expect(custom.status(), await custom.text()).toBe(201);
  const field = await custom.json() as {id: string};
  await page.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const datetime = create.getByRole('textbox', {name: 'Время прибытия груза'});
  await expect(datetime).toHaveAttribute('placeholder', 'ДД.ММ.ГГГГ ЧЧ:ММ');
  await create.getByLabel('Заголовок').fill('Зафиксировать прибытие груза');
  // The browser still submits second and millisecond precision in the API's UTC format.
  await datetime.fill('29.02.2028 18:35:46.125');
  const timed = page.waitForResponse(res =>
    new URL(res.url()).pathname === '/api' + project + '/issues' && res.request().method() === 'POST');
  await submit.click();
  const timedIssue = await timed;
  expect(timedIssue.status(), await timedIssue.text()).toBe(201);
  expect(await timedIssue.json()).toMatchObject({extensions: {customFields: {
    [field.id]: '2028-02-29T18:35:46.125Z',
  }}});
});

test('sprint activation recalculates controlled calendar fields and submits the selected range', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  const created = await page.request.post('/api/projects', {
    headers, data: {name: 'Приёмка в терминале', key: projectKey('CAL')},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {id} = await created.json() as {id: string};
  const project = '/projects/' + id;
  const added = await page.request.post('/api' + project + '/boards', {
    headers, data: {name: 'План разгрузки', kind: 'scrum'},
  });
  expect(added.status(), await added.text()).toBe(201);
  const board = await added.json() as {id: string};
  const path = '/api/boards/' + board.id + '/sprints';
  const sprint = await page.request.post(path, {headers, data: {name: 'Смена приёмки'}});
  expect(sprint.status(), await sprint.text()).toBe(201);
  const item = await sprint.json() as {id: string};
  await page.goto(project + '/boards?' + new URLSearchParams({board: board.id, view: 'backlog'}));
  await page.getByRole('button', {name: 'Начать спринт'}).click();
  const dialog = page.getByRole('dialog', {name: 'Начать спринт'});
  const start = dialog.getByRole('textbox', {name: 'Дата начала'});
  const end = dialog.getByRole('textbox', {name: 'Дата окончания'});
  const duration = dialog.getByLabel('Длительность');
  await duration.selectOption('2');
  const localized = (value: string) => value.split('-').reverse().join('.');
  const isoDay = (shift: number) => new Date(Date.now() + shift * 86_400_000).toISOString().slice(0, 10);
  const startDate = isoDay(-2);
  const endDate = isoDay(14);
  await start.fill(localized(startDate));
  await expect(end).toHaveValue(localized(isoDay(11)));
  await end.fill(localized(isoDay(-3)));
  const submit = dialog.getByRole('button', {name: 'Начать спринт'});
  await submit.press('Enter');
  await expect(end).toHaveAttribute('aria-invalid', 'true');
  await end.fill(localized(endDate));
  await expect(duration).toHaveValue('custom');
  const screens = await captureScreen(page, 'date-fields', 'sprint-activation');
  for (const findings of Object.values(screens)) expect(findings).toMatchObject({nativeControls: [], truncated: []});
  const started = page.waitForResponse(res =>
    new URL(res.url()).pathname === path + '/' + item.id + '/start' && res.request().method() === 'POST');
  await submit.click();
  const saved = await started;
  expect(saved.status(), await saved.text()).toBe(200);
  expect(await saved.json()).toMatchObject({startDate, endDate, status: 'active'});
});
