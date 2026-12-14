import {saveEvidenceScreenshot} from './screenshots';
import {basename, join} from 'node:path';
import { expect, projectKey, signIn, test } from './fixtures';

test('shortcuts can be disabled, stay off after reload, and ignore editable fields', async ({page, baseURL, administrator}) => {
  await signIn(page.request, administrator, baseURL!);
  await page.goto('/projects');
  await expect(page.getByRole('heading', {name:'Проекты', exact:true})).toBeVisible();
  const accountMenu = page.locator('.user-menu summary');
  await expect(accountMenu).toHaveAccessibleName(new RegExp(administrator.name));
  await page.setViewportSize({width:390, height:844});
  await expect(accountMenu).toHaveAccessibleName(new RegExp(administrator.name));
  await page.keyboard.press('Shift+Slash');
  const help = page.getByRole('dialog', {name: 'Горячие клавиши'});
  await expect(help).toBeVisible();
  await help.getByRole('checkbox', {name: 'Горячие клавиши включены'}).uncheck();
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.getByRole('button', {name: 'Палитра команд'})).toBeVisible();
  await page.keyboard.press('Shift+Slash');
  await expect(help).toBeHidden();
  await page.keyboard.press('g');
  await page.keyboard.press('d');
  await expect(page).toHaveURL(/\/projects$/);
  await page.getByRole('button', {name: 'Палитра команд'}).click();
  const search = page.getByRole('combobox', {name: 'Поиск команд'});
  await expect(search).toBeFocused();
  await search.pressSequentially('gdc?');
  await expect(search).toHaveValue('gdc?');
  await search.press('Escape');
  await expect(search).toBeHidden();
  await expect(page.getByRole('button', {name: 'Палитра команд'})).toBeFocused();
});

test('command palette searches commands and follows the selected result', async ({page, baseURL, administrator}) => {
  await signIn(page.request, administrator, baseURL!);
  await page.goto('/projects');
  await page.getByRole('button', {name: 'Палитра команд'}).focus();
  await page.keyboard.press('Control+k');
  const search = page.getByRole('combobox', {name: 'Поиск команд'});
  await expect(search).toBeFocused();
  await search.fill('настройки профиля');
  await search.press('ArrowDown');
  await search.press('Enter');
  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.locator('main')).toBeFocused();
});

test('issue operations is searchable and opens the issue editor using its normal controls', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const created = await page.request.post('/api/projects', {headers, data: {name: 'Расписание склада', key: projectKey('KBD')}});
  expect(created.status()).toBe(201);
  const project = await created.json() as {id: string};
  const title = 'Пересчитать места хранения';
  const response = await page.request.post('/api/projects/' + project.id + '/issues', {headers, data: {title}});
  expect(response.status(), await response.text()).toBe(201);
  const issue = await response.json() as {key: string};
  await page.goto('/browse/' + issue.key);
  await expect(page.getByRole('heading', {name:title})).toBeVisible();
  await page.keyboard.press('Period');
  const operations = page.getByRole('dialog', {name: 'Операции с задачей'});
  await expect(operations).toBeVisible();
  const search = operations.getByRole('combobox');
  await search.fill('редактировать задачу');
  await expect(operations.getByRole('option', {name:/Редактировать задачу/})).toHaveAttribute('aria-selected', 'true');
  await search.press('Enter');
  await expect(operations).toBeHidden();
  await expect(page.getByRole('dialog').getByRole('button', {name: 'Сохранить', exact: true})).toBeVisible();
});

test('increased contrast persists across navigation and follows light and dark themes', async ({page, baseURL, administrator}) => {
  await signIn(page.request, administrator, baseURL!);
  await page.goto('/projects');
  await expect(page.getByRole('heading', {name:'Проекты', exact:true})).toBeVisible();
  await page.keyboard.press('Shift+Slash');
  await page.getByRole('checkbox', {name: 'Повышенный контраст'}).check();
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-contrast', 'more');
  await page.reload();
  await expect(root).toHaveAttribute('data-contrast', 'more');
  await page.emulateMedia({colorScheme:'light'});
  const light = await root.evaluate(element => getComputedStyle(element.ownerDocument.body).color);
  await page.emulateMedia({colorScheme:'dark'});
  await expect.poll(() => root.evaluate(element => getComputedStyle(element.ownerDocument.body).color)).not.toBe(light);
  await page.goto('/profile');
  const contrast = page.getByRole('checkbox', {name:'Повышенный контраст'});
  await expect(contrast).toBeChecked();
  await contrast.uncheck();
  await expect(root).not.toHaveAttribute('data-contrast', 'more');
});

