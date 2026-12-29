import {saveEvidenceScreenshot} from './screenshots';
import type {Locator, Page} from '@playwright/test';
import {expect, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {openMoreSections, projectNav} from './project-navigation';

async function capture(page:Page, name:string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width,height:900});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await page.evaluate(() => window.scrollTo(0,0));
      await expect.poll(() => page.evaluate(() => ({
        fits: document.documentElement.scrollWidth <= innerWidth,
        theme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits:true,theme});
      await saveEvidenceScreenshot(page, `${name}-ru-${width}-${theme}.png`, {animations:'disabled', fullPage:true});
    }
  }
  await page.setViewportSize({width:1440,height:900});
  await page.emulateMedia({colorScheme:'light'});
}

test('filters and stars projects, preserves renamed bookmarks, and restores a project from trash', async ({page,administrator,baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const oldKey = projectKey('STORE');
  const renamed = projectKey('HUB');
  const name = 'Складская диспетчерская ' + oldKey;
  const made = await page.request.post('/api/projects',{headers,data:{key:oldKey,name,description:'График приёмки и отгрузок',type:'business'}});
  expect(made.status(),await made.text()).toBe(201);
  const {id} = await made.json() as {id:string};
  const project = '/projects/' + id;

  await page.goto('/projects');
  await page.getByLabel('Тип проекта').selectOption('business');
  await page.getByLabel('Поиск проектов').fill(oldKey);
  const filtered = page.waitForResponse(reply => {
    const url = new URL(reply.url());
    return reply.request().method() === 'GET' && url.pathname === '/api/projects' &&
      url.searchParams.get('q') === oldKey && url.searchParams.get('type') === 'business';
  });
  await page.getByRole('button',{name:'Найти',exact:true}).click();
  expect((await filtered).status()).toBe(200);
  await expect(page.getByRole('row').filter({hasText:name})).toBeVisible();
  const star = page.getByRole('row').filter({hasText:name}).getByRole('button',{name:'В избранное'});
  await star.press('Space');
  await expect(page.getByRole('row').filter({hasText:name}).getByRole('button',{name:'Убрать из избранного'})).toHaveAttribute('aria-pressed','true');
  await page.getByLabel('Только избранные').check();
  await page.getByRole('button',{name:'Найти',exact:true}).click();
  await capture(page,'catalogue');

  await page.goto(project + '/settings');
  await page.getByLabel('Ключ',{exact:true}).fill(renamed);
  await page.getByLabel('Сайт проекта').fill('https://taskcup.example.test/dispatch');
  await page.getByLabel('Исполнитель по умолчанию').selectOption('projectLead');
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'Изменения сохранены'})).toBeVisible();
  await capture(page,'details');
  await page.goto('/projects/' + oldKey + '?from=bookmark');
  await expect(page).toHaveURL(new RegExp(project + '\\?from=bookmark$'));
  await expect(page.getByRole('heading',{name})).toBeVisible();

  await page.goto(project + '/settings');
  page.once('dialog',dialog => void dialog.accept());
  await page.getByRole('button',{name:'Переместить в корзину'}).click();
  await expect(page).toHaveURL(/\/admin\/projects\/trash$/);
  const row = page.getByRole('row').filter({hasText:name});
  await expect(row).toBeVisible();
  await page.setViewportSize({width:390,height:900});
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
  await expect(row.getByText('Удалён',{exact:true})).toBeVisible();
  await expect(row.getByText('Будет удалён окончательно',{exact:true})).toBeVisible();
  await expect(row.locator('time[datetime]')).toHaveCount(2);
  await capture(page,'review-trash');
  await row.getByRole('button',{name:'Восстановить',exact:true}).click();
  await expect(row).toHaveCount(0);
  await page.goto(project);
  await expect(page.getByRole('heading',{name})).toBeVisible();
});

