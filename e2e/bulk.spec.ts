import {randomUUID} from 'node:crypto';
import type {APIResponse, Page} from '@playwright/test';
import {plainTextDocument, type Board, type BulkTask, type Issue, type IssueOptions, type Project, type WorkflowState} from '../packages/shared/src';
import {expect,projectKey,signIn,test,type Account} from './fixtures';
import {captureScreen} from './screen-audit';

async function payload<T>(response:APIResponse,status:number):Promise<T> {
  const text = await response.text();
  expect(response.status(),text).toBe(status);
  return JSON.parse(text) as T;
}

async function fixture(page:Page,baseURL:string,administrator:Account) {
  const headers = await signIn(page.request,administrator,baseURL);
  const project = await payload<Project>(await page.request.post('/api/projects',{
    headers,data:{key:projectKey('BULK'),name:'Приёмка северного склада'},
  }),201);
  const path = '/projects/' + project.id;
  const create = async (title:string,labels:string[] = []) =>
    payload<Issue>(await page.request.post('/api'+path+'/issues',{headers,data:{title,labels}}),201);
  const load = async (key:string) => payload<Issue>(await page.request.get('/api/issues/'+key),200);
  return {headers,project,path,create,load};
}

async function open(page:Page) {
  await page.getByRole('button',{name:'Массовые операции',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'Массовые операции',exact:true});
  await expect(dialog.getByRole('radio',{name:'Изменить поля'})).toBeVisible();
  return dialog;
}

async function capture(page:Page,name:string) {
  await captureScreen(page,'bulk-ui',name,['light','dark'],async () => {
    const dialog = page.getByRole('dialog');
    if (await dialog.count()) {
      await expect(dialog).toBeInViewport({ratio:1});
      expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth+1)).toBe(true);
      await expect(dialog.locator('.bulk-footer:visible')).toBeInViewport({ratio:1});
    }
  });
}

async function assertDone(page:Page,count:number) {
  await expect(page.getByRole('dialog',{name:'Ход операции'}).getByText('Выполнено: '+count,{exact:true})).toBeVisible();
  await expect(page.getByRole('dialog',{name:'Ход операции'}).getByText('Завершена',{exact:true})).toBeVisible();
}

test('bulk list selection adds labels to the chosen issues, suppresses notifications and opens the durable report',
  async ({page,baseURL,administrator}) => {
    const {path,create,load} = await fixture(page,baseURL!,administrator);
    const first = await create('Проверить накладную № 11846 в системе приёмки',['приёмка']);
    const second = await create('Согласовать сроки поставки с ночной сменой',['ночная-смена']);
    const unchanged = await create('Подготовить сопроводительные документы',['северный-склад']);
    await page.goto(path+'/issues');
    const consoleErrors:string[] = [];
    page.on('pageerror',error => consoleErrors.push(error.message));
    for (const issue of [first,second]) {
      const input = page.getByRole('checkbox',{name:'Выбрать задачу '+issue.key,exact:true});
      await input.focus();
      await page.keyboard.press('Space');
      await expect(input).toBeChecked();
    }
    await capture(page,'list-selection');
    let dialog = await open(page);
    await capture(page,'choose-operation');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button',{name:'Массовые операции',exact:true})).toBeFocused();
    dialog = await open(page);
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await dialog.getByRole('checkbox',{name:'Метки',exact:true}).check();
    const mode = dialog.getByRole('combobox',{name:'Действие для поля «Метки»'});
    await expect(mode.locator('option')).toHaveText(['Добавить','Заменить','Убрать','Очистить']);
    await mode.selectOption('clear');
    await expect(dialog.getByRole('textbox',{name:'Метки',exact:true})).toHaveCount(0);
    await mode.selectOption('add');
    const label = dialog.getByRole('textbox',{name:'Метки',exact:true});
    await label.fill('проверено');
    await label.press('Enter');
    await expect(dialog.getByRole('button',{name:'Удалить метку «проверено»'})).toBeVisible();
    await label.fill('северный');
    const suggestion = dialog.getByRole('button',{name:'северный-склад',exact:true});
    await expect(suggestion).toBeVisible();
    await capture(page,'label-suggestions');
    await label.press('ArrowDown');
    await expect(suggestion).toBeFocused();
    await suggestion.press('Enter');
    await expect(dialog.getByRole('button',{name:'Удалить метку «северный-склад»'})).toBeVisible();
    await label.press('Escape');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('checkbox',{name:'Отправить уведомления'}).uncheck();
    await capture(page,'edit-fields');
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await expect(dialog.getByText('Уведомления отключены')).toBeVisible();
    await expect(dialog.getByText('Добавить · проверено, северный-склад')).toBeVisible();
    await expect(dialog.getByText(unchanged.key,{exact:true})).toHaveCount(0);
    await capture(page,'review');
    await dialog.getByRole('button',{name:'Запустить операцию'}).click();
    await assertDone(page,2);
    await capture(page,'progress-and-results');
    await page.getByRole('link',{name:'Открыть отчёт'}).click();
    await expect(page.getByRole('heading',{name:'Массовая операция',exact:true})).toBeVisible();
    await expect(page.getByRole('table').getByText(first.key,{exact:true})).toBeVisible();
    await capture(page,'task-report');
    expect((await load(first.key)).labels).toEqual(['приёмка','проверено','северный-склад']);
    expect((await load(second.key)).labels).toEqual(['ночная-смена','проверено','северный-склад']);
    expect((await load(unchanged.key)).labels).toEqual(['северный-склад']);
    expect(consoleErrors).toEqual([]);
  });

