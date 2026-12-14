import {randomUUID} from 'node:crypto';
import {expect,signIn,test,uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

test('administrator configures SCIM and manages nested groups by keyboard',async ({page,administrator,baseURL,playwright})=>{
  const headers = await signIn(page.request,administrator,baseURL!);
  const tag = uniqueTag();
  const accountName = 'Синхронизация сотрудников ' + tag;
  const account = await page.request.post('/api/service-accounts',{headers,data:{name:accountName}});
  expect(account.status(),await account.text()).toBe(201);
  const {id:accountId} = await account.json() as {id:string};
  const parentName = 'Инженеры ' + tag;
  const childName = 'Дежурная смена ' + tag;
  for (const name of [parentName,childName]) {
    const group = await page.request.post('/api/permissions/directory/groups',{headers,data:{name}});
    expect(group.status(),await group.text()).toBe(201);
  }
  const sourceName = 'Провизия инженерного отдела ' + tag;

  await page.goto('/admin/directory-sync');
  await expect(page.getByRole('heading',{name:'Провизия пользователей'})).toBeVisible();
  await page.getByRole('button',{name:'Добавить источник'}).click();
  await expect(page.getByLabel('Название источника')).toBeFocused();
  await page.getByLabel('Название источника').fill(sourceName);
  await page.getByRole('searchbox',{name:/Поиск.*Сервисная учётка/}).fill(accountName);
  await page.getByLabel('Сервисная учётка',{exact:true}).selectOption({label:accountName});
  await page.getByRole('checkbox',{name:'Источник включён'}).check();
  const configReport = await captureScreen(page,'directory-sync','scim-settings');
  for (const findings of Object.values(configReport)) expect(findings.truncated).toEqual([]);
  await page.getByRole('button',{name:'Сохранить'}).click();
  await expect(page.getByText(sourceName,{exact:true})).toBeVisible();
  await expect(page.getByText('/api/scim/v2',{exact:true})).toBeVisible();
  const sourcesReport = await captureScreen(page,'directory-sync','sources');
  for (const findings of Object.values(sourcesReport)) expect(findings.truncated).toEqual([]);

  await page.getByRole('link',{name:'Вложенные группы'}).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('searchbox',{name:/Поиск.*Родительская группа/}).fill(parentName);
  await page.getByLabel('Родительская группа',{exact:true}).selectOption({label:parentName});
  await expect(page.getByText('Вложенных групп пока нет')).toBeVisible();
  await page.getByRole('searchbox',{name:/Поиск.*Дочерняя группа/}).fill(childName);
  await page.getByLabel('Дочерняя группа',{exact:true}).selectOption({label:childName});
  const add = page.getByRole('button',{name:'Добавить в группу'});
  await add.focus();
  await page.keyboard.press('Enter');
  const remove = page.getByRole('button',{name:'Удалить вложенность для «'+childName+'»'});
  await expect(remove).toBeVisible();
  const groupsReport = await captureScreen(page,'directory-sync','nested-groups');
  for (const findings of Object.values(groupsReport)) expect(findings.truncated).toEqual([]);
  await remove.click();
  await expect(page.getByText('Вложенных групп пока нет')).toBeVisible();

  await page.goto('/admin/service-accounts');
  await page.getByRole('searchbox',{name:'Поиск по названию'}).fill(accountName);
  const accountRow = page.getByRole('row').filter({hasText:accountName});
  await accountRow.getByRole('button',{name:'API-токены'}).click();
  await page.getByRole('button',{name:'Создать токен'}).click();
  await page.getByLabel('Название',{exact:true}).fill('Токен провизии ' + tag);
  await page.getByRole('checkbox',{name:'Провизия пользователей (SCIM)'}).check();
  await expect(page.getByRole('checkbox',{name:'Чтение',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Выпустить токен'}).click();
  const issued = page.getByLabel('Секрет токена');
  await expect(issued).toHaveValue(/^trk_/);
  const stored = await page.request.get('/api/admin/tokens?ownerId='+accountId);
  expect(stored.ok(),await stored.text()).toBeTruthy();
  const body = await stored.json() as {items:{scopes:string[]}[]};
  expect(body.items[0]?.scopes).toEqual(['directory:provision']);

  const displayName = 'Сотрудники из каталога ' + tag;
  const scim = await playwright.request.newContext({baseURL});
  let managed: {id:string};
  try {
    const provisioned = await scim.post('/api/scim/v2/Groups',{
      headers:{authorization:'Bearer '+await issued.inputValue(),'content-type':'application/scim+json'},
      data:{schemas:['urn:ietf:params:scim:schemas:core:2.0:Group'],displayName},
    });
    expect(provisioned.status(),await provisioned.text()).toBe(201);
    managed = await provisioned.json() as {id:string};
  } finally {
    await scim.dispose();
  }
  const detail = await page.request.get('/api/permissions/directory/groups/'+managed.id);
  expect(detail.ok(),await detail.text()).toBeTruthy();
  expect(await detail.json()).toMatchObject({id:managed.id,managed:true});

  await page.goto('/admin/permissions/directory');
  await page.getByRole('button',{name:displayName,exact:true}).click();
  await expect(page.getByText('Состав этой группы изменяется во внешнем каталоге.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Удалить',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Добавить',exact:true})).toHaveCount(0);
  await expect(page.getByRole('checkbox',{name:'Даёт доступ к Taskcup'})).toBeEnabled();
  const managedReport = await captureScreen(page,'directory-sync','managed-group');
  for (const findings of Object.values(managedReport)) expect(findings.truncated).toEqual([]);
});

test('LDAP, Google and Crowd settings preserve a write-only credential and show run history',async ({page,administrator,baseURL})=>{
  const headers = await signIn(page.request,administrator,baseURL!);
  const sourceName = 'Каталог сотрудников ' + uniqueTag();
  const password = 'Это тестовый пароль LDAP';
  await page.goto('/admin/directory-sync');
  await page.getByRole('button',{name:'Добавить источник'}).click();
  await page.getByLabel('Тип каталога').selectOption('ldap');
  await page.getByLabel('Название источника').fill(sourceName);
  await page.getByLabel('Адрес LDAPS').fill('ldaps://directory-fixture.example.test');
  await page.getByLabel('DN сервисной записи').fill('cn=reader,dc=example,dc=test');
  await page.getByLabel('Базовый DN каталога').fill('dc=example,dc=test');
  await page.getByLabel('Режим доступа').selectOption('local-groups');
  await page.getByText('Вход Windows',{exact:true}).click();
  await page.getByLabel('Область Kerberos').fill('EXAMPLE.TEST');
  await page.getByLabel('Дополнительный домен входа UPN').fill('example.test');
  const ldapReport = await captureScreen(page,'directory-sync','ldap-settings');
  for (const findings of Object.values(ldapReport)) expect(findings.truncated).toEqual([]);
  await page.getByLabel('Пароль подключения').fill(password);
  await page.getByRole('button',{name:'Сохранить'}).click();
  const source = page.getByRole('listitem').filter({hasText:sourceName});
  await expect(source).toContainText('Отключён');
  await expect(source.getByRole('button',{name:'Запустить синхронизацию'})).toBeDisabled();
  await source.getByRole('button',{name:'Настроить источник'}).click();
  await expect(page.getByLabel('Пароль подключения')).toHaveValue('');
  await expect(page.getByText('Секрет сохранён. Заполните поле, чтобы заменить его.')).toBeVisible();
  await page.getByRole('button',{name:'Отмена'}).click();
  await source.getByRole('button',{name:'История запусков'}).click();
  await expect(page.getByText('Запусков пока нет')).toBeVisible();
  const historyReport = await captureScreen(page,'directory-sync','run-history');
  for (const findings of Object.values(historyReport)) expect(findings.truncated).toEqual([]);

  await page.getByRole('button',{name:'Добавить источник'}).click();
  await page.getByLabel('Тип каталога').selectOption('google');
  await expect(page.getByLabel('Почта администратора Workspace')).toBeVisible();
  await expect(page.getByLabel('Закрытый ключ сервисной учётки')).toHaveValue('');
  const googleReport = await captureScreen(page,'directory-sync','google-settings');
  for (const findings of Object.values(googleReport)) expect(findings.truncated).toEqual([]);
  await page.getByLabel('Тип каталога').selectOption('crowd');
  await expect(page.getByLabel('Название приложения Crowd')).toBeVisible();
  await expect(page.getByLabel('Пароль подключения')).toHaveValue('');
  const crowdReport = await captureScreen(page,'directory-sync','crowd-settings');
  for (const findings of Object.values(crowdReport)) expect(findings.truncated).toEqual([]);

  await page.getByRole('button',{name:'Отмена'}).click();
  await source.getByRole('button',{name:'Удалить «'+sourceName+'»?'}).click();
  const deleteReport = await captureScreen(page,'directory-sync','delete-source');
  for (const findings of Object.values(deleteReport)) expect(findings.truncated).toEqual([]);
  await page.getByRole('button',{name:'Удалить источник'}).click();
  await expect(source).toHaveCount(0);

  const profile = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}});
  expect(profile.status(),await profile.text()).toBe(200);
  await page.goto('/admin/directory-sync');
  await expect(page.getByRole('heading',{name:'User provisioning'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Add source'})).toBeVisible();
});


test('login lists the configured Windows and Crowd single sign-on routes',async ({page})=>{
  const windows = randomUUID();
  const crowd = randomUUID();
  await page.route('**/api/directory-sync/sign-in',route=>route.fulfill({json:{items:[
    {id:windows,name:'Сеть офиса',provider:'kerberos'},
    {id:crowd,name:'Каталог подрядчиков',provider:'crowd'},
  ]}}));
  await page.goto('/login');
  const integrated = page.getByRole('link',{name:'Войти через Windows · Сеть офиса'});
  await expect(integrated).toHaveAttribute('href','/api/directory-sync/windows/'+windows);
  await expect(page.getByRole('link',{name:'Войти через Crowd · Каталог подрядчиков'}))
    .toHaveAttribute('href','/api/directory-sync/crowd/'+crowd);
  await integrated.focus();
  await expect(integrated).toBeFocused();
  const report = await captureScreen(page,'directory-sync','directory-sign-in');
  for (const findings of Object.values(report)) expect(findings.truncated).toEqual([]);
});

test('LDAP write mode queues edits and displays the write result in run history',async ({page,administrator,baseURL})=>{
  const headers = await signIn(page.request,administrator,baseURL!);
  const name = 'Каталог с записью ' + uniqueTag();
  const source = await page.request.post('/api/directory-sync/sources',{headers,data:{
    name,provider:'ldap',enabled:true,secret:'Тестовое подключение',
    config:{url:'ldaps://webhook-receiver:636',bindDn:'cn=operator,dc=example,dc=test',baseDn:'dc=example,dc=test',mode:'read-write'},
  }});
  expect(source.status(),await source.text()).toBe(201);
  const {id:sourceId} = await source.json() as {id:string};
  const edited = {id:randomUUID(),name:'Пример Сотрудника Каталога',email:'directory-member@example.test',active:true};
  await page.route('**/api/directory-sync/sources/'+sourceId+'/resources/users?*',route=>
    route.fulfill({json:{items:[edited],nextCursor:null}}));
  const timestamp = new Date().toISOString();
  const run = {id:randomUUID(),sourceId,kind:'ldap-write',status:'succeeded',
    requestedAt:timestamp,startedAt:timestamp,finishedAt:timestamp,created:0,updated:1,deactivated:0,conflicts:0,reason:null};
  const changes:unknown[] = [];
  await page.route('**/api/directory-sync/sources/'+sourceId+'/ldap-write',async route=>{
    changes.push(route.request().postDataJSON());
    await route.fulfill({status:202,json:run});
  });
  await page.route('**/api/directory-sync/sources/'+sourceId+'/runs?*',route=>
    route.fulfill({json:{items:[run],nextCursor:null}}));

  await page.goto('/admin/directory-sync');
  const row = page.getByRole('listitem').filter({hasText:name});
  await row.getByRole('button',{name:'Изменить записи LDAP'}).click();
  await page.getByLabel('Запись каталога',{exact:true}).selectOption({label:edited.name});
  await page.getByLabel('Отображаемое имя').fill('Новое Имя Сотрудника Каталога');
  await page.getByRole('button',{name:'Отправить изменения в LDAP'}).click();
  await expect.poll(()=>changes.at(-1)).toEqual({operation:'user-update',id:edited.id,name:'Новое Имя Сотрудника Каталога'});
  await expect(page.getByText('Запись в LDAP поставлена в очередь.')).toBeVisible();
  await expect(page.getByText('Запись в LDAP',{exact:true})).toBeVisible();
  await expect(page.getByText('Создано 0 · обновлено 1 · деактивировано 0')).toBeVisible();
  await expect(page.getByRole('region',{name:/Записи LDAP · /})).toHaveCount(1);
  const report = await captureScreen(page,'directory-sync','ldap-write');
  for (const findings of Object.values(report)) expect(findings.truncated).toEqual([]);

  await page.locator('summary').filter({hasText:'Сбросить пароль в LDAP'}).click();
  const passwordField = page.getByLabel('Новый пароль в LDAP');
  const password = 'Новый-тестовый-пароль-18';
  await passwordField.fill(password);
  await page.locator('details[open] form').getByRole('button',{name:'Сбросить пароль в LDAP',exact:true}).click();
  await expect.poll(()=>changes.at(-1)).toEqual({operation:'password-reset',id:edited.id,password});
  await expect(passwordField).toHaveValue('');

  await page.getByRole('button',{name:'Создать пользователя LDAP'}).click();
  await page.getByLabel('Отображаемое имя').fill('Георгий');
  await page.getByLabel('Фамилия').fill('Антонов');
  await page.getByLabel('Имя для входа').fill('gantonov');
  await page.getByLabel('Электронная почта').fill('georgy@example.test');
  const createUserReport = await captureScreen(page,'directory-sync','ldap-create-user');
  for (const findings of Object.values(createUserReport)) expect(findings.truncated).toEqual([]);
  await page.getByRole('button',{name:'Отправить изменения в LDAP'}).click();
  await expect.poll(()=>changes.at(-1)).toEqual({
    operation:'user-create',name:'Георгий',surname:'Антонов',username:'gantonov',email:'georgy@example.test',
  });

  await page.getByLabel('Тип записи').selectOption('groups');
  await page.getByRole('button',{name:'Создать группу LDAP'}).click();
  await page.getByLabel('Название группы',{exact:true}).fill('Операторы');
  await page.getByLabel('Участник группы',{exact:true}).selectOption({label:edited.name});
  const createGroupReport = await captureScreen(page,'directory-sync','ldap-create-group');
  for (const findings of Object.values(createGroupReport)) expect(findings.truncated).toEqual([]);
  await page.getByRole('button',{name:'Отправить изменения в LDAP'}).click();
  await expect.poll(()=>changes.at(-1)).toEqual({
    operation:'group-create',name:'Операторы',initialMember:{id:edited.id,type:'User'},
  });
});

test('administrator reviews and resolves directory conflicts from run history by keyboard',async ({page,administrator,baseURL})=>{
  const headers = await signIn(page.request,administrator,baseURL!);
  const name = 'Каталог с конфликтами ' + uniqueTag();
  const source = await page.request.post('/api/directory-sync/sources',{headers,data:{
    name,provider:'crowd',enabled:false,config:{url:'https://directory-fixture.example.test',application:'taskcup',nested:true},
  }});
  expect(source.status(),await source.text()).toBe(201);
  const {id:sourceId} = await source.json() as {id:string};
  const base = '**/api/directory-sync/sources/'+sourceId;
  const timestamp = new Date().toISOString();
  const run = {id:randomUUID(),sourceId,kind:'sync',status:'succeeded',
    requestedAt:timestamp,startedAt:timestamp,finishedAt:timestamp,created:24,updated:16,deactivated:2,conflicts:2,reason:null};
  const user = {id:randomUUID(),kind:'user',label:'ekaterina.sergeeva@example.test',
    candidate:{id:randomUUID(),name:'Пример Сотрудника Каталога'},resolution:null as string|null,actionable:true};
  const group = {id:randomUUID(),kind:'group',label:'Бухгалтерия и финансовая отчётность',
    candidate:{id:randomUUID(),name:'Бухгалтерия и финансовая отчётность'},resolution:null as string|null,actionable:true};
  const decisions:unknown[] = [];
  await page.route(base+'/runs?*',route=>route.fulfill({json:{items:[run],nextCursor:null}}));
  await page.route(base+'/runs/'+run.id+'/conflicts?*',route=>route.fulfill({json:{items:[user,group],nextCursor:null}}));
  for (const item of [user,group]) await page.route(base+'/conflicts/'+item.id,route=>{
    const decision = route.request().postDataJSON() as {resolution:string};
    decisions.push(decision);
    item.resolution = decision.resolution;
    return route.fulfill({json:item});
  });

  await page.goto('/admin/directory-sync');
  await page.getByRole('listitem').filter({hasText:name}).getByRole('button',{name:'История запусков'}).click();
  const show = page.getByRole('button',{name:'Конфликты · 2'});
  await show.focus();
  await page.keyboard.press('Enter');
  const report = page.getByRole('region',{name:'Конфликты синхронизации'});
  const heading = report.getByRole('heading',{name:'Конфликты синхронизации'});
  await expect(heading).toBeFocused();
  await expect(report.getByText(user.label)).toBeVisible();
  const findings = await captureScreen(page,'directory-sync-conflicts','review');
  for (const size of Object.values(findings)) expect(size.truncated).toEqual([]);

  const link = report.getByRole('listitem').filter({hasText:user.label}).getByRole('button',{name:'Связать'});
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(report.getByText('Связать при следующей синхронизации')).toBeVisible();
  const skip = report.getByRole('listitem').filter({hasText:group.label}).getByRole('button',{name:'Пропустить'});
  await skip.focus();
  await page.keyboard.press('Enter');
  await expect(report.getByText('Пропускать')).toBeVisible();
  expect(decisions).toEqual([{resolution:'link',candidateId:user.candidate.id},{resolution:'skip'}]);
  await report.getByRole('button',{name:'Закрыть'}).click();
  await expect(show).toBeFocused();
});
