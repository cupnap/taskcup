import type {Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import type {WorkflowState} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

async function capture(page: Page, name: string, section: string) {
  const dialog = page.getByRole('dialog');
  await captureScreen(page, 'workflow-rules', name, ['light', 'dark'], async () => {
    await dialog.getByText(section, {exact: true}).evaluate(node => {
      const dialog = node.closest('dialog')!;
      const header = dialog.querySelector('header')!;
      dialog.scrollTop += node.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 14;
    });
    expect(await dialog.evaluate(node => node.scrollWidth)).toBeLessThanOrEqual(
      await dialog.evaluate(node => node.clientWidth),
    );
    expect(await dialog.evaluate(node => [...node.querySelectorAll('details[open] .wf-rule-item')].every(item => {
      const outer = item.getBoundingClientRect();
      return [...item.querySelectorAll('select, input, textarea, button')].every(control => {
        const bounds = control.getBoundingClientRect();
        return !bounds.width || (bounds.left >= outer.left && bounds.right <= outer.right);
      });
    }))).toBe(true);
  });
}

test('workflow rules are editable by keyboard, retain their order and persist in the published scheme', async ({
  page, baseURL, administrator,
}) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  const profile = await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  });
  expect(profile.ok()).toBe(true);
  const project = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('RULE'), name: 'Приёмка перевозок'},
  });
  expect(project.status(), await project.text()).toBe(201);
  const base = '/projects/' + (await project.json() as {id: string}).id;
  const initial: WorkflowState = await (await page.request.get('/api' + base + '/workflow')).json();
  const [status, , destination] = initial.live.statuses;
  const edge = initial.live.workflows[0]!.transitions.find(transition => transition.to === destination!.id)!;
  await page.goto(base + '/settings/workflow');
  await page.getByRole('button', {name: 'Создать черновик'}).press('Enter');
  const editStatus = page.getByRole('button', {name: 'Настроить статус ' + status!.name, exact: true});
  await editStatus.press('Enter');
  const statusForm = page.getByRole('dialog', {name: 'Настроить статус'});
  await expect(statusForm.getByLabel('Название', {exact: true})).toBeFocused();
  await statusForm.locator('summary').filter({hasText: 'Свойства статуса'}).press('Enter');
  await statusForm.getByLabel('Редактирование задач', {exact: true}).selectOption('false');
  await capture(page, 'status-properties', 'Свойства статуса');
  await statusForm.getByRole('button', {name: 'Применить'}).press('Enter');
  await expect(editStatus).toBeFocused();

  const editTransition = page.getByRole('button', {name: edge.name, exact: true});
  await editTransition.press('Enter');
  const transition = page.getByRole('dialog', {name: 'Настроить переход'});
  await transition.locator('summary').filter({hasText: 'Дополнительные условия'}).press('Enter');
  await transition.getByRole('button', {name: 'Добавить условие'}).click();
  await expect(transition.getByLabel('Тип условия')).toBeFocused();
  await transition.getByLabel('Тип условия').selectOption('field-value');
  const conditionField = transition.getByLabel('Поле', {exact: true});
  await expect(conditionField.locator('option[value="startDate"]')).toHaveText('Дата начала');
  await expect(conditionField.locator('option[value="storyPoints"]')).toHaveText('Баллы сложности');
  await conditionField.selectOption('title');
  await transition.getByLabel('Значение', {exact: true}).fill('Сверить документы по накладной');
  await capture(page, 'conditions', 'Дополнительные условия');
  await transition.locator('summary').filter({hasText: 'Дополнительные условия'}).press('Enter');

  await transition.locator('summary').filter({hasText: 'Дополнительные проверки'}).press('Enter');
  await transition.getByRole('button', {name: 'Добавить проверку'}).click();
  await transition.getByLabel('Тип проверки').selectOption('date-compare');
  await transition.getByLabel('Сравнить с').selectOption('date');
  await transition.getByLabel('Дата сравнения').fill('30.11.2026');
  await capture(page, 'validators', 'Дополнительные проверки');
  await transition.locator('summary').filter({hasText: 'Дополнительные проверки'}).press('Enter');

  await transition.locator('summary').filter({hasText: 'Дополнительные действия'}).press('Enter');
  await transition.getByRole('button', {name: 'Добавить действие'}).click();
  await transition.getByLabel('Тип действия').selectOption('set-field');
  const post = transition.getByRole('group', {name: 'Действия после перехода', exact: true});
  await post.getByLabel('Значение', {exact: true}).fill('Акт принят');
  await transition.getByRole('button', {name: 'Добавить действие'}).click();
  await transition.getByLabel('Тип действия').nth(1).selectOption('event');
  await transition.getByLabel('Имя события').fill('acceptance.confirmed');
  await transition.getByRole('button', {name: /Поднять.*событие/i}).press('Enter');
  await expect(transition.getByLabel('Тип действия').first()).toHaveValue('event');
  await expect(transition.getByLabel('Тип действия').first()).toBeFocused();
  await capture(page, 'post-functions', 'Дополнительные действия');
  await transition.locator('summary').filter({hasText: 'Дополнительные действия'}).press('Enter');

  await transition.locator('summary').filter({hasText: 'Свойства перехода'}).press('Enter');
  await transition.getByRole('button', {name: 'Добавить ограничение'}).click();
  await transition.getByRole('button', {name: 'Добавить участника'}).click();
  await expect(transition.getByLabel('Тип участника')).toBeFocused();
  await transition.getByLabel('Тип участника').selectOption('author');
  await capture(page, 'transition-properties', 'Свойства перехода');

  await transition.getByRole('button', {name: 'Применить'}).press('Enter');
  await expect(editTransition).toBeFocused();
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByText('Изменения сохранены', {exact: true})).toBeVisible();
  await page.reload();
  await editTransition.click();
  await expect(transition.getByText('Дополнительные условия', {exact: true})).toBeVisible();
  await transition.getByRole('button', {name: 'Отмена'}).click();

  await page.getByRole('button', {name: 'Опубликовать', exact: true}).click();
  const publish = page.getByRole('dialog', {name: 'Публикация процесса'});
  await publish.getByRole('button', {name: 'Опубликовать', exact: true}).click();
  await expect(publish).toHaveCount(0);
  const state: WorkflowState = await (await page.request.get('/api' + base + '/workflow')).json();
  expect(state.live.statuses[0]?.properties).toEqual({editable: false});
  expect(state.live.workflows[0]?.transitions.find(item => item.name === edge.name)).toMatchObject({
    conditions: [{kind: 'field-value', field: 'title', value: 'Сверить документы по накладной'}],
    validators: [{kind: 'date-compare', target: {kind: 'date', value: '2026-11-30'}}],
    postFunctions: [
      {kind: 'event', name: 'acceptance.confirmed'},
      {kind: 'set-field', field: 'title', value: 'Акт принят'},
    ],
    properties: {permissions: [{action: 'issue.transition', allow: [{kind: 'author'}]}]},
  });
  expect(errors).toEqual([]);
});

