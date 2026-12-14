import {expect, projectKey, signIn} from './fixtures';
import {pwaTest as offlineTest} from './pwa-loopback';
import {captureScreen} from './screen-audit';

offlineTest('cold offline shell queues the creation form and submits it on reconnection; logout clears snapshots', async ({
  page, context, administrator, baseURL,
}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const projectResult = await page.request.post('/api/projects',{headers,data:{key:projectKey('MOB'),name:'Курьерские маршруты'}});
  expect(projectResult.status()).toBe(201);
  const {id:projectId} = await projectResult.json();
  const fieldLabel = 'Номер маршрута у перевозчика';
  const fieldResult = await page.request.post('/api/projects/'+projectId+'/custom-fields',{
    headers,data:{name:fieldLabel,kind:'text'},
  });
  expect(fieldResult.status(),await fieldResult.text()).toBe(201);
  const {id:customFieldId} = await fieldResult.json();
  const levelResult = await page.request.post('/api/projects/'+projectId+'/permission-levels',{
    headers,data:{name:'Служебное согласование',principals:['role:admin']},
  });
  expect(levelResult.status()).toBe(201);
  const {id:securityLevelId} = await levelResult.json();
  async function create(title:string, restricted = false) {
    const result = await page.request.post('/api/projects/'+projectId+'/issues',{
      headers,data:{title,description:'Проверить маршруты утренней доставки.',...(restricted && {securityLevelId})},
    });
    expect(result.status()).toBe(201);
    return await result.json() as {id:string;key:string;title:string};
  }
  const regular = await create('Перенести отправку по западному маршруту');
  const hidden = await create('Закрытые документы подрядчика',true);
  const {types, priorities} = await (await page.request.get('/api/projects/'+projectId+'/issue-options',{headers})).json();
  const typeId = types.find((type:{name:string}) => type.name==='Баг').id as string;
  const priorityId = priorities[0].id as string;
  await page.goto('/offline.html');
  await expect(page.getByRole('heading',{name:'Работа без сети'})).toBeVisible();
  const enable = page.getByRole('button',{name:'Включить для этого устройства'});
  await expect(enable).toBeEnabled();
  await enable.click();
  await expect(page.getByRole('heading',{name:'Недавние задачи'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Новый черновик'})).toBeEnabled({timeout:25_000});
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null,undefined,{timeout:10_000});
  const manifest = await page.request.get('/manifest.webmanifest');
  expect((await manifest.json()).display).toBe('standalone');
  await page.goto('/browse/'+regular.key);
  await expect(page.getByRole('heading',{name:regular.title})).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('taskcup.offline.v1'))).toContain(regular.title);
  const validation = page.waitForResponse(response => response.url().includes('/pwa/offline-lease?issues='+hidden.id));
  await page.goto('/browse/'+hidden.key);
  await expect(page.getByRole('heading',{name:hidden.title})).toBeVisible();
  await validation;
  const cached = await page.evaluate(async () => {
    const name = (await caches.keys()).find(key=>key.startsWith('taskcup-offline-'));
    return name ? (await (await caches.open(name)).keys()).map(request=>new URL(request.url).pathname) : [];
  });
  expect(cached).toContain('/offline.html');
  expect(cached.some(path=>path.startsWith('/api/') || path.startsWith('/browse/'))).toBe(false);
  await context.setOffline(true);
  await page.goto('/browse/'+regular.key);
  await expect(page.getByRole('status').filter({hasText:'Нет подключения'})).toBeVisible();
  await page.getByRole('link',{name:regular.key+' '+regular.title}).click();
  await expect(page.getByText('Проверить маршруты утренней доставки.')).toBeVisible();
  await expect(page.getByText(hidden.title)).toHaveCount(0);
  await page.getByRole('button',{name:'Новый черновик'}).click();
  const dialog = page.getByRole('dialog',{name:'Создать задачу'});
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Проект',{exact:true}).selectOption(projectId);
  await dialog.getByLabel('Тип',{exact:true}).selectOption(typeId);
  const title = 'Подготовить запасной маршрут';
  await dialog.getByRole('textbox',{name:'Заголовок',exact:true}).fill(title);
  await dialog.getByRole('textbox',{name:'Описание',exact:true}).fill('Забрать возвраты из пункта на Садовой.');
  await dialog.getByRole('textbox',{name:'Метки',exact:true}).fill('последняя миля, возврат');
  await dialog.getByRole('textbox',{name:'Срок',exact:true}).fill('25.12.2027');
  await dialog.getByLabel('Приоритет',{exact:true}).selectOption(priorityId);
  await dialog.locator('[name=storyPoints]').fill('2.5');
  await dialog.getByRole('textbox',{name:fieldLabel,exact:true}).fill('MOB-САД-2027');
  await captureScreen(page,'offline','cold-create',undefined,async () => {
    await dialog.getByLabel('Проект',{exact:true}).focus();
    await dialog.locator('.issue-dialog-content').evaluate(node=>{node.scrollTop=0;});
  },'ru',{fullPage:false});
  await dialog.getByRole('button',{name:'Поставить в очередь'}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Задача будет создана после подключения.'})).toBeVisible();
  await dialog.getByRole('button',{name:'Закрыть',exact:true}).last().click();
  await expect(page.getByRole('button',{name:'Новый черновик'})).toBeFocused();
  await expect(page.getByText(title,{exact:true})).toBeVisible();
  const submitted = page.waitForResponse(response => response.url().endsWith('/api/pwa/projects/'+projectId+'/drafts') &&
    response.request().method()==='POST');
  await context.setOffline(false);
  const sent = await submitted;
  expect(sent.status(),await sent.text()).toBe(201);
  const created = await sent.json();
  expect(created).toMatchObject({title,typeId,priorityId,dueDate:'2027-12-25',
    description:'Забрать возвраты из пункта на Садовой.',labels:['последняя миля','возврат'],
    extensions:{storyPoints:2.5,customFields:{[customFieldId]:{
      type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'MOB-САД-2027'}]}],
    }}}});
  await expect(page.getByText(title,{exact:true})).toHaveCount(0);

  const stale = await page.evaluate(() => localStorage.getItem('taskcup.offline.v1'));
  expect(stale).toContain(regular.title);
  await page.goto('/browse/'+created.key);
  await page.locator('.user-menu summary').click();
  await page.getByRole('button',{name:'Выйти',exact:true}).click();
  await page.waitForURL('**/login');
  expect(await page.evaluate(() => localStorage.getItem('taskcup.offline.v1'))).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem('taskcup.offline-create.v1'))).toBeNull();
  await context.setOffline(true);
  // Model a tab whose snapshot write finishes after sign-out in another tab.
  await page.evaluate(data => localStorage.setItem('taskcup.offline.v1',data!),stale);
  await page.goto('/offline.html');
  await expect(page.getByRole('status').filter({hasText:/^(Нет подключения|You are offline)$/})).toBeVisible();
  await expect(page.getByText(regular.title)).toHaveCount(0);
  await expect(page.getByText(title)).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('taskcup.offline.v1'))).toBeNull();
});

