import { readFile } from 'node:fs/promises';
import { expect, projectKey, signIn, test, uniqueTag } from './fixtures';
import { captureScreen } from './screen-audit';

const root = '/admin/observability';
const evidence = 'screens';
test.use({trace:'off',locale:'ru-RU'});

test('public status shows only availability and check time without signing in', async ({page}) => {
  await page.goto('/status');
  await expect(page.getByRole('heading',{name:'Статус сервиса',exact:true})).toBeVisible();
  await expect(page.getByText('Все системы работают', {exact:true})).toBeVisible();
  await expect(page.locator('main time')).toHaveCount(1);
  await expect(page.getByRole('heading',{name:'История инцидентов'})).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Компоненты сервиса'})).toHaveCount(0);
  await captureScreen(page,evidence,'public-status');
  await page.route('**/api/auth/setup',route=>route.fulfill({status:503,json:{error:{code:'SERVICE_UNAVAILABLE',message:'Temporarily unavailable'}}}));
  await page.route('**/api/status',route=>route.fulfill({json:{status:'outage',checkedAt:new Date().toISOString()}}));
  await page.reload();
  await expect(page.getByText('Серьёзный сбой в работе сервиса',{exact:true})).toBeVisible();
  await captureScreen(page,evidence,'public-status-outage');
  await page.getByRole('combobox',{name:'Язык'}).selectOption('en');
  await expect(page.getByRole('heading',{name:'Service status',exact:true})).toBeVisible();
  await expect(page.getByText('Major service outage',{exact:true})).toBeVisible();
  await page.route('**/api/status',route=>route.fulfill({status:503,json:{error:{code:'SERVICE_UNAVAILABLE',message:'Temporarily unavailable'}}}));
  await page.getByRole('button',{name:'Refresh'}).click();
  await expect(page.getByText('Service status unavailable',{exact:true})).toBeVisible();
});

test('web metrics rejects unauthenticated requests with the API challenge', async ({request}) => {
  const metrics = await request.get('/metrics');
  expect(metrics.status()).toBe(401);
  expect(metrics.headers()['www-authenticate']).toMatch(/^Bearer\b/);
  expect(await metrics.json()).toMatchObject({error:{code:'UNAUTHENTICATED'}});
});