test('shared workflow post-functions choose security levels and site webhooks from their catalogues', {tag:'@fixture:webhook-receiver'}, async ({
  page, baseURL, administrator,
}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const tag = uniqueTag();
  const profile = await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  });
  expect(profile.ok()).toBe(true);
  const levelId = randomUUID();
  const security = await page.request.post('/api/admin/issue-security-schemes', {
    headers, data: {name: 'Доступ к актам ' + tag, description: '', defaultLevelId: null,
      levels: [{id: levelId, name: 'Контроль поставки', principals: ['role:admin']}]},
  });
  expect(security.status(), await security.text()).toBe(201);
  const webhook = await page.request.post('/api/admin/webhooks', {
    headers, data: {name: 'Хранилище актов ' + tag, url: 'http://webhook-receiver:3005/events/' + tag,
      events: ['issue.updated']},
  });
  expect(webhook.status()).toBe(201);
  const {item} = await webhook.json() as {item: {id: string; name: string}};
  const list = '/admin/workflow-schemes';
  await page.goto(list);
  await page.getByRole('button', {name: 'Добавить схему'}).click();
  const create = page.getByRole('dialog', {name: 'Добавить схему'});
  await create.getByLabel('Название', {exact: true}).fill('Приёмка терминала ' + tag);
  await create.getByRole('button', {name: 'Создать схему'}).click();
  await expect(page.getByRole('heading', {name: 'Приёмка терминала ' + tag, exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Создать черновик'}).click();
  await page.getByRole('button', {name: 'Готово', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Настроить переход'});
  await dialog.locator('summary').filter({hasText: 'Дополнительные действия'}).press('Enter');
  const add = dialog.getByRole('button', {name: 'Добавить действие'});
  const actions = dialog.getByLabel('Тип действия');
  await add.click();
  await actions.first().selectOption('security-level');
  await dialog.getByLabel('Уровень безопасности', {exact: true}).selectOption({label: 'Контроль поставки'});
  await add.click();
  await actions.nth(1).selectOption('webhook');
  await dialog.getByLabel('Вебхук', {exact: true}).selectOption({label: item.name});
  await capture(page, 'shared-post-functions', 'Дополнительные действия');
  await dialog.getByRole('button', {name: 'Применить'}).click();
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByText('Изменения сохранены', {exact: true})).toBeVisible();
  const state: WorkflowState = await (await page.request.get('/api' + new URL(page.url()).pathname)).json();
  expect(state.draft?.workflows[0]?.transitions.find(edge => edge.name === 'Готово')?.postFunctions).toEqual([
    {kind: 'security-level', levelId},
    {kind: 'webhook', subscriptionId: item.id},
  ]);
  await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'en', theme: 'system'},
  });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.getByRole('button', {name: 'Готово', exact: true}).click();
  const english = page.getByRole('dialog', {name: 'Configure transition'});
  await expect(english.getByText('Additional post-functions', {exact: true})).toBeVisible();
  await english.locator('summary').filter({hasText: 'Additional post-functions'}).press('Enter');
  await expect(english.getByLabel('Security level', {exact: true})).toHaveValue(levelId);
  await expect(english.getByLabel('Webhook', {exact: true})).toHaveValue(item.id);
});