offlineTest('reconnection refreshes the downloaded issue without opening its card', async ({page,context,administrator,baseURL}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const project = await page.request.post('/api/projects',{headers,data:{key:projectKey('REC'),name:'Маршруты по набережной'}});
  expect(project.status()).toBe(201);
  const {id} = await project.json();
  const created = await page.request.post(`/api/projects/${id}/issues`,{headers,data:{title:'Старый маршрут к причалу'}});
  expect(created.status()).toBe(201);
  const {key,descriptionVersion} = await created.json();
  await page.goto('/offline.html');
  await page.getByRole('button',{name:'Включить для этого устройства'}).click();
  await expect(page.getByRole('heading',{name:'Недавние задачи'})).toBeVisible();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.goto('/browse/'+key);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('taskcup.offline.v1'))).toContain('Старый маршрут к причалу');
  await page.goto('/offline.html');
  await context.setOffline(true);
  await expect(page.getByText('Нет подключения',{exact:true})).toBeVisible();
  const updated = await page.request.patch('/api/issues/'+key,{headers,data:{title:'Новый маршрут вдоль причала',description:'Вход с западной стороны.',descriptionVersion}});
  expect(updated.status(),await updated.text()).toBe(200);
  await context.setOffline(false);
  await page.getByRole('link',{name:key+' Новый маршрут вдоль причала'}).click();
  await expect(page.getByText('Вход с западной стороны.')).toBeVisible();
  await expect(page.getByText('Старый маршрут к причалу')).toHaveCount(0);
});