test('R1 project administrators edit ordinary project settings with a read-only key and category', async ({page,browser,administrator,baseURL}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const key = projectKey('SHIP');
  const category = await page.request.post('/api/projects/categories',{headers,data:{name:'Отгрузка ' + key}});
  expect(category.status(),await category.text()).toBe(201);
  const {id:categoryId} = await category.json() as {id:string};
  const made = await page.request.post('/api/projects',{headers,data:{key,name:'Платформа отгрузки',categoryId}});
  expect(made.status(),await made.text()).toBe(201);
  const {id} = await made.json() as {id:string};
  const path = '/projects/' + id;
  const operator = {name:'Пример Оператора',email:uniqueEmail('shipping-admin'),password:'Длинный-Пароль-942'};
  const invite = await page.request.post('/api/invites',{headers,data:{name:operator.name,email:operator.email}});
  expect(invite.status(),await invite.text()).toBe(201);
  const {url,userId} = await invite.json() as {url:string;userId:string};
  const context = await browser.newContext({baseURL,locale:'ru-RU'});
  try {
    const token = new URL(url).searchParams.get('token');
    const accepted = await context.request.post('/api/invites/accept',{headers,data:{token,password:operator.password}});
    expect(accepted.status(),await accepted.text()).toBe(204);
    const assigned = await page.request.post('/api' + path + '/members',{headers,data:{userId,role:'admin'}});
    expect(assigned.status(),await assigned.text()).toBe(201);
    await signIn(context.request,operator,baseURL!);
    const settings = await context.newPage();
    await settings.goto(path + '/settings');
    const keyInput = settings.getByLabel('Ключ',{exact:true});
    await expect(keyInput).toHaveValue(key);
    await expect(keyInput).toHaveAttribute('readonly','');
    const picker = settings.getByLabel('Категория',{exact:true});
    await expect(picker).toBeDisabled();
    await expect(picker).toHaveValue(categoryId);
    const description = 'Проверка комплектности перед отгрузкой';
    await settings.getByLabel('Описание',{exact:true}).fill(description);
    await settings.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
    await expect(settings.getByRole('status').filter({hasText:'Изменения сохранены'})).toBeVisible();
    const details = await context.request.get('/api' + path);
    expect(details.status(),await details.text()).toBe(200);
    expect(await details.json()).toMatchObject({key,categoryId,description});
  } finally {
    await context.close();
  }
});

// Project pickers load one page at a time; other sessions' projects can push the spec's project further.
async function chooseProject(page:Page, select:Locator, label:string) {
  const more = page.locator('.project-paginated-picker').filter({has:select}).getByRole('button',{name:'Показать ещё',exact:true});
  await expect(async () => {
    if (await select.locator('option',{hasText:label}).count()) return;
    if (await more.count() && await more.isEnabled()) await more.click();
    throw new Error('The project is not on the loaded pages yet');
  }).toPass({timeout:30_000});
  await select.selectOption({label});
}