test('bulk search result selection runs a workflow transition with its required custom screen field',
  async ({page,baseURL,administrator}) => {
    const {path,project,headers,create,load} = await fixture(page,baseURL!,administrator);
    const field = await payload<{id:string}>(await page.request.post('/api'+path+'/custom-fields',{
      headers,data:{kind:'text',name:'Номер акта приёмки'},
    }),201);
    const {live,version} = await payload<WorkflowState>(await page.request.get('/api'+path+'/workflow'),200);
    const done = live.statuses.find(({category}) => category === 'done')!;
    const flow = live.workflows[0]!;
    for (const edge of flow.transitions.filter(edge => edge.to === done.id)) {
      Object.assign(edge,{name:'Подтвердить складской акт',screenFields:[field.id],requiredFields:[field.id]});
    }
    const draft = await page.request.put('/api'+path+'/workflow/draft',{headers,data:{version,scheme:live}});
    expect(draft.ok(),await draft.text()).toBe(true);
    const publish = await page.request.post('/api'+path+'/workflow/publish',{headers,data:{version:(await draft.json()).version}});
    expect(publish.ok(),await publish.text()).toBe(true);
    const first = await create('Проверить маркировку контейнеров');
    const second = await create('Сверить пломбы после сортировки');
    await page.goto('/search?' + new URLSearchParams({q:'project = '+project.key}));
    const trigger = page.getByRole('button',{name:'Обработать результаты поиска (2)',exact:true});
    await expect(trigger).toBeVisible();
    await capture(page,'search-results');
    await trigger.click();
    const dialog = page.getByRole('dialog',{name:'Массовые операции'});
    await dialog.getByRole('radio',{name:'Выполнить переход'}).check();
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await dialog.getByRole('combobox',{name:'Выполнить переход'}).selectOption(done.id);
    const control = dialog.getByRole('textbox',{name:/Номер акта приёмки/});
    await expect(control).toBeVisible();
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await expect(control).toBeFocused();
    await control.fill('С/2026-375');
    await capture(page,'transition-fields');
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await dialog.getByRole('button',{name:'Запустить операцию'}).click();
    await assertDone(page,2);
    for (const issue of [first,second]) {
      const saved = await load(issue.key);
      expect(saved.statusId).toBe(done.id);
      expect(saved.extensions?.customFields).toEqual({[field.id]:plainTextDocument('С/2026-375')});
    }
  });

test('bulk selection is available on the board and backlog without changing rank or sprint',
  async ({page,baseURL,administrator}) => {
    const {path,headers,create} = await fixture(page,baseURL!,administrator);
    const issue = await create('Уточнить маршрут доставки партии крепежа');
    for (const kind of ['kanban','scrum'] as const) {
      const board = await payload<Board>(await page.request.post('/api'+path+'/boards',{
        headers,data:{kind,name:kind === 'kanban' ? 'Отгрузка крепежа' : 'Подготовка отгрузки'},
      }),201);
      const search = new URLSearchParams({board:board.id,...(kind === 'scrum' && {view:'backlog'})});
      await page.goto(path+'/boards?'+search);
      const row = kind === 'kanban' ? page.getByRole('article',{name:issue.key}) :
        page.locator('.backlog-row').filter({hasText:issue.key});
      await row.getByRole('checkbox').check();
      await capture(page,kind === 'kanban' ? 'board-selection' : 'backlog-selection');
      const dialog = await open(page);
      await dialog.getByRole('radio',{name:kind === 'kanban' ? 'Прекратить наблюдение' : 'Начать наблюдение'}).check();
      await dialog.getByRole('button',{name:'Продолжить'}).click();
      await dialog.getByRole('button',{name:'Продолжить'}).click();
      await dialog.getByRole('button',{name:'Запустить операцию'}).click();
      await assertDone(page,1);
      const watchers = await payload<{watching:boolean}>(await page.request.get('/api/issues/'+issue.key+'/watchers'),200);
      expect(watchers.watching).toBe(kind === 'scrum');
    }
  });

