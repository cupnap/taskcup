import type {APIRequestContext, APIResponse} from '@playwright/test';
import type {Board, Issue, Project, ReleaseVersion} from '../packages/shared/src';
import {expect, projectKey, signIn, test, type Account} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale:'ru-RU',hasTouch:true,viewport:{width:390,height:844}});

async function data<T>(response:Promise<APIResponse>,status:number) {
  const result = await response;
  const body = await result.text();
  expect(result.status(),body).toBe(status);
  return JSON.parse(body) as T;
}

async function workspace(request:APIRequestContext,administrator:Account,baseURL:string) {
  const headers = await signIn(request,administrator,baseURL);
  await data(request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}}),200);
  const project = await data<Project>(request.post('/api/projects',{
    headers,data:{key:projectKey('MOB'),name:'Доставка в распределительные центры'},
  }),201);
  const path = '/projects/' + project.id;
  const issue = (title:string, fields:object = {}) =>
    data<Issue>(request.post('/api' + path + '/issues',{headers,data:{title,...fields}}),201);
  const board = (kind:Board['kind'],name:string) =>
    data<Board>(request.post('/api' + path + '/boards',{headers,data:{kind,name}}),201);
  return {headers,path,issue,board};
}

test('на телефоне можно выбрать колонку доски и перенести карточку касанием',async ({page,baseURL,administrator}) => {
  const f = await workspace(page.request,administrator,baseURL!);
  const board = await f.board('kanban','Обработка накладных');
  const [todo,working] = board.columns;
  const issue = await f.issue('Проверить документы на отправку в распределительный центр');
  const other = await f.issue('Уточнить время прибытия машины на разгрузку',{statusId:working!.statusIds[0]});

  await page.goto(f.path + '/boards?board=' + board.id);
  const picker = page.getByLabel('Колонка доски',{exact:true});
  await expect(picker).toHaveValue(todo!.id);
  const card = page.getByRole('article',{name:issue.key,exact:true});
  await expect(card).toBeVisible();
  const workingCard = page.getByRole('article',{name:other.key,exact:true});
  await expect(workingCard).toBeHidden();
  await captureScreen(page,'mobile','board');
  await expect(picker).toBeHidden();
  await expect(card).toBeVisible();
  await expect(workingCard).toBeVisible();
  await page.setViewportSize({width:390,height:844});

  await picker.selectOption(working!.id);
  await expect(workingCard).toBeVisible();
  await expect(card).toBeHidden();
  await picker.selectOption(todo!.id);
  const move = card.getByRole('button',{name:'Переместить задачу ' + issue.key});
  await expect.poll(async () => (await move.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await move.tap();
  const dialog = page.getByRole('dialog',{name:'Переместить',exact:true});
  await dialog.getByLabel('Колонка',{exact:true}).selectOption(working!.id);
  await dialog.getByRole('button',{name:'Переместить',exact:true}).tap();
  await expect(dialog).toBeHidden();
  await picker.selectOption(working!.id);
  await expect(card).toBeVisible();
  await expect.poll(async () => (await data<Issue>(page.request.get('/api/issues/' + issue.key),200)).statusId)
    .toBe(working!.statusIds[0]);
});

test('на телефоне фильтры бэклога раскрываются с клавиатуры и освобождают место для задач',async ({page,baseURL,administrator}) => {
  const f = await workspace(page.request,administrator,baseURL!);
  const board = await f.board('scrum','Планирование доставки');
  const release = await data<ReleaseVersion>(page.request.post('/api' + f.path + '/versions',{
    headers:f.headers,data:{name:'Сверка накладных 2.4'},
  }),201);
  const versioned = await f.issue('Сверить тарифы на передачу груза в соседний регион',{
    extensions:{fixVersions:[release.id]},
  });
  const incoming = await f.issue('Согласовать время забора скоропортящегося груза');
  await page.goto(f.path + '/boards?board=' + board.id + '&view=backlog');
  const filters = page.getByRole('button',{name:'Фильтры бэклога',exact:true});
  const panel = page.getByRole('complementary',{name:'Версии',exact:true});
  await expect(filters).toHaveAttribute('aria-expanded','false');
  await expect(panel).toBeHidden();
  await expect(page.getByRole('link',{name:new RegExp(versioned.key)})).toBeVisible();
  await captureScreen(page,'mobile','backlog');
  await expect(filters).toBeHidden();
  await expect(panel).toBeVisible();
  await page.setViewportSize({width:390,height:844});

  await filters.focus();
  await filters.press('Enter');
  await expect(filters).toHaveAttribute('aria-expanded','true');
  await expect(panel).toBeVisible();
  await panel.getByRole('button',{name:/Сверка накладных 2.4/}).tap();
  await expect(page.getByRole('link',{name:new RegExp(incoming.key)})).toBeHidden();
  await filters.press('Enter');
  await expect(panel).toBeHidden();
  await expect(filters).toBeFocused();
  await expect(page.getByRole('link',{name:new RegExp(versioned.key)})).toBeVisible();
});

test('на телефоне форма создания держит кнопку отправки в пределах экрана и возвращает фокус',async ({page,baseURL,administrator}) => {
  const f = await workspace(page.request,administrator,baseURL!);
  await page.goto(f.path + '/issues');
  const trigger = page.locator('.topbar').getByRole('button',{name:'Создать задачу',exact:true});
  await trigger.tap();
  const dialog = page.getByRole('dialog',{name:'Создать задачу',exact:true});
  const title = dialog.getByLabel('Заголовок',{exact:true});
  const submit = dialog.getByRole('button',{name:'Создать задачу',exact:true});
  await expect(title).toBeVisible();
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBe(390);
  const footer = dialog.locator('.issue-actions-end');
  await expect.poll(async () => {
    const box = await footer.boundingBox();
    return box ? Math.abs(844 - box.y - box.height) : Infinity;
  }).toBeLessThan(2);
  await expect(submit).toBeInViewport({ratio:1});
  await expect.poll(async () => (await submit.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await captureScreen(page,'mobile','create');
  await page.setViewportSize({width:390,height:844});

  await title.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.press('Enter');
  const summary = 'Уточнить правила передачи пломб водителям на последней миле';
  await title.fill(summary);
  await submit.tap();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('heading',{name:summary,exact:true})).toBeVisible();
});