test('creates a team project from a localized template and manages features, category and shortcuts', async ({page,administrator,baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const suffix = projectKey('OPS');
  const category = 'Управление поставками ' + suffix;
  await page.goto('/admin/projects/categories');
  await page.getByRole('button',{name:'Создать категорию',exact:true}).click();
  await expect(page.getByLabel('Название категории')).toBeFocused();
  await page.getByLabel('Название категории').fill(category);
  await page.getByLabel('Описание',{exact:true}).fill('Внутренние закупки и приёмка поставок');
  await page.getByRole('button',{name:'Создать категорию',exact:true}).click();
  await expect(page.getByRole('row').filter({hasText:category})).toBeVisible();
  await capture(page,'categories');

  const name = 'Согласование поставок ' + suffix;
  await page.goto('/projects/new');
  await page.getByLabel('Режим настроек').selectOption('team');
  await page.getByLabel('Шаблон проекта').selectOption({label:'Согласование документов'});
  await page.getByLabel('Доступ команды').selectOption('limited');
  await page.getByLabel('Название',{exact:true}).fill(name);
  await page.getByLabel('Ключ',{exact:true}).fill(suffix);
  await page.getByLabel('Категория',{exact:true}).selectOption({label:category});
  await page.getByLabel('Значок проекта').selectOption('briefcase');
  await capture(page,'create');
  await page.getByRole('button',{name:'Создать проект',exact:true}).click();
  await expect(page.getByRole('heading',{name})).toBeVisible();
  const path = new URL(page.url()).pathname;
  await expect(page.getByText(category,{exact:true})).toBeVisible();
  await page.goto(path + '/settings/features');
  await page.getByRole('switch',{name:'Отчёты',exact:true}).uncheck();
  await page.getByRole('switch',{name:'Релизы',exact:true}).uncheck();
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'Изменения сохранены'})).toBeVisible();
  await openMoreSections(page);
  await expect(projectNav(page).getByRole('link',{name:'Активность',exact:true})).toBeVisible();
  await expect(projectNav(page).getByRole('link',{name:'Релизы',exact:true})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await capture(page,'features');

  await page.goto(path + '/settings/shortcuts');
  await page.getByRole('button',{name:'Добавить ярлык',exact:true}).click();
  await expect(page.getByLabel('Название ярлыка')).toBeFocused();
  await page.getByLabel('Название ярлыка').fill('Календарь поставок');
  await page.getByLabel('Адрес ссылки').fill('https://taskcup.example.test/dispatch');
  await page.getByRole('button',{name:'Добавить ярлык',exact:true}).click();
  const shortcut = page.locator('aside.sidebar').getByRole('link',{name:'Календарь поставок'});
  await expect(shortcut).toHaveAttribute('href','https://taskcup.example.test/dispatch');
  await capture(page,'shortcuts');

  const targetKey = projectKey('TARGET');
  const target = await page.request.post('/api/projects',{headers,data:{name:'Центральный реестр ' + targetKey,key:targetKey,type:'business'}});
  expect(target.status(),await target.text()).toBe(201);
  const targetProject = await target.json() as {id:string};
  const issue = await page.request.post('/api' + path + '/issues',{headers,data:{title:'Проверить комплект документов поставщика'}});
  expect(issue.status(),await issue.text()).toBe(201);
  const sourceIssue = await issue.json() as {id:string;key:string};
  await page.goto(path + '/settings/migration');
  await chooseProject(page, page.getByLabel('Целевой проект', {exact:true}), `Центральный реестр ${targetKey} (${targetKey})`);
  await expect(page.getByRole('button',{name:'Начать перенос',exact:true})).toBeEnabled();
  page.once('dialog',dialog => void dialog.accept());
  await page.getByRole('button',{name:'Начать перенос',exact:true}).click();
  const job = page.getByRole('row').filter({hasText:`Центральный реестр ${targetKey}`});
  await expect(job.getByText('Завершён',{exact:true})).toBeVisible();
  await expect(job.getByText('1 из 1',{exact:true})).toBeVisible();
  const relocated = await page.request.get('/api/issues/' + sourceIssue.key);
  expect(relocated.status(),await relocated.text()).toBe(200);
  expect(await relocated.json()).toMatchObject({id:sourceIssue.id,projectId:targetProject.id});
  await capture(page,'migration');

  await page.goto('/admin/projects/templates');
  await page.getByRole('button',{name:'Сохранить шаблон',exact:true}).click();
  await page.getByLabel('Название шаблона').fill('Поставка по регламенту ' + suffix);
  await chooseProject(page, page.getByLabel('Исходный проект'), `${name} (${suffix})`);
  await page.getByRole('button',{name:'Сохранить шаблон',exact:true}).click();
  await expect(page.getByRole('row').filter({hasText:'Поставка по регламенту ' + suffix})).toBeVisible();
  await capture(page,'templates');

  const groupName = 'Координаторы складов ' + suffix;
  const group = await page.request.post('/api/permissions/directory/groups',{headers,data:{name:groupName}});
  expect(group.status(),await group.text()).toBe(201);
  await page.getByRole('row').filter({hasText:'Поставка по регламенту ' + suffix}).getByRole('button',{name:'Редактировать шаблон'}).click();
  await expect(page.getByLabel('Название шаблона')).toBeFocused();
  const editedName = 'Регламентная поставка ' + suffix;
  await page.getByLabel('Название шаблона').fill(editedName);
  await page.getByLabel('Кто может использовать шаблон').selectOption('restricted');
  await page.getByLabel('Кому выдать доступ',{exact:true}).selectOption('group');
  await page.getByLabel('Группа',{exact:true}).selectOption({label:groupName});
  await page.getByRole('button',{name:'Выдать доступ',exact:true}).click();
  await expect(page.getByRole('button',{name:'Отозвать доступ у ' + groupName})).toBeVisible();
  await capture(page,'template-edit');
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(page.getByRole('row').filter({hasText:editedName})).toBeVisible();
  await page.getByRole('row').filter({hasText:editedName}).getByRole('button',{name:'Редактировать шаблон'}).click();
  await expect(page.getByRole('button',{name:'Отозвать доступ у ' + groupName})).toBeVisible();


  const replicaKey = projectKey('SHARED');
  const replicaName = 'Совместный реестр ' + replicaKey;
  await page.goto('/projects/new');
  await page.getByRole('checkbox',{name:'Использовать общие настройки'}).check();
  await chooseProject(page, page.getByLabel('Исходный проект'), `Центральный реестр ${targetKey} (${targetKey})`);
  await page.getByLabel('Название',{exact:true}).fill(replicaName);
  await page.getByLabel('Ключ',{exact:true}).fill(replicaKey);
  await capture(page,'create-shared');
  await page.getByRole('button',{name:'Создать проект',exact:true}).click();
  await expect(page.getByRole('heading',{name:replicaName})).toBeVisible();
  await expect(page.locator('dl').getByText('Бизнес',{exact:true})).toBeVisible();
});

test('creates a local work type and selects it as the team project default', async ({page,administrator,baseURL}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const created = await page.request.post('/api/projects',{headers,data:{key:projectKey('WORK'),name:'Складской контроль',management:'team'}});
  expect(created.status(),await created.text()).toBe(201);
  const {id} = await created.json() as {id:string};
  await page.goto('/projects/' + id + '/settings/work-types');
  await page.getByRole('button',{name:'Добавить тип задачи',exact:true}).click();
  await expect(page.getByLabel('Название типа')).toBeFocused();
  await page.getByLabel('Название типа').fill('Инспекция поставки');
  await page.getByLabel('Описание',{exact:true}).fill('Первичный контроль документов и тары');
  await page.getByRole('button',{name:'Добавить тип задачи',exact:true}).click();
  const row = page.getByRole('row').filter({hasText:'Инспекция поставки'});
  await row.getByRole('button',{name:'Назначить по умолчанию'}).click();
  await expect(row.getByText('По умолчанию',{exact:true})).toBeVisible();
  await capture(page,'work-types');
});
