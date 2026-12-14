import {expect,owner,projectKey,signInOwner,test,taskcupHeaders,uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

const evidence = 'audit-detection';
test.use({locale:'en-US',timezoneId:'UTC'});

test('audit filters, downloads and coverage appear in administration', async ({page,baseURL})=>{
  const headers = await signInOwner(page.request,baseURL!);
  const rejected = await page.request.post('/api/auth/login',{headers,
    data:{email:uniqueEmail('audit-login'),password:'Одноразовый тестовый пароль'}});
  expect(rejected.status()).toBe(401);
  await page.goto('/admin/audit');
  await expect(page.getByRole('heading',{name:'Журнал аудита',exact:true})).toBeVisible();
  const from = page.getByLabel('С даты',{exact:true});
  await expect(from).toHaveAttribute('placeholder','ДД.ММ.ГГГГ');
  await from.fill('31.02.2026');
  await page.getByRole('button',{name:'Применить',exact:true}).click();
  await expect(from).toHaveAttribute('aria-invalid','true');
  await from.fill('01.01.2000');
  await page.getByLabel('Область',{exact:true}).selectOption('security');
  const filtered = page.waitForRequest(request=>{
    const url = new URL(request.url());
    return url.pathname==='/api/admin/audit' && url.searchParams.get('area')==='security';
  });
  await page.getByRole('button',{name:'Применить',exact:true}).click();
  expect(new URL((await filtered).url()).searchParams.get('from')).toBe('2000-01-01T00:00:00.000Z');
  await expect(page.getByText('Вход выполнен',{exact:true}).first()).toBeVisible();
  await expect(page.getByText('Неудачная попытка входа',{exact:true}).first()).toBeVisible();
  await captureScreen(page,evidence,'audit-log');
  await page.getByLabel('Формат файла',{exact:true}).selectOption('jsonl');
  const pending = page.waitForEvent('download');
  await page.getByRole('button',{name:'Скачать',exact:true}).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe('taskcup-audit.jsonl');
  await expect(page.getByRole('status').filter({hasText:'Журнал выгружен'})).toBeVisible();

  await page.getByRole('link',{name:'Настройки аудита',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Настройки аудита',exact:true})).toBeVisible();
  await expect(page.getByLabel('Права', {exact:true})).toHaveValue('advanced');
  await captureScreen(page,evidence,'audit-settings');
  const profile = {name:owner.name,theme:'system'};
  try {
    expect((await page.request.patch('/api/profile',{headers,data:{...profile,language:'en'}})).status()).toBe(200);
    await page.reload();
    await expect(page.getByRole('heading',{name:'Audit settings',exact:true})).toBeVisible();
    await expect(page.getByLabel('Permissions',{exact:true})).toHaveValue('advanced');
  } finally {
    await page.request.patch('/api/profile',{headers,data:{...profile,language:'ru'}});
  }
});

test('administrators can investigate a DLP alert without seeing the secret',async ({page,baseURL})=>{
  const session = await signInOwner(page.request,baseURL!);
  const headers = taskcupHeaders(baseURL!);
  const prefix = projectKey('DL');
  const project = await page.request.post('/api/projects',{headers,data:{key:prefix,name:'Заказы службы доставки'}});
  expect(project.status(),await project.text()).toBe(201);
  for (let i=0;i<55;i++) {
    const group = await page.request.post('/api/permissions/directory/groups',{headers,data:{name:'Смена склада '+prefix+' '+i}});
    expect(group.status(),await group.text()).toBe(201);
  }
  const {id:projectId} = await project.json() as {id:string};
  const secret = 'ghp_' + 'X'.repeat(36);
  const issue = await page.request.post('/api/projects/'+projectId+'/issues',{headers,data:{
    title:'Обновить инструкцию дежурного',description:'Тестовая строка '+secret,
  }});
  expect(issue.status(),await issue.text()).toBe(201);
  const {id:issueId,key} = await issue.json() as {id:string;key:string};
  await expect.poll(async()=>{
    const response = await page.request.get('/api/admin/security-detect/alerts?kind=dlp');
    if (!response.ok()) return false;
    const data = await response.json() as {items:{issueId:string|null}[]};
    return data.items.some(alert=>alert.issueId===issueId);
  }).toBe(true);
  await page.goto('/admin/security-detect');
  await expect(page.getByRole('heading',{name:'Оповещения безопасности',exact:true})).toBeVisible();
  await page.getByLabel('Тип оповещения',{exact:true}).selectOption('dlp');
  await page.getByRole('button',{name:'Применить',exact:true}).click();
  const finding = page.getByRole('link',{name:'Конфиденциальные данные',exact:true}).first();
  await expect(finding).toBeVisible();
  await captureScreen(page,evidence,'alert-list');
  await finding.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading',{name:'Конфиденциальные данные',exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:key,exact:true})).toBeVisible();
  await expect(page.locator('main')).not.toContainText(secret);
  await expect(page.getByText('Кто вызвал',{exact:true})).toBeVisible();
  await expect(page.getByText('Находок',{exact:true})).toBeVisible();
  const audit = page.getByRole('list',{name:'Записи из журнала аудита',exact:true});
  await expect(audit.getByRole('listitem')).toHaveCount(50);
  await page.getByRole('button',{name:'Показать ещё записи',exact:true}).click();
  await expect.poll(()=>audit.getByRole('listitem').count()).toBeGreaterThan(50);
  await page.getByLabel('Статус расследования',{exact:true}).selectOption('investigating');
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(page.getByRole('list',{name:'История расследования',exact:true})).toContainText('Расследуется');
  await captureScreen(page,evidence,'alert-detail');
  const detail = page.url();
  const profile = {name:owner.name,theme:'system'};
  try {
    expect((await page.request.patch('/api/profile',{headers:session,data:{...profile,language:'en'}})).status()).toBe(200);
    await page.reload();
    await expect(page.getByText('Triggered by',{exact:true})).toBeVisible();
    await expect(page.getByRole('heading',{name:'Audit log entries',exact:true})).toBeVisible();
    await captureScreen(page,evidence,'alert-detail',['light','dark'],undefined,'en');
    await page.goto('/admin/security-detect');
    await expect(page.getByRole('columnheader',{name:'Triggered by',exact:true})).toBeVisible();
    await captureScreen(page,evidence,'alert-list',['light','dark'],undefined,'en');
  } finally {
    await page.request.patch('/api/profile',{headers:session,data:{...profile,language:'ru'}});
  }
  await page.goto(detail);
  await expect(page.getByRole('heading',{name:'Конфиденциальные данные',exact:true})).toBeVisible();

  await page.getByRole('link',{name:'Настройки обнаружения',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Настройки обнаружения',exact:true})).toBeVisible();
  await expect(page.getByLabel('Сканировать содержимое',{exact:true})).toBeChecked();
  await captureScreen(page,evidence,'detection-settings');

  for (const [heading, screen] of [
    ['Правила DLP','detection-rules'],
    ['Сканирование существующих данных','retroscans'],
  ] as const) {
    await page.getByRole('link',{name:heading,exact:true}).click();
    await expect(page.getByRole('heading',{name:heading,exact:true})).toBeVisible();
    await captureScreen(page,evidence,screen);
  }
});
