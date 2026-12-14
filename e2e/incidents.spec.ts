import {createHmac,randomUUID} from 'node:crypto';
import type {Page} from '@playwright/test';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale:'ru-RU',trace:'off'});

async function capture(page:Page,screen:string) {
  const findings=await captureScreen(page,'incidents',screen);
  for (const finding of Object.values(findings)) {
    expect.soft(finding.truncated,screen+' clips text').toEqual([]);
    expect.soft(finding.nativeControls,screen+' uses a native control forbidden by the project').toEqual([]);
  }
}

test('project settings let an administrator set up, update and remove incident connections',async ({page,baseURL,administrator})=>{
  test.setTimeout(120_000);
  let pageErrors=0;
  page.on('pageerror',()=>pageErrors++);
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const project=await page.request.post('/api/projects',{headers,data:{key:projectKey('IR'),name:'Дежурство склада'}});
  expect(project.status()).toBe(201);
  const {id}=await project.json() as {id:string};
  const api='/api/projects/'+id;
  const settings='/projects/'+id+'/settings/incidents';

  await page.goto(settings);
  await expect(page.getByRole('heading',{name:'Инциденты из мониторинга',exact:true})).toBeVisible();
  await expect(page.getByLabel('Настройки проекта').getByRole('link',{name:'Мониторинг',exact:true})).toHaveAttribute('aria-current','page');
  await expect(page.getByText('Источники не подключены',{exact:true})).toBeVisible();
  await capture(page,'empty-settings');

  const accountName='Дежурный бот '+randomUUID().slice(0,8);
  const account=await page.request.post('/api/service-accounts',{headers,data:{name:accountName}});
  expect(account.status()).toBe(201);
  const bot=await account.json() as {id:string};
  expect((await page.request.post(api+'/members',{headers,data:{userId:bot.id,role:'member'}})).status()).toBe(201);
  const options=await page.request.get(api+'/issue-options');
  expect(options.status()).toBe(200);
  const {types,statuses}=await options.json() as {
    types:{id:string;subtask:boolean;epic:boolean}[];
    statuses:{id:string;category:string}[];
  };
  const typeId=types.find(type=>!type.subtask&&!type.epic)!.id;
  const statusId=statuses.find(status=>status.category==='done')!.id;
  const title='Аварийные оповещения склада';
  const secret='test-signing-'+randomUUID();
  const add=page.getByRole('button',{name:'Подключить источник',exact:true});
  await add.focus();
  await page.keyboard.press('Enter');
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByLabel('Название подключения',{exact:true})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(add).toBeFocused();
  await add.click();
  await dialog.getByLabel('Название подключения',{exact:true}).fill(title);
  await dialog.getByLabel('Источник',{exact:true}).selectOption('pagerduty');
  await dialog.getByLabel('Сервисная учётная запись',{exact:true}).selectOption(bot.id);
  await dialog.getByLabel('Тип создаваемой задачи',{exact:true}).selectOption(typeId);
  await dialog.getByLabel('При разрешении инцидента',{exact:true}).selectOption(statusId);
  await capture(page,'connection-editor');
  await dialog.getByLabel('Секрет подписи',{exact:true}).fill(secret);
  const created=page.waitForResponse(reply=>reply.url().endsWith('/incidents/connections')&&reply.request().method()==='POST');
  await dialog.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  const result=await created;
  expect(result.status()).toBe(201);
  const connection=await result.json() as {id:string;version:number};
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible();
  await expect(page.getByText(secret,{exact:true})).toHaveCount(0);
  await capture(page,'connections');

  const setup=page.getByRole('button',{name:'Настроить доставку «'+title+'»',exact:true});
  await setup.click();
  const hook='/api/incidents/hooks/'+connection.id;
  await expect(dialog.getByLabel('Адрес вебхука',{exact:true})).toHaveValue(baseURL+hook);
  await expect(dialog.getByText(/incident\.triggered/)).toBeVisible();
  await capture(page,'provider-setup');
  await dialog.getByRole('button',{name:'Копировать',exact:true}).click();
  await expect(dialog.getByRole('status')).toContainText(/Скопировано|Адрес выделен/);
  await page.keyboard.press('Escape');
  await expect(setup).toBeFocused();

  const edit=page.getByRole('button',{name:'Изменить подключение «'+title+'»',exact:true});
  const target=api+'/incidents/connections/'+connection.id;
  await edit.click();
  const selectedType=dialog.getByLabel('Тип создаваемой задачи',{exact:true});
  await expect(selectedType).toBeEnabled();
  await expect(selectedType).toHaveValue(typeId);
  await expect(dialog.getByLabel('При разрешении инцидента',{exact:true})).toHaveValue(statusId);
  await expect(dialog.getByLabel('Новый секрет подписи',{exact:true})).toHaveValue('');
  const newSecret='rotated-signing-'+randomUUID();
  await dialog.getByLabel('Новый секрет подписи',{exact:true}).fill(newSecret);
  const rotated=page.waitForResponse(reply=>reply.url().endsWith(target)&&reply.request().method()==='PATCH',{timeout:10_000});
  await dialog.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  const changed=await rotated;
  expect(changed.status()).toBe(200);
  const {version}=await changed.json() as {version:number};
  await expect(dialog).toHaveCount(0);

  const incidentUrl='https://alerts.example.test/incidents/Q1XACE8V4M7MPH';
  const incidentTitle='Очередь отгрузки превысила допустимую задержку';
  const body=JSON.stringify({event:{
    id:'01CH754SM0G3H5GR1X0FFHV53B',event_type:'incident.triggered',resource_type:'incident',
    occurred_at:new Date().toISOString(),data:{id:'Q1XACE8V4M7MPH',type:'incident',title:incidentTitle,html_url:incidentUrl},
  }});
  function incoming(key:string) {
    return page.request.post(hook,{headers:{
      'content-type':'application/json','x-pagerduty-signature':'v1='+createHmac('sha256',key).update(body).digest('hex'),
    },data:body});
  }
  expect((await incoming(secret)).status()).toBe(401);
  expect((await incoming(newSecret)).status()).toBe(202);
  let issueKey:string|undefined;
  await expect.poll(async ()=>{
    const res=await page.request.get(api+'/issues');
    expect(res.status()).toBe(200);
    const list=await res.json() as {items:{key:string;title:string}[]};
    issueKey=list.items.find(issue=>issue.title===incidentTitle)?.key;
    return issueKey;
  }).toBeDefined();
  await page.goto('/browse/'+issueKey);
  await expect(page.getByRole('heading',{name:incidentTitle,exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'PagerDuty',exact:true})).toHaveAttribute('href',incidentUrl);

  await page.goto(settings);
  await edit.click();
  expect((await page.request.patch(target,{headers,data:{version,enabled:false}})).status()).toBe(200);
  await dialog.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(dialog.getByRole('alert')).toHaveText('Подключение изменилось. Обновите список и откройте его снова.');
  await expect(dialog.getByRole('button',{name:'Обновить список',exact:true})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Отключено',{exact:true})).toBeVisible();

  const remove=page.getByRole('button',{name:'Удалить подключение «'+title+'»',exact:true});
  await remove.click();
  await expect(dialog.getByRole('button',{name:'Отмена',exact:true})).toBeFocused();
  await capture(page,'remove-connection');
  await dialog.getByRole('button',{name:'Удалить подключение',exact:true}).click();
  await expect(page.getByText('Источники не подключены',{exact:true})).toBeVisible();

  const relayName='Доступность склада';
  expect((await page.request.post(api+'/incidents/connections',{headers,data:{
    name:relayName,provider:'datadog',actorId:bot.id,typeId,
    signingSecret:'relay-signing-'+randomUUID(),
  }})).status()).toBe(201);
  await page.reload();
  await page.getByRole('button',{name:'Настроить доставку «'+relayName+'»',exact:true}).click();
  await dialog.getByText('Запуск шлюза подписи',{exact:true}).click();
  await expect(dialog.getByText('INCIDENT_RELAY_PROVIDER_TOKEN',{exact:true})).toBeVisible();
  await dialog.getByText('Шаблон тела вебхука',{exact:true}).click();
  await expect(dialog.getByText(/\$ALERT_CYCLE_KEY/)).toBeVisible();
  await capture(page,'relay-setup');
  await page.keyboard.press('Escape');

  try {
    expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}})).status()).toBe(200);
    await page.reload();
    await expect(page.getByRole('heading',{name:'Incidents from monitoring',exact:true})).toBeVisible();
  } finally {
    await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  }
  expect(pageErrors).toBe(0);
});

