import {saveEvidenceScreenshot} from './screenshots';
import {randomUUID} from 'node:crypto';
import type {APIResponse, Page} from '@playwright/test';
import type {Board, CustomFieldDefinition, Issue, Plan, PlanCapacity, PlanPlanning, Project, Sprint} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {inspect} from './screen-audit';

test.use({actionTimeout:15_000});

async function result<T>(response: Pick<APIResponse,'status'|'text'>, status: number) {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return JSON.parse(body) as T;
}

async function screens(page: Page, name: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme:theme, reducedMotion:'reduce'});
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      const findings = await inspect(page);
      expect(findings.rawKeys).toEqual([]);
      expect(findings.nativeControls).toEqual([]);
      expect(findings.truncatedHeader).toEqual([]);
      const clippedDependencies = await page.locator('.plans-dependencies :is(th,td)').evaluateAll(cells => cells
        .filter(cell => cell.scrollWidth > cell.clientWidth + 1).map(cell => cell.textContent));
      expect(clippedDependencies).toEqual([]);
      const dialog = page.getByRole('dialog');
      const dialogOpen = (await dialog.count()) > 0;
      if (dialogOpen) {
        const bounds = await dialog.boundingBox();
        expect(bounds?.x ?? -1).toBeGreaterThanOrEqual(0);
        expect((bounds?.x ?? width) + (bounds?.width ?? width)).toBeLessThanOrEqual(width + 1);
        if (name === 'settings-source-removed') {
          for (const scroll of [0, 100000]) {
            await dialog.evaluate((element, top) => {element.scrollTop = top;}, scroll);
            for (const label of ['Удалить план', 'Отмена', 'Сохранить']) {
              const button = await dialog.getByRole('button', {name:label, exact:true}).boundingBox();
              expect(button).not.toBeNull();
              expect(button!.x).toBeGreaterThanOrEqual(bounds!.x);
              expect(button!.y).toBeGreaterThanOrEqual(bounds!.y);
              expect(button!.x + button!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width);
              expect(button!.y + button!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height - 1);
            }
          }
        }
      }
      await saveEvidenceScreenshot(page, `${name}-ru-${width}-${theme}.png`, {animations:'disabled', fullPage:!dialogOpen});
    }
  }
  await page.setViewportSize({width:1440, height:960});
  await page.emulateMedia({colorScheme:'light', reducedMotion:'reduce'});
}

async function removeSourceFromSettings(page: Page, planId: string, removed: Project, kept: Project) {
  const settingsButton = page.getByRole('button',{name:'Настройки плана'});
  const settings = page.getByRole('dialog',{name:'Настройки плана'});
  const sourceRows = settings.getByRole('group',{name:'Источники задач'}).getByRole('listitem');
  await settingsButton.click();
  await sourceRows.filter({hasText:removed.name}).getByRole('button',{name:'Убрать «Проект»'}).press('Enter');
  await settings.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(settings).toHaveCount(0);
  const updated = await result<Plan>(await page.request.get('/api/plans/' + planId),200);
  expect(updated.sources).toEqual([{kind:'project',id:kept.id}]);
  await page.reload();
  await settingsButton.click();
  await expect(sourceRows).toHaveCount(1);
  await expect(sourceRows).toContainText(kept.name);
  await screens(page,'settings-source-removed');
  await expect(settings.getByText('Доступ к плану', {exact:true})).toHaveCount(1);
  await expect(settings.getByLabel('Кто может просматривать план')).toBeVisible();
  await page.keyboard.press('Escape');
}