test('navigation sequences, both palette modifiers, issue lookup and focus work without a mouse', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const created = await page.request.post('/api/projects', {headers, data: {name: 'Инвентаризация отдела', key: projectKey('KBD')}});
  expect(created.status()).toBe(201);
  const project = await created.json() as {id: string};
  const title = 'Проверить накладные ночной смены';
  const issueResponse = await page.request.post('/api/projects/' + project.id + '/issues', {headers, data: {title}});
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const issue = await issueResponse.json() as {key: string};

  // The address changes before the page does, and moving focus to the new page restarts a key sequence.
  const arrive = async (path: RegExp, heading: string) => {
    await expect(page).toHaveURL(path);
    await expect(page.getByRole('heading', {name:heading, level:1})).toBeVisible();
    await expect(page.locator('main')).toBeFocused();
  };
  await page.goto('/projects');
  await page.getByRole('button', {name:'Палитра команд'}).focus();
  await page.keyboard.press('g');
  await page.keyboard.press('d');
  await arrive(/\/dashboards$/, 'Системный дашборд');
  await page.keyboard.press('g');
  await page.keyboard.press('Escape');
  await page.keyboard.press('i');
  await expect(page).toHaveURL(/\/dashboards$/);
  await page.keyboard.press('g');
  await page.keyboard.press('a');
  await arrive(/\/boards$/, 'Доски');
  await page.keyboard.press('g');
  await page.keyboard.press('i');
  await arrive(/\/search$/, 'Поиск задач');
  await page.keyboard.press('g');
  await page.keyboard.press('g');
  const adminSearch = page.getByRole('dialog', {name:'Поиск по администрированию'});
  await expect(adminSearch.getByRole('combobox')).toBeFocused();
  await expect(adminSearch.getByRole('option', {name:'Пользователи', exact:true})).toBeVisible();
  await expect(adminSearch.getByRole('option', {name:'Настройки профиля', exact:true})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+k');
  const dialog = page.getByRole('dialog', {name:'Палитра команд'});
  const input = dialog.getByRole('combobox');
  await expect(input).toBeFocused();
  await input.fill('/' + title);
  const result = dialog.getByRole('option', {name: new RegExp(issue.key)});
  await expect(result).toHaveCount(1);
  await input.fill(issue.key);
  await expect(result).toHaveCount(1);
  await input.press('Enter');
  await expect(page).toHaveURL('/browse/' + issue.key);
});

test('Russian dialogs fit on desktop and mobile in light and dark themes', async ({page, baseURL, administrator}, info) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const created = await page.request.post('/api/projects', {headers, data: {name: 'Проверка складских операций', key: projectKey('KBD')}});
  expect(created.status()).toBe(201);
  const project = await created.json() as {id: string};
  const title = 'Уточнить остатки и обновить график приёмки';
  const issueResponse = await page.request.post('/api/projects/' + project.id + '/issues', {headers, data: {title}});
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const issue = await issueResponse.json() as {key: string};
  await page.goto('/browse/' + issue.key);
  await expect(page.getByRole('heading', {name:title})).toBeVisible();

  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 960});
    for (const colorScheme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme});
      for (const [label, key, file] of [
        ['Палитра команд','Control+k','palette'],
        ['Горячие клавиши','Shift+Slash','help'],
        ['Операции с задачей','Period','operations'],
        ['Поиск по администрированию','g','admin-search'],
      ]) {
        await page.keyboard.press(key!);
        if (key === 'g') await page.keyboard.press(key);
        const dialog = page.getByRole('dialog', {name:label});
        await expect(dialog).toBeVisible();
        const box = await dialog.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        await saveEvidenceScreenshot(page, join('keyboard', basename(info.outputDir), file + '-' + width + '-' + colorScheme + '.png'));
        if (file === 'help') {
          const contrast = dialog.getByRole('checkbox', {name:'Повышенный контраст'});
          await contrast.check();
          await expect(page.locator('html')).toHaveAttribute('data-contrast', 'more');
          await saveEvidenceScreenshot(page, join('keyboard', basename(info.outputDir), file + '-' + width + '-' + colorScheme + '-contrast.png'));
          await contrast.uncheck();
        }
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
      }
    }
  }
});

test('keyboard controls use the profile language', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const updated = await page.request.patch('/api/profile', {headers, data: {name:administrator.name, language:'en', theme:'system'}});
  expect(updated.status(), await updated.text()).toBe(200);
  await page.goto('/projects');
  await page.getByRole('button', {name:'Command palette'}).click();
  await expect(page.getByRole('dialog', {name:'Command palette'}).getByRole('combobox', {name:'Search commands'})).toBeFocused();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+Slash');
  await expect(page.getByRole('dialog', {name:'Keyboard shortcuts'}).getByRole('checkbox', {name:'Increased contrast'})).toBeVisible();
});
