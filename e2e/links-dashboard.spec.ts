import type {Dashboard, Project} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU'});

test('an external page gadget can be configured from project pages and follows its current URL', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await expect(await page.request.patch('/api/profile', {headers, data: {
    name: administrator.name, language: 'ru', theme: 'system',
  }})).toBeOK();
  const created = await page.request.post('/api/projects', {headers, data: {
    key: projectKey('WIKI'), name: 'Ночная диспетчерская',
  }});
  await expect(created).toBeOK();
  const project = await created.json() as Project;
  const wiki = {kind: 'page', display: 'card', title: 'Инструкция дежурного логиста', url: 'https://wiki.example.test/night-shift'};
  const path = '/api/projects/' + project.id + '/pages';
  const added = await page.request.post(path, {headers, data: wiki});
  await expect(added).toBeOK();
  const link = await added.json() as {id: string; version: number};
  const dashboardResponse = await page.request.post('/api/dashboards', {headers, data: {name: 'Документы смены'}});
  await expect(dashboardResponse).toBeOK();
  const dashboard = await dashboardResponse.json() as Dashboard;
  await page.goto('/dashboards/' + dashboard.id);
  await page.getByRole('button', {name: 'Настроить', exact: true}).click();
  await page.getByRole('button', {name: 'Добавить виджет', exact: true}).click();
  const editor = page.getByRole('dialog', {name: 'Добавить виджет'});
  await editor.getByLabel('Тип виджета').selectOption('externalPage');
  await editor.getByLabel('Проект', {exact: true}).selectOption(project.id);
  await editor.getByLabel('Внешняя страница', {exact: true}).selectOption(link.id);
  await captureScreen(page, 'links', 'dashboard-page-editor');
  await editor.getByRole('button', {name: 'Добавить виджет', exact: true}).click();
  await page.getByRole('button', {name: 'Сохранить изменения', exact: true}).click();
  const gadget = page.getByRole('article', {name: 'Внешняя страница'});
  const anchor = gadget.getByRole('link', {name: wiki.title});
  await expect(anchor).toHaveAttribute('href', wiki.url);
  await captureScreen(page, 'links', 'dashboard-page');
  const moved = 'https://wiki.example.test/dispatch/night-shift';
  await expect(await page.request.put(path + '/' + link.id, {headers, data: {...wiki, version: link.version, url: moved}})).toBeOK();
  await expect(anchor).toHaveAttribute('href', moved);
});