test('create a multi-project plan, browse its views, and publish target dates from a scenario', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const runtimeErrors: string[] = [];
  page.on('pageerror',error => runtimeErrors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  await result(await page.request.patch('/api/profile', {headers, data:{name:administrator.name, language:'ru', theme:'system'}}), 200);
  await page.emulateMedia({colorScheme:'light'});
  const project = async (prefix: string, name: string) => result<Project>(await page.request.post('/api/projects', {
    headers, data: {key:projectKey(prefix), name},
  }), 201);
  const [port,supply] = await Promise.all([
    project('PORT','Северный терминал'), project('LOAD','Температурный контроль'),
  ]);
  const area = await result<CustomFieldDefinition>(await page.request.post('/api/projects/' + port.id + '/custom-fields',{
    headers,data:{name:'Районы разгрузки',kind:'multiselect',options:['Южные ворота','Речной причал']},
  }),201);
  const item = async (id: string, title: string, start: string, end: string) => result<Issue>(await page.request.post('/api/projects/' + id + '/issues', {
    headers, data: {title, extensions:{targetDates:{start,end},
      ...(id === port.id && {customFields:{[area.id]:area.options.map(option => option.id)}})}},
  }), 201);
  const [first,second] = await Promise.all([
    item(port.id, 'Подготовить площадку для приёмки термоконтейнеров', '2028-05-10', '2028-05-15'),
    item(supply.id, 'Сверить журналы датчиков перед отправлением', '2028-05-12', '2028-05-17'),
  ]);
  expect((await page.request.post('/api/issues/' + first.key + '/links', {
    headers,data:{type:'blocks',targetKey:second.key},
  })).status()).toBe(201);

  await page.goto('/plans');
  await expect(page.getByRole('heading', {name:'Планы', exact:true})).toBeVisible();
  await screens(page, 'directory');
  await page.getByRole('button', {name:'Создать план'}).click();
  const dialog = page.getByRole('dialog', {name:'Создать план'});
  const name = dialog.getByRole('textbox', {name:'Название плана'});
  await expect(name).toBeFocused();
  await name.fill('Готовность холодовой цепи');
  await dialog.getByLabel('Источник', {exact:true}).selectOption(port.id);
  await dialog.getByRole('button', {name:'Добавить источник'}).click();
  await dialog.getByLabel('Источник', {exact:true}).selectOption(supply.id);
  await dialog.getByRole('button', {name:'Добавить источник'}).click();
  await screens(page, 'create');
  await dialog.getByRole('button', {name:'Создать план'}).click();

  await expect(page.getByRole('heading', {name:'Готовность холодовой цепи'})).toBeVisible();
  await expect(page.getByRole('link', {name:new RegExp(first.key)})).toBeVisible();
  await expect(page.getByRole('link', {name:new RegExp(second.key)})).toBeVisible();
  const gantt = page.getByRole('region',{name:'Диаграмма сроков'});
  await expect(gantt).toBeVisible({timeout:5_000});
  const arrow = gantt.getByRole('button',{name:first.key + ' блокирует ' + second.key + ' · конфликт дат'});
  await expect(arrow).toBeVisible();
  await arrow.press('Enter');
  const dependency = page.getByRole('dialog',{name:'Зависимости'});
  await expect(dependency.getByRole('cell',{name:'Нарушена последовательность'})).toBeVisible();
  await screens(page,'timeline-dependency');
  await page.keyboard.press('Escape');
  await gantt.getByRole('button',{name:'Изменить даты ' + first.key}).press('Enter');
  const ganttDates = page.getByRole('dialog',{name:'Плановые даты ' + first.key});
  await expect(ganttDates.getByLabel('Плановое начало',{exact:true})).toHaveValue('10.05.2028');
  await page.keyboard.press('Escape');
  const months = page.getByRole('button',{name:'Месяцы',exact:true});
  await months.click();
  await page.getByLabel('Группировать',{exact:true}).selectOption('project');
  await expect(gantt.getByRole('heading',{name:'Северный терминал'})).toBeVisible();
  await expect(gantt.getByRole('heading',{name:'Температурный контроль'})).toBeVisible();
  await expect(months).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Недели',exact:true}).click();
  await expect(gantt.getByRole('button',{name:first.key + ' блокирует ' + second.key + ' · конфликт дат'})).toBeVisible();
  await page.getByLabel('Группировать',{exact:true}).selectOption({label:area.name});
  await page.getByLabel('Цвет по полю',{exact:true}).selectOption({label:area.name});
  await expect(gantt.getByRole('heading',{name:'Южные ворота'})).toBeVisible();
  await expect(gantt.getByRole('heading',{name:'Речной причал'})).toBeVisible();
  await expect(gantt.getByRole('link',{name:new RegExp(first.key)})).toHaveCount(2);
  await expect(gantt.locator('.timeline-bar-frame[data-colored="true"]')).toHaveCount(2);
  await screens(page, 'timeline-grouped');
  await page.getByLabel('Группировать',{exact:true}).selectOption('none');
  await page.getByLabel('Цвет по полю',{exact:true}).selectOption('none');
  const planId = new URL(page.url()).pathname.split('/').at(-1)!;
  const plan = await result<Plan>(await page.request.get('/api/plans/' + planId), 200);
  expect(plan.sources.map(({id}) => id).sort()).toEqual([port.id,supply.id].sort());
  await screens(page, 'timeline');
  await page.getByRole('button', {name:'Настройки плана'}).click();
  await expect(page.getByRole('dialog', {name:'Настройки плана'}).getByLabel('Название плана')).toBeFocused();
  await screens(page,'settings');
  await page.keyboard.press('Escape');
  await page.getByRole('button', {name:'Поделиться',exact:true}).click();
  const share = page.getByRole('dialog', {name:'Поделиться'});
  await expect(share.getByRole('link', {name:'Скачать CSV'})).toHaveAttribute('href', /\/api\/plans\/.*\/export\.csv/);
  await expect(share.getByLabel('Код для встраивания')).toHaveValue(/\/api\/plans\/.*\/embed\?scenarioId/);
  await screens(page,'share');
  const downloadPng = page.waitForEvent('download',{timeout:15_000});
  await share.getByRole('button',{name:'Скачать изображение'}).click();
  const png = await downloadPng;
  expect(png.suggestedFilename()).toBe('plan-timeline.png');
  expect(await png.failure()).toBeNull();
  await page.keyboard.press('Escape');
  for (const [label, file] of [
    ['Список','list'], ['Зависимости','dependencies'], ['Доска программы','program'], ['Сводка','summary'],
    ['Ёмкость','capacity'], ['Релизы','releases'],
  ] as const) {
    await page.getByRole('link', {name:label,exact:true}).click();
    await expect(page.getByRole('heading', {name:label,exact:true})).toBeVisible();
    if (file === 'dependencies')
      await expect(page.getByRole('cell', {name:'Нарушена последовательность'})).toBeVisible();
    if (file === 'summary') {
      await expect(page.getByText('Всего задач',{exact:true})).toBeVisible();
      await expect(page.getByText('Даты выходят за пределы спринта',{exact:true})).toBeVisible();
    }
    if (file === 'capacity') await expect(page.getByRole('heading',{name:'Команды',exact:true})).toBeVisible();
    if (file === 'releases') await expect(page.getByRole('heading',{name:'Календарь релизов'})).toBeVisible();
    await screens(page, file);
  }
  await page.getByRole('button',{name:'Предупреждения'}).click();
  const warnings = page.getByRole('dialog',{name:'Предупреждения'});
  await expect(warnings.getByText('Конфликты зависимостей',{exact:true})).toBeVisible();
  await screens(page,'warnings');
  await page.keyboard.press('Escape');

  await page.getByRole('link', {name:'Список',exact:true}).click();
  await page.getByRole('button', {name:'Новый сценарий'}).click();
  const scenario = page.getByRole('dialog', {name:'Новый сценарий'});
  await scenario.getByLabel('Название').fill('Сдвиг приёмки на неделю');
  await scenario.getByLabel('Цвет сценария').selectOption('violet');
  await screens(page,'scenario');
  await scenario.getByRole('button', {name:'Создать',exact:true}).click();
  await expect(page.getByRole('img',{name:'Фиолетовый'})).toBeVisible();
  await page.getByRole('button', {name:'Плановые даты ' + first.key}).click();
  const dates = page.getByRole('dialog', {name:'Плановые даты ' + first.key});
  await dates.getByLabel('Плановое начало', {exact:true}).fill('17.05.2028');
  await dates.getByLabel('Плановое окончание', {exact:true}).fill('22.05.2028');
  await screens(page,'draft-dates');
  await dates.getByRole('button', {name:'Сохранить в сценарий'}).click();
  await expect(dates).toHaveCount(0);
  const before = await result<Issue>(await page.request.get('/api/issues/' + first.key),200);
  expect(before.extensions?.targetDates).toEqual({start:'2028-05-10',end:'2028-05-15'});

  await page.getByRole('button', {name:'Проверить изменения'}).click();
  const review = page.getByRole('dialog', {name:'Проверить изменения'});
  await expect(review.getByText(first.key, {exact:true})).toBeVisible();
  await review.getByRole('checkbox').check();
  await screens(page, 'review');
  await review.getByRole('button', {name:'Применить к задачам'}).click();
  await expect(review).toHaveCount(0);
  const after = await result<Issue>(await page.request.get('/api/issues/' + first.key),200);
  expect(after.extensions?.targetDates).toEqual({start:'2028-05-17',end:'2028-05-22'});
  await removeSourceFromSettings(page,planId,supply,port);
  expect(runtimeErrors).toEqual([]);
});