test('bulk move configures the destination workflow and subtask mappings before archiving or deleting',
  async ({page,baseURL,administrator}) => {
    const {path,headers,create,load} = await fixture(page,baseURL!,administrator);
    const root = await create('Перенести маршрут проверки маркировки');
    const sourceOptions = await payload<IssueOptions>(
      await page.request.get('/api'+path+'/issue-options'),200);
    const subtask = await payload<Issue>(await page.request.post('/api'+path+'/issues',{
      headers,data:{title:'Обновить маршрут обхода зоны хранения',typeId:sourceOptions.types.find(type => type.subtask)!.id,parentId:root.id},
    }),201);
    const target = await payload<Project>(await page.request.post('/api/projects',{
      headers,data:{key:projectKey('HUB'),name:'Распределительный центр'},
    }),201);
    const targetPath = '/projects/' + target.id;
    const options = await payload<IssueOptions>(
      await page.request.get('/api'+targetPath+'/issue-options'),200);
    const toType = options.types.find(type => type.isDefault)!.id;
    const targetChild = options.types.find(type => type.subtask)!.id;
    await page.goto(path+'/issues');
    await page.getByRole('checkbox',{name:'Выбрать задачу '+root.key,exact:true}).check();
    let dialog = await open(page);
    await dialog.getByRole('radio',{name:'Перенести задачи'}).check();
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    const optionsMore = dialog.getByRole('button',{name:'Показать ещё',exact:true});
    const destination = dialog.getByRole('combobox').first();
    // The administrator can see all projects in the shared e2e instance.
    await expect.poll(async () => {
      if (await destination.locator('option[value="' + target.id + '"]').count()) return true;
      if (await optionsMore.isVisible() && await optionsMore.isEnabled()) await optionsMore.click();
      return false;
    }).toBe(true);
    await destination.selectOption(target.id);
    await dialog.getByRole('combobox',{name:'Тип',exact:true}).selectOption(toType);
    await dialog.locator('summary').filter({hasText:'Перенос подзадач'}).click();
    await dialog.getByRole('combobox',{name:'Выберите задачу для настройки переноса её подзадач'}).selectOption(root.id);
    await dialog.locator('summary').filter({hasText:subtask.key}).click();
    await dialog.getByRole('combobox',{name:'Тип',exact:true}).last().selectOption(targetChild);
    await capture(page,'move-parameters');
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await dialog.getByRole('button',{name:'Запустить операцию'}).click();
    await assertDone(page,1);
    const moved = await load(root.key);
    expect(moved.projectId).toBe(target.id);
    expect((await load(subtask.key)).projectId).toBe(target.id);

    await page.goto(targetPath+'/issues');
    await page.getByRole('checkbox',{name:'Выбрать задачу '+moved.key,exact:true}).check();
    dialog = await open(page);
    await dialog.getByRole('radio',{name:'Архивировать задачи'}).check();
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await capture(page,'archive-confirmation');
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await dialog.getByRole('button',{name:'Запустить операцию'}).click();
    await assertDone(page,1);
    expect((await load(root.key)).archivedAt).toBeTruthy();
    expect((await load(subtask.key)).archivedAt).toBeTruthy();

    const obsolete = await create('Удалить ошибочный черновик отгрузки');
    await page.goto(path+'/issues');
    await page.getByRole('checkbox',{name:'Выбрать задачу '+obsolete.key,exact:true}).check();
    dialog = await open(page);
    await dialog.getByRole('radio',{name:'Удалить задачи'}).check();
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await capture(page,'delete-confirmation');
    await dialog.getByRole('button',{name:'Продолжить'}).click();
    await dialog.getByRole('button',{name:'Запустить операцию'}).click();
    await assertDone(page,1);
    expect((await page.request.get('/api/issues/'+obsolete.key)).status()).toBe(404);
  });


test('bulk report presents partial completion and identifies the failed row without disclosing a key',
  async ({page,baseURL,administrator}) => {
    const {headers,create} = await fixture(page,baseURL!,administrator);
    const item = await create('Выключить наблюдение за согласованной поставкой');
    const task = await payload<BulkTask>(await page.request.post('/api/bulk/tasks',{
      headers,data:{selection:{issues:[item.id,randomUUID()]},operation:{kind:'unwatch'}},
    }),202);
    await page.goto('/bulk/tasks/'+task.id);
    await expect(page.getByText('Завершена с ошибками',{exact:true})).toBeVisible();
    await expect(page.getByText('Выполнено: 1',{exact:true})).toBeVisible();
    await expect(page.getByText('С ошибками: 1',{exact:true})).toBeVisible();
    const report = page.getByRole('table');
    await expect(report.getByRole('link',{name:item.key})).toBeVisible();
    await expect(report.getByText('Задача № 2')).toBeVisible();
    await expect(report.getByRole('link')).toHaveCount(1);
    await capture(page,'partial-task-report');
  });
