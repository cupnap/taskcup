import type {APIResponse, Page} from '@playwright/test';
import type {Board, Issue, IssueOptions, Plan, Project, Sprint} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({actionTimeout:15_000});

async function result<T>(response: APIResponse, status: number): Promise<T> {
  const body = await response.text();
  expect(response.status(),body).toBe(status);
  return JSON.parse(body) as T;
}

async function screenMatrix(page: Page, name: string, folder = 'sandbox') {
  const findings = await captureScreen(page,folder,name,['light','dark'],async () => {
    const viewport = page.viewportSize()!;
    const bounds = await page.getByRole('dialog').boundingBox();
    expect(bounds?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((bounds?.x ?? viewport.width) + (bounds?.width ?? viewport.width)).toBeLessThanOrEqual(viewport.width + 1);
  });
  for (const result of Object.values(findings)) expect(result.nativeControls).toEqual([]);
}

test('Plans keeps new work, parent and sprint changes in the sandbox until selected', async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  await result(await page.request.patch('/api/profile',{
    headers,data:{name:administrator.name,language:'ru',theme:'system'},
  }),200);
  const project = await result<Project>(await page.request.post('/api/projects',{
    headers,data:{key:projectKey('SANDB'),name:'Контроль рейсов'},
  }),201);
  const projects = '/api/projects/' + project.id;
  const board = await result<Board>(await page.request.post(projects + '/boards',{
    headers,data:{name:'Диспетчерская',kind:'scrum'},
  }),201);
  const sprint = await result<Sprint>(await page.request.post('/api/boards/' + board.id + '/sprints',{
    headers,data:{name:'Подготовка к запуску'},
  }),201);
  const options = await result<IssueOptions>(await page.request.get(projects + '/issue-options',{headers}),200);
  const epic = await result<Issue>(await page.request.post(projects + '/issues',{
    headers,data:{title:'Перевозка весенней партии',typeId:options.types.find(type => type.epic)!.id},
  }),201);
  const issue = await result<Issue>(await page.request.post(projects + '/issues',{
    headers,data:{title:'Проверить путевые листы'},
  }),201);
  const plan = await result<Plan>(await page.request.post('/api/plans',{
    headers,data:{name:'Подготовка рейсов',sources:[{kind:'board',id:board.id}]},
  }),201);

  await page.goto('/plans/' + plan.id + '?view=list');
  await page.getByRole('button',{name:'Создать задачу в плане'}).click();
  const create = page.getByRole('dialog',{name:'Создать задачу в плане'});
  const title = create.getByRole('textbox',{name:'Заголовок'});
  await expect(title).toBeFocused();
  await title.fill('Назначить резервного водителя');
  await expect(create.getByLabel('Проект',{exact:true})).toHaveValue(project.id);
  await screenMatrix(page,'create');
  await create.getByRole('button',{name:'Сохранить в сценарий'}).click();
  await expect(create).toBeHidden();
  await expect(page.getByRole('row').filter({hasText:'Назначить резервного водителя'})).toContainText('Новая задача');
  await page.getByRole('link',{name:'Доска программы',exact:true}).click();
  const program = page.getByRole('region',{name:'Доска программы'});
  const draftCard = program.getByRole('listitem').filter({hasText:'Назначить резервного водителя'});
  await expect(draftCard.getByText('Новая задача',{exact:true})).toBeVisible({timeout:5_000});
  await expect(draftCard.getByRole('link')).toHaveCount(0);
  await page.getByRole('link',{name:'Список',exact:true}).click();

  await page.getByRole('button',{name:'Плановые даты ' + issue.key}).click();
  const edit = page.getByRole('dialog',{name:'Плановые даты ' + issue.key});
  await edit.getByText('Родитель и спринт',{exact:true}).click();
  await edit.getByRole('searchbox',{name:'Родитель'}).fill(epic.key);
  await edit.getByRole('button',{name:new RegExp(epic.key)}).click();
  await edit.getByLabel('Спринт',{exact:true}).selectOption(sprint.id);
  await screenMatrix(page,'edit');
  await edit.getByRole('button',{name:'Сохранить в сценарий'}).click();
  await expect(edit).toBeHidden();
  await expect(page.getByRole('row').filter({hasText:issue.key})).toContainText('Есть правки');
  expect((await result<Issue>(await page.request.get('/api/issues/' + issue.key,{headers}),200)).parentId).toBeNull();

  await page.getByRole('button',{name:'Проверить изменения'}).click();
  const review = page.getByRole('dialog',{name:'Проверить изменения'});
  await review.getByRole('checkbox',{name:'Назначить резервного водителя'}).check();
  await expect(review.getByText('Родитель',{exact:true})).toBeVisible();
  await expect(review.getByText('Спринт',{exact:true})).toBeVisible();
  await expect(review.getByText(epic.key + ' · ' + epic.title,{exact:true})).toBeVisible();
  await expect(review.getByText(sprint.name,{exact:true})).toBeVisible();
  await screenMatrix(page,'review');
  await review.getByRole('button',{name:'Применить к задачам'}).click();
  await expect(review).toBeHidden();
  const published = page.getByRole('row').filter({hasText:'Назначить резервного водителя'});
  await expect(published.getByRole('link',{name:/Назначить резервного водителя/})).toBeVisible();
  await expect(published.getByText('Новая задача',{exact:true})).toBeHidden();

  expect((await result<Issue>(await page.request.get('/api/issues/' + issue.key,{headers}),200)).parentId).toBeNull();
  const archived = await page.request.post('/api/issues/' + issue.key + '/archive',{headers,data:{}});
  expect(archived.status(),await archived.text()).toBe(204);
  await page.getByRole('button',{name:'Проверить изменения'}).click();
  await expect(review.getByRole('checkbox')).toHaveCount(1);
  await expect(review.getByText('Автор правки — ' + administrator.name)).toBeVisible();
  await expect(review.getByText('Задача вне плана',{exact:true})).toBeVisible();
  await expect(review.getByRole('checkbox',{name:issue.key})).toBeDisabled();
  await expect(review.getByRole('button',{name:'Применить к задачам'})).toBeDisabled();
  await screenMatrix(page,'review-archived','fix-web-plans-sandbox');
  const discard = review.getByRole('button',{name:'Отменить правку'});
  await discard.focus();
  await expect(discard).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(review.getByText('В этом сценарии пока нет черновых правок.')).toBeVisible();
  await expect(review.getByText(/^Выберите правки/)).toBeFocused();
});