test('Sentry status synchronization and Zoom meetings fit the settings and issue card',{tag:'@fixture:incidents-fixture'},async ({page,baseURL,administrator})=>{
  test.setTimeout(120_000);
  expect(process.env.PLAYWRIGHT_INCIDENTS_FIXTURE).toBe('1');
  const pageErrors: string[]=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const key=projectKey('ZOM');
  const project=await page.request.post('/api/projects',{headers,data:{key,name:'Разборы службы доставки'}});
  expect(project.status()).toBe(201);
  const {id}=await project.json() as {id:string};
  const api='/api/projects/'+id;
  await page.goto('/projects/'+id+'/settings/incidents');
  await page.getByRole('button',{name:'Подключить источник',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByText('Синхронизировать статусы, исполнителей и комментарии',{exact:true}).click();
  await dialog.getByText('Создавать задачи автоматически',{exact:true}).click();
  await dialog.getByLabel('Проекты Sentry',{exact:true}).fill('warehouse, dispatch');
  await dialog.getByLabel('Уровни событий',{exact:true}).selectOption(['error','fatal']);
  await expect(dialog.getByLabel('Идентификатор организации в Sentry',{exact:true})).toBeVisible();
  await expect(dialog.getByLabel('Адрес Sentry',{exact:true})).toHaveValue('https://sentry.io');
  await capture(page,'sentry-status');
  await page.keyboard.press('Escape');
  const bot=await page.request.post('/api/service-accounts',{headers,data:{name:'Интеграция Sentry '+randomUUID().slice(0,8)}});
  expect(bot.status()).toBe(201);
  const service=await bot.json() as {id:string};
  expect((await page.request.post(api+'/members',{headers,data:{userId:service.id,role:'member'}})).status()).toBe(201);
  const options=await page.request.get(api+'/issue-options');
  expect(options.status()).toBe(200);
  const {types,statuses}=await options.json() as {types:{id:string;isDefault:boolean}[];statuses:{id:string;category:string}[]};
  expect((await page.request.post(api+'/incidents/connections',{headers,data:{
    name:'Ошибки логистики',provider:'sentry',actorId:service.id,typeId:types.find(type=>type.isDefault)!.id,
    signingSecret:'test-signing-'+randomUUID(),resolvedStatusId:statuses.find(status=>status.category==='done')!.id,
    reopenedStatusId:statuses.find(status=>status.category==='todo')!.id,
    sentrySync:{baseUrl:'https://sentry.example.test',organization:'warehouse',apiToken:'test-token-'+randomUUID()},
  }})).status()).toBe(201);

  const zoomNav=page.getByRole('link',{name:'Встречи Zoom',exact:true});
  await zoomNav.click();
  await expect(page.getByRole('heading',{name:'Настройка встреч Zoom',exact:true})).toBeVisible();
  const select=(name:string)=>page.getByLabel(name,{exact:true});
  await select('Организатор встреч').selectOption('user');
  await expect(select('Адрес возврата из Zoom')).toHaveValue(baseURL+'/api/incidents/zoom/oauth/callback');
  await capture(page,'zoom-user-settings');
  await select('Организатор встреч').selectOption('account');
  const accountId=randomUUID();
  await select('Идентификатор аккаунта Zoom').fill(accountId);
  await select('Идентификатор приложения').fill('client-'+accountId);
  await select('Почта или идентификатор организатора').fill('host@example.test');
  await capture(page,'zoom-settings');
  await select('Секрет приложения').fill('test-zoom-secret-'+accountId);
  const saving=page.waitForResponse(result=>result.url().endsWith('/incidents/zoom') && result.request().method()==='PUT');
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  expect((await saving).status()).toBe(200);
  await expect(select('Секрет приложения')).toHaveValue('');

  const created=await page.request.post(api+'/issues',{headers,data:{title:'Подготовить разбор работы курьеров'}});
  expect(created.status()).toBe(201);
  await page.goto('/browse/'+key+'-1');
  const panel=page.getByRole('region',{name:'Встреча Zoom',exact:true});
  const schedule=panel.getByRole('button',{name:'Запланировать встречу',exact:true});
  await page.getByRole('region',{name:'Sentry',exact:true}).getByRole('button',{name:'Связать с ошибкой Sentry',exact:true}).click();
  await expect(dialog.getByLabel('Подключение Sentry',{exact:true})).toBeFocused();
  await dialog.getByLabel('Числовой идентификатор ошибки Sentry',{exact:true}).fill('1117540176');
  await capture(page,'sentry-link');
  const link=page.waitForResponse(reply=>reply.request().method()==='POST'&&reply.url().endsWith('/incidents/sentry'));
  await dialog.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  expect((await link).status()).toBe(204);
  await expect(panel.getByText('Для этой задачи пока нет встречи.',{exact:true})).toBeVisible();
  await capture(page,'zoom-issue');
  await schedule.click();
  const topic=dialog.getByLabel('Тема встречи',{exact:true});
  await expect(topic).toBeFocused();
  const subject='Разбор задержек курьеров';
  await topic.fill(subject);
  await capture(page,'zoom-schedule');
  await page.keyboard.press('Escape');
  await expect(schedule).toBeFocused();
  await page.keyboard.press('Enter');
  await topic.fill(subject);
  await dialog.getByRole('button',{name:'Запланировать встречу',exact:true}).click();
  await expect(panel.getByText('Запланирована',{exact:true})).toBeVisible();
  const join=panel.getByRole('link',{name:'Присоединиться в Zoom',exact:true});
  await expect(join).toHaveAttribute('href',/^https:\/\/us02web\.zoom\.us\/j\/\d+$/);
  await capture(page,'zoom-scheduled');
  await panel.getByRole('button',{name:'Перенести встречу',exact:true}).click();
  await expect(dialog.getByText(subject,{exact:true})).toBeVisible();
  await expect(dialog.getByLabel('Дата',{exact:true})).toBeFocused();
  await capture(page,'zoom-reschedule');
  await page.keyboard.press('Escape');
  await panel.getByRole('button',{name:'Отменить встречу',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Отмена',exact:true})).toBeFocused();
  await capture(page,'zoom-cancel');
  await dialog.getByRole('button',{name:'Отменить встречу',exact:true}).click();
  await expect(panel.getByText('Отменена',{exact:true})).toBeVisible();
  await expect(join).toHaveCount(0);
  await schedule.click();
  await topic.fill('Приёмка на терминале');
  await dialog.getByRole('button',{name:'Запланировать встречу',exact:true}).click();
  await expect(panel.getByText('Запланирована',{exact:true})).toBeVisible();
  await expect(panel.getByText('Отменена',{exact:true})).toBeVisible();
  await capture(page,'zoom-meetings');
  expect(pageErrors).toEqual([]);
});