test('configure a plan team, iteration, personal capacity, release, and saved view', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  await result(await page.request.patch('/api/profile', {headers, data:{name:administrator.name, language:'ru', theme:'system'}}),200);
  const project = await result<Project>(await page.request.post('/api/projects', {
    headers,data:{key:projectKey('COLD'),name:'Транспортное планирование'},
  }),201);
  const item = await result<Issue>(await page.request.post('/api/projects/' + project.id + '/issues',{
    headers,data:{title:'Подготовить погрузочный лист',extensions:{targetDates:{start:'2028-05-10',end:'2028-05-18'}}},
  }),201);
  const plan = await result<Plan>(await page.request.post('/api/plans', {
    headers,data:{name:'Контроль температуры в пути', sources:[{kind:'project',id:project.id}]},
  }),201);
  await page.goto('/plans/' + plan.id + '?view=capacity');
  await page.getByRole('button',{name:'Добавить команду'}).click();
  const team = page.getByRole('dialog',{name:'Добавить команду'});
  await team.getByRole('textbox',{name:'Команда',exact:true}).fill('Диспетчеры порта');
  await team.getByLabel('Единица').selectOption('hours');
  await team.getByLabel('Ёмкость итерации').fill('32');
  await team.getByLabel('Участников').fill('2');
  await team.getByRole('searchbox',{name:'Найти задачу для добавления'}).fill(item.key);
  await team.getByRole('button',{name:new RegExp(item.key)}).click();
  await team.getByRole('button',{name:'Добавить задачу',exact:true}).click();
  await screens(page,'team-create');
  await team.getByRole('button',{name:'Сохранить'}).click();
  await expect(page.getByText('Диспетчеры порта',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Добавить итерацию'}).click();
  const iteration = page.getByRole('dialog',{name:'Добавить итерацию'});
  await iteration.getByLabel('Название').fill('Майская приёмка');
  await iteration.getByLabel('Плановое начало',{exact:true}).fill('09.05.2028');
  await iteration.getByLabel('Плановое окончание',{exact:true}).fill('20.05.2028');
  await screens(page,'iteration-create');
  await iteration.getByRole('button',{name:'Сохранить'}).click();
  await expect(page.getByText('Майская приёмка',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Добавить загрузку'}).click();
  const allocation = page.getByRole('dialog',{name:'Добавить загрузку'});
  const current = await result<{id:string}>(await page.request.get('/api/profile'),200);
  await allocation.getByLabel('Итерация',{exact:true}).selectOption({label:'Майская приёмка'});
  await allocation.getByRole('searchbox').fill(administrator.name);
  await allocation.getByLabel('Участник',{exact:true}).selectOption(current.id);
  await allocation.getByLabel('Объём').fill('7.5');
  await screens(page,'allocation-create');
  await allocation.getByRole('button',{name:'Сохранить'}).click();
  await expect(page.getByText('7,5 ч',{exact:true})).toBeVisible();
  await screens(page,'capacity-populated');
  await page.getByRole('link',{name:'Доска программы',exact:true}).click();
  await expect(page.getByRole('heading',{name:/Диспетчеры порта · Майская приёмка/})).toBeVisible();
  await page.getByRole('combobox',{name:'Назначить даты итерации'}).selectOption(item.id);
  await screens(page,'program-populated');
  await page.getByRole('button',{name:'Назначить даты итерации'}).click();
  const proposal = page.getByRole('dialog',{name:'Плановые даты ' + item.key});
  await expect(proposal.getByLabel('Плановое начало',{exact:true})).toHaveValue('09.05.2028');
  await expect(proposal.getByLabel('Плановое окончание',{exact:true})).toHaveValue('20.05.2028');
  await page.keyboard.press('Escape');

  await page.getByRole('link',{name:'Релизы',exact:true}).click();
  await page.getByRole('button',{name:'Добавить релиз'}).click();
  const release = page.getByRole('dialog',{name:'Добавить релиз'});
  await release.getByRole('textbox',{name:'Релиз',exact:true}).fill('Испытательная отправка');
  await release.getByLabel('Плановое окончание',{exact:true}).fill('21.05.2028');
  await screens(page,'release-create');
  await release.getByRole('button',{name:'Сохранить'}).click();
  await expect(page.getByText('Испытательная отправка',{exact:true})).toBeVisible();
  await screens(page,'releases-populated');
  const planning = await result<PlanPlanning>(await page.request.get('/api/plans/' + plan.id + '/planning'),200);
  expect(planning).toMatchObject({
    teams:[{name:'Диспетчеры порта',capacity:32,unit:'hours'}],
    iterations:[{name:'Майская приёмка',start:'2028-05-09',end:'2028-05-20'}],
    allocations:[{personId:current.id,amount:7.5,unit:'hours'}],
    releases:[{name:'Испытательная отправка',end:'2028-05-21'}],
  });
  await page.getByRole('link',{name:'Список',exact:true}).click();
  await page.getByLabel('Группировать',{exact:true}).selectOption('project');
  await expect(page.getByRole('rowheader',{name:'Транспортное планирование'})).toBeVisible();
  await page.getByRole('button',{name:'Сохранить вид'}).click();
  const saved = page.getByRole('dialog',{name:'Сохранить вид'});
  await saved.getByLabel('Название').fill('По проектам');
  await screens(page,'saved-view');
  await saved.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(saved).toHaveCount(0);
  await page.reload();
  await page.getByLabel('Сохранённые виды').selectOption({label:'По проектам'});
  await expect(page.getByLabel('Группировать',{exact:true})).toHaveValue('project');
  await page.getByRole('button',{name:'Открывать этот вид по умолчанию'}).click();
  await expect(page.getByRole('button',{name:'Вернуть таймлайн по умолчанию'})).toBeVisible();
  await page.goto('/plans/' + plan.id);
  await expect(page.getByRole('heading',{name:'Список',exact:true})).toBeVisible();
  await expect(page.getByLabel('Группировать',{exact:true})).toHaveValue('project');
  await page.getByRole('button',{name:'Автопланирование'}).click();
  const schedule = page.getByRole('dialog',{name:'Автопланирование'});
  await schedule.getByLabel('Плановое начало',{exact:true}).fill('22.05.2028');
  await schedule.getByRole('checkbox',{name:'Пересчитать существующие плановые даты'}).check();
  await schedule.getByRole('button',{name:'Рассчитать'}).click();
  await expect(schedule.getByText(item.key,{exact:true})).toBeVisible();
  await screens(page,'autoschedule');
  await page.keyboard.press('Escape');
  await page.goto('/browse/' + item.key);
  const editDates = page.getByRole('button',{name:'Изменить поле «Плановые даты»'});
  await editDates.click();
  const dateField = page.getByRole('region',{name:'Поля задачи'});
  const end = dateField.getByRole('textbox',{name:'Плановое окончание'});
  await expect(end).toHaveValue('18.05.2028');
  await end.fill('19.05.2028');
  const applied = page.waitForResponse(res => new URL(res.url()).pathname === '/api/issues/' + item.key && res.request().method() === 'PATCH');
  await dateField.getByRole('button',{name:'Сохранить',exact:true}).click();
  const patched = await result<Issue>(await applied,200);
  expect(patched.extensions?.targetDates).toEqual({start:'2028-05-10',end:'2028-05-19'});
  await expect(dateField.getByText(/19 мая 2028/)).toBeVisible();
  await editDates.click();
  await expect(end).toHaveValue('19.05.2028');
  expect((await page.request.patch('/api/issues/' + item.key,{headers,data:{extensions:{targetDates:{
    end:'2028-05-20',expected:{start:'2028-05-10',end:'2028-05-19'},
  }}}})).status()).toBe(200);
  await end.fill('21.05.2028');
  const stale = page.waitForResponse(res => new URL(res.url()).pathname === '/api/issues/' + item.key && res.request().method() === 'PATCH');
  await dateField.getByRole('button',{name:'Сохранить',exact:true}).click();
  expect((await stale).status()).toBe(409);
  await page.goto('/plans/' + plan.id + '?view=capacity');
  await page.getByRole('button',{name:/Настроить «Диспетчеры порта»/}).click();
  const editor = page.getByRole('dialog',{name:'Команда',exact:true});
  await editor.getByRole('button',{name:'Убрать «' + item.key + '»',exact:true}).click();
  await editor.getByRole('textbox',{name:'Команда',exact:true}).fill('Диспетчеры причала');
  await editor.getByRole('button',{name:'Сохранить',exact:true}).click();
  await page.getByRole('button',{name:/Настроить «Диспетчеры причала»/}).click();
  expect(await result<PlanPlanning>(await page.request.get('/api/plans/' + plan.id + '/planning'),200)).toMatchObject({
    teams:[{name:'Диспетчеры причала',issueIds:[]}],iterations:planning.iterations,allocations:planning.allocations,releases:planning.releases,
  });
  await editor.getByRole('button',{name:'Удалить',exact:true}).click();
  await screens(page,'team-delete');
  await editor.getByRole('button',{name:'Удалить',exact:true}).click();
  await expect(editor).toHaveCount(0);
  expect(await result<PlanPlanning>(await page.request.get('/api/plans/' + plan.id + '/planning'),200)).toMatchObject({
    teams:[],iterations:[],allocations:[],releases:planning.releases,
  });
});

test('sprint capacity shows unassigned issues separately', async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  await result(await page.request.patch('/api/profile',{
    headers,data:{name:administrator.name,language:'ru',theme:'system'},
  }),200);
  const project = await result<Project>(await page.request.post('/api/projects',{
    headers,data:{key:projectKey('DOCK'),name:'Планирование рейсов'},
  }),201);
  const projectPath = '/api/projects/' + project.id;
  const board = await result<Board>(await page.request.post(projectPath + '/boards',{
    headers,data:{name:'Диспетчерская причала',kind:'scrum'},
  }),201);
  const boardPath = '/api/boards/' + board.id;
  const sprint = await result<Sprint>(await page.request.post(boardPath + '/sprints',{
    headers,data:{name:'Майская приёмка',startDate:'2029-05-07',endDate:'2029-05-18'},
  }),201);
  const nextSprint = await result<Sprint>(await page.request.post(boardPath + '/sprints',{
    headers,data:{name:'Следующая смена',startDate:'2029-05-21',endDate:'2029-06-01'},
  }),201);
  const create = async (title:string,storyPoints:number,dueDate:string) =>
    result<Issue>(await page.request.post(projectPath + '/issues',{headers,data:{title,dueDate,extensions:{storyPoints}}}),201);
  const assigned = await create('Погрузка в спринте',3,'2029-05-11');
  const weekday = await create('Подготовка накладных',5,'2029-05-09');
  const weekend = await create('Инвентаризация в выходные',8,'2029-05-13');
  const later = await create('Обслуживание следующей смены',13,'2029-05-10');
  for (const [issueId,sprintId] of [[assigned.id,sprint.id],[later.id,nextSprint.id]]) {
    const current = await result<Board>(await page.request.get(boardPath,{headers}),200);
    await result(await page.request.post(boardPath + '/move',{
      headers,data:{version:current.version,issueIds:[issueId],sprintId},
    }),200);
  }
  const plan = await result<Plan>(await page.request.post('/api/plans',{
    headers,data:{name:'Майские рейсы',sources:[{kind:'board',id:board.id}]},
  }),201);
  const api = '/api/plans/' + plan.id;
  const teamId = randomUUID();
  await result(await page.request.put(api + '/planning',{
    headers,data:{
      version:plan.version,allocations:[],releases:[],
      teams:[{id:teamId,name:'Бригада причала',teamId:null,boardId:board.id,unit:'points',capacity:20,members:2,iterationDays:14,
        issueIds:[assigned.id,weekday.id,weekend.id,later.id]}],
      iterations:[{id:randomUUID(),teamId,sprintId:sprint.id,name:sprint.name,start:'2029-05-07',end:'2029-05-18',capacity:null}],
    },
  }),200);
  const capacity = await result<PlanCapacity>(await page.request.get(api + '/capacity',{headers}),200);
  expect(capacity.iterations).toMatchObject([{planned:3,unassignedIssues:2}]);
  await page.goto('/plans/' + plan.id + '?view=capacity');
  await expect(page.getByText('Задач без спринта на этот период: 2',{exact:true})).toBeVisible();
  await expect(page.getByRole('meter',{name:'3 из 20'})).toHaveAttribute('value','3');
  await screens(page,'sprint-capacity');
});
