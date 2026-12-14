import {saveEvidenceScreenshot} from './screenshots';
import type { Locator, Page } from '@playwright/test';
import { expect, test, projectKey, signIn } from './fixtures';
import {join} from 'node:path';
import type {CustomFieldDefinition, Issue, Project, RichDocument} from '../packages/shared/src';

const fieldText = 'Примечание склада';
const fieldRich = 'Акт осмотра';
const plainValue = '**Рампа №4**\n\nБез штабелирования';
const richValue: RichDocument = {type: 'doc', version: 1, content: [
  {type: 'paragraph', content: [{type: 'text', text: 'Упаковка повреждена', marks: [{type: 'strong'}]}]},
]};

test.use({locale: 'ru-RU', trace: 'off'});

async function capture(page: Page, name: string, region: Locator) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
      await region.scrollIntoViewIfNeeded();
      await page.evaluate(() => document.fonts.ready);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, join('customfields-screens', name + '-ru-' + width + '-' + theme + '.png'), {animations: 'disabled'});
    }
  }
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme: 'light'});
}

test('custom text renderer settings and issue edits honor literal and structured values', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}})).status()).toBe(200);

  const key = projectKey('CF');
  const projectResponse = await page.request.post('/api/projects', {headers, data: {key, name: 'Логистика и склад'}});
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json() as Project;
  const base = '/projects/' + project.id;
  const create = async (name: string) => {
    const result = await page.request.post('/api' + base + '/custom-fields', {headers, data: {name, kind: 'textarea'}});
    expect(result.status()).toBe(201);
    return result.json() as Promise<CustomFieldDefinition>;
  };
  const plain = await create(fieldText);
  const rich = await create(fieldRich);

  await page.goto(base + '/settings/custom-fields');
  await expect(page.getByRole('heading', {name: 'Дополнительные поля'})).toBeVisible();
  await page.getByRole('button', {name: 'Настроить поле «' + fieldText + '»'}).click();
  const dialog = page.getByRole('dialog', {name: 'Настроить поле'});
  const renderer = dialog.getByLabel('Редактор поля');
  await expect(renderer).toHaveValue('rich');
  await expect(dialog.getByRole('textbox', {name: 'Значение по умолчанию'})).toHaveAttribute('contenteditable', 'true');
  await capture(page, 'renderer-settings', dialog);
  await renderer.selectOption('plain');
  await expect(dialog.getByText(/форматирование будет потеряно/)).toBeVisible();
  const save = dialog.getByRole('button', {name: 'Сохранить', exact: true});
  await expect(save).toBeDisabled();
  const confirm = dialog.getByRole('checkbox', {name: 'Подтверждаю потерю форматирования'});
  await capture(page, 'confirm-plain', confirm);
  await confirm.focus();
  await page.keyboard.press('Space');
  await save.click();
  await expect(dialog).toHaveCount(0);

  const createIssue = await page.request.post('/api' + base + '/issues', {headers, data: {
    title: 'Приёмка груза из Подольска',
    extensions: {customFields: {[plain.id]: plainValue, [rich.id]: richValue}},
  }});
  expect(createIssue.status(), await createIssue.text()).toBe(201);
  const subject = await createIssue.json() as Issue;
  const issue = '/browse/' + subject.key;
  await page.goto(issue);
  await expect(page.locator('.cf-detail strong').filter({hasText: 'Упаковка повреждена'})).toBeVisible();
  await expect(page.locator('.cf-detail .cf-text').filter({hasText: '**Рампа №4**'})).toBeVisible();

  await page.getByRole('button', {name: 'Изменить поле «' + fieldText + '»'}).click();
  const textarea = page.getByRole('textbox', {name: fieldText});
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue(plainValue);
  await capture(page, 'plain-edit', textarea);
  const changed = '**Рампа №8**\nОставить опись у охраны';
  await textarea.fill(changed);
  await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.locator('.cf-detail .cf-text').filter({hasText: '**Рампа №8**'})).toBeVisible();

  await page.getByRole('button', {name: 'Изменить поле «' + fieldRich + '»'}).click();
  const editor = page.getByRole('textbox', {name: fieldRich});
  await expect(editor).toBeFocused();
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await capture(page, 'rich-edit', editor);
  await editor.fill('Сверено с накладной');
  await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(editor).toHaveCount(0);
  await expect(page.locator('.cf-detail .rt-view strong').getByText('Сверено с накладной', {exact: true})).toBeVisible();
  const current = await (await page.request.get('/api/issues/' + subject.key)).json() as Issue;
  expect(current.extensions?.customFields).toEqual({[plain.id]: changed, [rich.id]: {
    type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: 'Сверено с накладной', marks: [{type: 'strong'}]}]}],
  }});
});
