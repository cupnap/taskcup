import {saveEvidenceScreenshot} from './screenshots';
import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { Issue, IssueOptions, SharedWorkflowAssociation } from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueTag } from './fixtures';

const schemes = '/admin/workflow-schemes';

async function capture(page: Page, name: string) {
  const original = page.viewportSize()!;
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 1440 ? 960 : 844});
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
      await expect.poll(() => page.evaluate(() => ({
        fits: document.documentElement.scrollWidth <= innerWidth,
        theme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits: true, theme: colorScheme});
      await saveEvidenceScreenshot(page, `workflow-shared-${name}-ru-${width}-${colorScheme}.png`, {
        animations: 'disabled', fullPage: name === 'editor' || name === 'project'
      });
    }
  }
  await page.setViewportSize(original);
  await page.emulateMedia({colorScheme: 'light'});
}

test('site administrator assigns, publishes and exchanges shared workflow schemes using the settings navigation', async ({
  page, administrator, baseURL,
}) => {
  test.setTimeout(180_000);
  const clientErrors: string[] = [];
  page.on('pageerror', error => clientErrors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  const updateProfile = (language: 'ru' | 'en') => page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language, theme: 'system'},
  });
  expect((await updateProfile('ru')).status()).toBe(200);
  const name = 'Процессы отгрузки ' + uniqueTag();
  const copy = 'Копия ' + name;

  async function project(prefix: string) {
    const created = await page.request.post('/api/projects', {
      headers, data: {key: projectKey(prefix), name: 'Терминал ' + prefix},
    });
    expect(created.status(), await created.text()).toBe(201);
    return '/projects/' + (await created.json() as {id: string}).id;
  }

  const first = await project('PICK');
  const second = await project('SHIP');
  await page.goto('/projects');
  await page.getByRole('navigation', {name: 'Администрирование'}).getByRole('link', {name: 'Схемы процессов'}).click();
  await expect(page).toHaveURL(schemes);
  const empty = page.getByText('Общих схем пока нет', {exact: true});
  await expect(empty.or(page.getByRole('main').getByRole('table'))).toBeVisible();
  await capture(page, await empty.isVisible() ? 'empty' : 'list');
  const add = page.getByRole('button', {name: 'Добавить схему'});
  await add.press('Enter');
  const create = page.getByRole('dialog', {name: 'Добавить схему'});
  await expect(create.getByLabel('Название')).toBeFocused();
  await create.getByLabel('Название').fill(name);
  await create.getByLabel('Описание').fill('Единые переходы для складов и контрольно-пропускных пунктов.');
  await capture(page, 'create');
  await create.getByRole('button', {name: 'Создать схему'}).click();
  await expect(page.getByRole('heading', {name, exact: true})).toBeVisible();
  await expect(page.getByText('Проектов с этой схемой: 0')).toBeVisible();
  const schemeId = new URL(page.url()).pathname.split('/').at(-1)!;
  const detailPath = schemes + '/' + schemeId;
  await capture(page, 'editor');

  await page.goto(first + '/settings');
  await page.getByRole('navigation', {name: 'Настройки проекта', exact: true})
    .getByRole('link', {name: 'Процессы', exact: true}).click();
  await expect(page.getByRole('navigation', {name: 'Навигация проекта'}).getByRole('link', {name: 'Процессы', exact: true})).toHaveCount(0);
  const switchScheme = page.getByRole('button', {name: 'Сменить схему'});
  await switchScheme.press('Enter');
  const picker = page.getByRole('dialog', {name: 'Сменить схему'});
  await picker.getByLabel('Схема процессов', {exact: true}).selectOption({label: name});
  const apply = picker.getByRole('button', {name: 'Применить схему'});
  await expect(apply).toBeEnabled();
  await capture(page, 'switch');
  await apply.click();
  await expect(picker).toHaveCount(0);
  await expect(page.getByRole('link', {name, exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Создать черновик'})).toHaveCount(0);
  await expect(switchScheme).toBeEnabled();
  await capture(page, 'project');
  const projectDownload = page.waitForEvent('download', {timeout: 10_000});
  await page.getByRole('button', {name: 'Экспорт JSON'}).click();
  const projectFile = await projectDownload;
  expect(JSON.parse(await readFile(await projectFile.path(), 'utf8'))).toMatchObject({format: 'taskcup-workflow', name});

  const attached = await page.request.put('/api' + second + '/workflow/scheme', {headers, data: {schemeId}});
  expect(attached.status(), await attached.text()).toBe(202);
  await expect.poll(async () => {
    const status = await page.request.get('/api' + second + '/workflow/scheme');
    return (await status.json() as SharedWorkflowAssociation).migrationId;
  }).toBeNull();

  const issues: Issue[] = [];
  for (const path of [first, second]) {
    const options = await (await page.request.get('/api' + path + '/issue-options')).json() as IssueOptions;
    const current = options.statuses.find(status => status.category === 'in_progress')!;
    const created = await page.request.post('/api' + path + '/issues', {headers, data: {
      title: 'Сверить сопроводительные документы', statusId: current.id,
    }});
    expect(created.status(), await created.text()).toBe(201);
    issues.push(await created.json() as Issue);
  }

  await page.goto(detailPath);
  await expect(page.getByText('Проектов с этой схемой: 2')).toBeVisible();
  await page.getByRole('button', {name: 'Создать черновик'}).click();
  await page.getByRole('button', {name: 'Настроить статус В работе'}).click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('dialog', {name: 'Настроить статус'}).getByRole('button', {name: 'Удалить', exact: true}).click();
  await page.getByRole('button', {name: 'Опубликовать', exact: true}).click();
  const publish = page.getByRole('dialog', {name: 'Публикация процесса'});
  await expect(publish.getByText('Связано проектов: 2.', {exact: false})).toBeVisible();
  const destination = publish.getByLabel('Задача · В работе');
  await expect(destination).toHaveCount(1);
  const publishButton = publish.getByRole('button', {name: 'Опубликовать', exact: true});
  await expect(publishButton).toBeDisabled();
  await destination.selectOption({label: 'Готово'});
  await capture(page, 'publish');
  await publishButton.click();
  await expect(publish).toHaveCount(0);
  const progress = page.getByRole('complementary', {name: 'Перенос статусов'});
  await expect(progress.getByText('Перенос завершён')).toBeVisible();
  await capture(page, 'completed');
  await progress.getByRole('button', {name: 'Скрыть'}).press('Enter');
  await expect(page.getByRole('heading', {name, exact: true})).toBeFocused();
  for (const issue of issues) {
    const current = await (await page.request.get('/api/issues/' + issue.key)).json() as Issue;
    expect(current.status.category).toBe('done');
    expect(current.statusId).not.toBe(issue.statusId);
  }

  const downloading = page.waitForEvent('download', {timeout: 10_000});
  await page.getByRole('button', {name: 'Экспорт JSON'}).click();
  const download = await downloading;
  const data = await readFile(await download.path());
  expect(JSON.parse(data.toString('utf8'))).toMatchObject({format: 'taskcup-workflow', version: 1, name});
  await page.getByRole('link', {name: /Схемы процессов/}).first().click();
  await expect(page.getByRole('link', {name, exact: true})).toBeVisible();
  await capture(page, 'catalogue');
  await page.getByRole('button', {name: 'Импорт JSON'}).click();
  const importDialog = page.getByRole('dialog', {name: 'Импорт JSON'});
  await importDialog.getByTestId('workflow-import-file').setInputFiles({
    name: 'workflow.json', mimeType: 'application/json', buffer: data,
  });
  await importDialog.getByLabel('Новое название (необязательно)', {exact: true}).fill(copy);
  await capture(page, 'import');
  await importDialog.getByRole('button', {name: 'Импортировать схему'}).click();
  await expect(page.getByRole('heading', {name: copy, exact: true})).toBeVisible();
  await expect(page.getByText('Проектов с этой схемой: 0')).toBeVisible();
  await page.getByRole('button', {name: 'Изменить название и описание'}).click();
  const edit = page.getByRole('dialog', {name: 'Изменить название и описание'});
  await expect(edit.getByLabel('Название')).toBeFocused();
  await edit.getByLabel('Название').fill(copy + ' для тестового контура');
  await edit.getByRole('button', {name: 'Применить', exact: true}).click();
  await expect(page.getByRole('heading', {name: copy + ' для тестового контура'})).toBeVisible();
  const remove = page.getByRole('button', {name: 'Удалить схему', exact: true});
  await remove.press('Enter');
  const confirm = page.getByRole('dialog', {name: 'Удалить схему'});
  await expect(confirm.getByRole('button', {name: 'Отмена'})).toBeFocused();
  await capture(page, 'delete');
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();

  expect((await updateProfile('en')).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('button', {name: 'Export JSON'})).toBeVisible();
  expect(clientErrors).toEqual([]);
});
