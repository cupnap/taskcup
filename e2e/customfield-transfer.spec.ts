import type {APIResponse} from '@playwright/test';
import type {CustomFieldDefinition, Issue, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

async function read<T>(response: Pick<APIResponse, 'text' | 'status'>, status: number) {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return JSON.parse(body) as T;
}

test('custom field option transfer and localized date controls', async ({page, baseURL, administrator}) => {
  test.setTimeout(180_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await read<Project>(await page.request.post('/api/projects', {headers, data: {
    key: projectKey('MOVE'), name: 'Планирование выездов на склад',
  }}), 201);
  const base = '/projects/' + project.id;
  const api = '/api' + base;
  const field = await read<CustomFieldDefinition>(await page.request.post(api + '/custom-fields', {headers, data: {
    name: 'Тип отгрузки', kind: 'select', options: ['Терминал Север', 'Терминал Восток'],
  }}), 201);
  await read<CustomFieldDefinition>(await page.request.post(api + '/custom-fields', {headers, data: {
    name: 'Дата прибытия', kind: 'date', helpText: 'Сверьте ожидаемую дату с накладной.',
  }}), 201);
  const [source, target] = field.options;
  const shipment = await read<Issue>(await page.request.post(api + '/issues', {headers, data: {
    title: 'Разгрузить расходные материалы', extensions: {customFields: {[field.id]: source!.id}},
  }}), 201);

  await page.goto(base + '/settings/custom-fields');
  await page.getByRole('button', {name: 'Настроить поле «Тип отгрузки»'}).click();
  const editor = page.getByRole('dialog', {name: 'Настроить поле'});
  await editor.getByRole('button', {name: 'Удалить вариант «Терминал Север»'}).click();
  const transfer = page.getByRole('dialog', {name: 'Удалить вариант «Терминал Север»'});
  const select = transfer.getByLabel('Значения в задачах');
  await expect(select.locator('option:checked')).toHaveText('Очистить значения');
  await select.selectOption(target!.id);
  for (const findings of Object.values(await captureScreen(page, 'customfield-schemes', 'option-transfer')))
    expect(findings).toMatchObject({rawKeys: [], nativeControls: []});
  await transfer.getByRole('button', {name: 'Удалить', exact: true}).click();
  await expect(page.getByRole('status').filter({hasText:'Перенос значений завершён.'})).toBeVisible();
  const updated = await read<Issue>(await page.request.get('/api/issues/' + shipment.key), 200);
  expect(updated.extensions?.customFields).toMatchObject({[field.id]: target!.id});

  await page.getByRole('button', {name: 'Создать задачу', exact: true}).click();
  const create = page.getByRole('dialog', {name: 'Создать задачу'});
  await create.getByLabel('Проект', {exact: true}).selectOption(project.id);
  const date = create.getByLabel('Дата прибытия', {exact: true});
  await expect(date).toHaveAttribute('type', 'text');
  await date.fill('25.12.2026');
  await date.blur();
  await expect(create.getByText('Сверьте ожидаемую дату с накладной.')).toBeVisible();
  await date.locator('..').getByRole('button', {name: 'Открыть календарь'}).click();
  await date.scrollIntoViewIfNeeded();
  for (const findings of Object.values(await captureScreen(page, 'customfield-schemes', 'date-calendar')))
    expect(findings).toMatchObject({rawKeys: [], nativeControls: []});
});