test('administration opens system diagnostics and downloads support and project data', async ({page,baseURL,administrator}) => {
  test.setTimeout(180_000);
  const headers = await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const projectName = 'Складской учёт и возвраты поставщикам';
  const created = await page.request.post('/api/projects',{headers,data:{name:projectName,key:projectKey('OBS')}});
  expect(created.status(),await created.text()).toBe(201);
  const project = await created.json() as {id:string};
  const issue = await page.request.post('/api/projects/' + project.id + '/issues',{headers,
    data:{title:'Сверить реестр возвратов на центральном складе'}});
  expect(issue.status(),await issue.text()).toBe(201);

  await page.goto(root);
  await expect(page.getByRole('heading',{name:'Здоровье системы',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Проверки системы'})).toBeVisible();
  await expect(page.getByText('Готовность поискового индекса',{exact:true})).toBeVisible();
  expect((await page.getByRole('navigation',{name:'Диагностика системы'}).getByRole('link',{name:'Обзор'}).getAttribute('aria-current'))).toBe('page');
  await expect(page.locator('.topbar').getByRole('navigation',{name:'Хлебные крошки'})).toHaveCount(1);
  await captureScreen(page,evidence,'admin-health');

  const sections = [
    ['Предупреждения','Системные предупреждения','admin-alerts','Состояние предупреждения'],
    ['Фоновые задачи','Фоновые задачи','admin-jobs','Обслуживание очереди событий'],
    ['Журналирование','Журналирование','admin-logging','Уровень журнала'],
    ['Профиль нагрузки','Профиль нагрузки','admin-profile','Ресурсы процесса'],
    ['Выгрузка данных','Выгрузка данных для BI','admin-exports','Новая выгрузка'],
  ] as const;
  for (const [link,title,key,ready] of sections) {
    const tab = page.getByRole('navigation',{name:'Диагностика системы'}).getByRole('link',{name:link});
    await tab.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible();
    await expect(tab).toHaveAttribute('aria-current','page');
    await expect(page.getByText(ready,{exact:true}).first()).toBeVisible();
    await captureScreen(page,evidence,key);
    if (key === 'admin-logging') {
      const level = page.getByRole('combobox',{name:'HTTP-запросы',exact:true});
      const original = await level.inputValue();
      const change = original === 'info' ? 'warn' : 'info';
      const save = page.getByRole('button',{name:'Сохранить уровень для «HTTP-запросы»'});
      await level.selectOption(change);
      await save.focus();
      await page.keyboard.press('Enter');
      const verification = page.getByRole('dialog',{name:'Подтвердите доступ к администрированию'});
      await verification.getByLabel('Пароль',{exact:true}).fill(administrator.password);
      await verification.getByRole('button',{name:'Подтвердить вход'}).click();
      await expect(verification).toBeHidden();
      await save.click();
      await expect(page.getByText('Изменения сохранены',{exact:true})).toBeVisible();
      await expect(save).toHaveAttribute('aria-disabled','true');
      await level.selectOption(original);
      await save.click();
      await expect(save).toHaveAttribute('aria-disabled','true');
    }
  }

  await page.getByRole('button',{name:'Новая выгрузка',exact:true}).click();
  await page.getByRole('radio',{name:'Выбрать проекты'}).check();
  await page.getByRole('checkbox',{name:new RegExp(projectName)}).check();
  await captureScreen(page,evidence,'admin-export-form');
  await page.getByRole('button',{name:'Запустить выгрузку',exact:true}).click();
  const download = page.getByRole('link',{name:'Скачать CSV',exact:true});
  await expect(download).toBeVisible({timeout:30_000});
  const csv = page.waitForEvent('download');
  await download.click();
  const csvFile = await csv;
  expect(csvFile.suggestedFilename()).toMatch(/\.csv$/);
  expect(await readFile(await csvFile.path(),'utf8')).toContain('Сверить реестр возвратов на центральном складе');
  await expect(download).toBeFocused();
  await page.goto(root + '/profile');
  const zip = page.waitForEvent('download');
  await page.getByRole('link',{name:'Скачать диагностический архив',exact:true}).click();
  expect((await zip).suggestedFilename()).toMatch(/\.zip$/);
  expect((await page.request.delete('/api/auth/admin/verify',{headers})).status()).toBe(204);
  const capture = page.getByRole('button',{name:'Запустить замер'});
  const verification = page.getByRole('dialog',{name:'Подтвердите доступ к администрированию'});
  await capture.click();
  await verification.getByLabel('Пароль',{exact:true}).fill(administrator.password);
  await verification.getByRole('button',{name:'Подтвердить вход'}).click();
  await expect(verification).toBeHidden();
  await capture.click();
  await expect(page.getByRole('status').filter({hasText:'Отсчёты'})).toBeVisible();
});

test('the monitoring scope is offered only to service accounts and replaces the default read scope', async ({page,request,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  await page.goto('/profile/tokens');
  await page.getByRole('button',{name:'Создать токен',exact:true}).click();
  await expect(page.getByRole('checkbox',{name:'Сбор метрик'})).toHaveCount(0);
  const name = 'Сборщик метрик ' + uniqueTag();
  const account = await page.request.post('/api/service-accounts',{headers,data:{name}});
  expect(account.status(),await account.text()).toBe(201);
  await page.goto('/admin/service-accounts');
  await page.getByLabel('Поиск по названию').fill(name);
  await page.getByRole('row').filter({hasText:name}).getByRole('button',{name:'API-токены'}).click();
  await page.getByRole('button',{name:'Создать токен',exact:true}).click();
  await page.getByLabel('Название',{exact:true}).fill('Метрики рабочего узла');
  await page.getByRole('checkbox',{name:'Сбор метрик',exact:true}).check();
  await expect(page.getByRole('checkbox',{name:'Чтение',exact:true})).not.toBeChecked();
  await captureScreen(page,evidence,'monitoring-token');
  await page.getByRole('button',{name:'Выпустить токен',exact:true}).click();
  const secret = await page.getByLabel('Секрет токена',{exact:true}).inputValue();
  const monitoring = {authorization:'Bearer ' + secret};
  for (const path of ['/metrics','/api/metrics']) {
    const metrics = await request.get(path,{headers:monitoring});
    expect(metrics.status()).toBe(200);
    expect(metrics.headers()['content-type']).toMatch(/^text\/plain\b/);
    expect(await metrics.text()).toContain('taskcup_http_requests_total');
    expect((await page.request.get(path)).status()).toBe(403);
  }
  expect((await request.get('/api/projects',{headers:monitoring})).status()).toBe(403);
});