offlineTest('the full creation form is queued once and submitted on reconnection',async ({page,context,administrator,baseURL}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const project = await page.request.post('/api/projects',{headers,data:{key:projectKey('QOF'),name:'Полевой ремонт'}});
  expect(project.status()).toBe(201);
  const {id} = await project.json();
  await page.goto('/offline.html');
  await page.getByRole('button',{name:'Включить для этого устройства'}).click();
  await expect(page.getByRole('heading',{name:'Недавние задачи'})).toBeVisible();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.goto(`/projects/${id}/issues`);
  await page.locator('.topbar').getByRole('button',{name:'Создать задачу',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'Создать задачу'});
  const options = dialog.getByLabel('Тип',{exact:true}).locator('option');
  const typeId = await options.filter({hasText:'Баг'}).getAttribute('value');
  expect(typeId).toBeTruthy();
  await dialog.getByLabel('Тип',{exact:true}).selectOption(typeId!);
  const title = 'Заменить крепление датчика на участке Юг';
  await dialog.getByRole('textbox',{name:'Заголовок',exact:true}).fill(title);
  await dialog.getByRole('textbox',{name:'Метки',exact:true}).fill('полевые работы, ремонт');
  await dialog.getByRole('textbox',{name:'Описание',exact:true}).fill('Использовать стальное крепление.');
  await dialog.getByRole('textbox',{name:'Срок',exact:true}).fill('25.12.2027');
  const priority = dialog.getByLabel('Приоритет',{exact:true});
  const priorityId = await priority.locator('option').first().getAttribute('value');
  expect(priorityId).toBeTruthy();
  await priority.selectOption(priorityId!);
  await context.setOffline(true);
  await dialog.getByRole('button',{name:'Поставить в очередь'}).click();
  await expect(page.getByRole('status').filter({hasText:'Задача будет создана после подключения.'})).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('taskcup.offline.v1'))).toContain(title);
  const draftPath = `/api/pwa/projects/${id}/drafts`;
  const matcher = '**'+draftPath;
  let committedStatus:number|undefined;
  let attempts = 0;
  await page.clock.install();
  const unavailable = {status:503,json:{error:{code:'SERVICE_UNAVAILABLE',message:'Сервис временно недоступен'}}};
  const leasePath = '/api/pwa/offline-lease';
  await page.route(url=>url.pathname===leasePath,route=>route.fulfill(unavailable),{times:1});
  const leaseFailure = page.waitForResponse(response=>new URL(response.url()).pathname===leasePath && response.status()===503);
  const retryCount = () => page.evaluate(() => JSON.parse(localStorage.getItem('taskcup.offline.v1') ?? '{}').queued?.[0]?.retry?.attempts);
  await page.route(matcher,async route => {
    attempts++;
    if (attempts===1) {
      await route.fulfill(unavailable);
      return;
    }
    committedStatus = (await route.fetch()).status();
    await route.abort('failed');
  });
  const lostResponse = page.waitForEvent('requestfailed',{predicate:request=>request.url().endsWith(draftPath)});
  await context.setOffline(false);
  await leaseFailure;
  await page.clock.runFor(250);
  await page.clock.fastForward(5500);
  await expect.poll(retryCount).toBe(1);
  expect(attempts).toBe(1);
  await page.clock.fastForward(5500);
  await lostResponse;
  await expect.poll(retryCount).toBe(2);
  expect(committedStatus).toBe(201);
  expect(attempts).toBe(2);
  await page.unroute(matcher);
  await context.setOffline(true);
  await page.clock.fastForward(15_500);
  await page.goto('/offline.html');
  await expect(page.getByRole('heading',{name:'Очередь создания задач'})).toBeVisible();
  await expect(page.getByText('Полевой ремонт · Баг')).toBeVisible();
  await page.getByText('Поля задачи',{exact:true}).click();
  await expect(page.getByText('Использовать стальное крепление.')).toBeVisible();
  await captureScreen(page,'offline','queued-issue');
  const submitted = page.waitForResponse(response => response.url().endsWith(draftPath) && response.request().method()==='POST');
  await context.setOffline(false);
  const response = await submitted;
  expect(response.status(),await response.text()).toBe(201);
  expect(await response.json()).toMatchObject({projectId:id,title,typeId,priorityId,dueDate:'2027-12-25',
    description:'Использовать стальное крепление.',labels:['полевые работы','ремонт']});
  await expect.poll(() => page.evaluate(() => localStorage.getItem('taskcup.offline.v1'))).not.toContain(title);
  await page.reload();
  const listed = await page.request.get(`/api/projects/${id}/issues`);
  expect(listed.ok()).toBeTruthy();
  expect((await listed.json()).items.filter((issue:{title:string}) => issue.title===title)).toHaveLength(1);
});
