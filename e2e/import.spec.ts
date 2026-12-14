import {buffer} from 'node:stream/consumers';
import type {Page, Request} from '@playwright/test';
import {importJobSchema, type ImportPreview, type ImportSavedMapping, type ImportSettings} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale:'ru-RU', actionTimeout:10_000});

const source = {
  name:'поставки.csv', mimeType:'text/csv',
  buffer:Buffer.from('\uFEFFТема из файла;Сведения;Метка;Метка\r\n"Уточнить окно; курьер";"Первая строка\nСтрока с ""кавычками""";логистика;поставки\r\n;Задача без темы;;\r\n'),
};

async function submit(page: Page, endpoint: string, action: string) {
  const reply = page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.request().method() === 'POST');
  const button = page.getByRole('button',{name:action,exact:true});
  await expect(button).toBeEnabled();
  await button.press('Enter');
  const response = await reply;
  expect(response.status(),await response.text()).toBe(202);
  const job = importJobSchema.parse(await response.json());
  await expect.poll(() => new URL(page.url()).searchParams.get('job')).toBe(job.id);
  return job.id;
}

async function validate(page: Page, endpoint: string) {
  const id = await submit(page,endpoint,'Проверить данные');
  await expect(page.getByRole('heading',{name:'Результаты проверки',exact:true})).toBeVisible();
  const ready = await page.request.get(endpoint+'/'+id);
  expect(ready.status(),await ready.text()).toBe(200);
  const status = importJobSchema.parse(await ready.json());
  expect(status.state).toBe('ready');
  expect(status.report).not.toBeNull();
  return status.report as ImportPreview;
}

async function capture(page: Page, name: string, lang: 'ru'|'en', folder = 'import-round1') {
  const screens = await captureScreen(page,folder,name,undefined,async () => {
    const theme = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
    await page.evaluate(() => window.scrollTo(0,0));
  },lang);
  for (const [variant,findings] of Object.entries(screens)) {
    expect(findings.truncated,`${name} ${variant} clips text`).toEqual([]);
    expect(findings.nativeControls,`${name} ${variant} shows native file controls`).toEqual([]);
  }
}

async function startImport(page: Page, lang: 'ru'|'en' = 'ru') {
  const name = lang==='ru' ? 'Начать импорт' : 'Start import';
  await page.getByRole('button',{name,exact:true}).press('Enter');
  const confirm = page.getByRole('dialog',{name,exact:true});
  await confirm.getByRole('button',{name,exact:true}).press('Enter');
  await expect(page.getByText(lang==='ru' ? 'Импорт завершён' : 'Import completed',{exact:true})).toBeVisible();
}

test('project CSV reuses mappings, imports UTF-16 without duplicates and exports safe cells',async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const profile = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(profile.status()).toBe(200);
  const key = projectKey('IMP');
  const created = await page.request.post('/api/projects',{headers,data:{key,name:'Городские поставки'}});
  expect(created.status(),await created.text()).toBe(201);
  const {id} = await created.json() as {id:string};
  const project = '/projects/'+id;
  const endpoint = '/api'+project+'/imports/jobs';
  await page.goto(project+'/settings');
  await page.getByRole('navigation',{name:'Настройки проекта',exact:true})
    .getByRole('link',{name:'Импорт данных',exact:true}).press('Enter');
  await expect(page).toHaveURL(new RegExp(project+'/settings/import$'));
  await expect(page.getByRole('heading',{name:'Импорт данных',exact:true})).toBeVisible();

  async function readColumns(file = source) {
    const picker = page.getByTestId('import-source-file');
    await expect(picker).toBeEnabled();
    await picker.setInputFiles(file);
    await page.getByLabel('Разделитель',{exact:true}).selectOption(';');
    await submit(page,endpoint,'Прочитать столбцы');
    const titleField = page.getByLabel('Поле для столбца 1: Тема из файла',{exact:true});
    await expect(titleField).toBeVisible();
    await expect(titleField).toBeEnabled();
  }

  await readColumns();
  const titleField = page.getByLabel('Поле для столбца 1: Тема из файла',{exact:true});
  await titleField.selectOption({label:'Название задачи'});
  await page.getByLabel('Поле для столбца 2: Сведения',{exact:true}).selectOption('description');
  const labelField = page.getByLabel('Поле для столбца 3: Метка',{exact:true});
  await labelField.selectOption('labels');
  await page.getByLabel('Поле для столбца 4: Метка',{exact:true}).selectOption('labels');
  const labelMapping = page.getByRole('listitem').filter({has:labelField});
  await labelMapping.getByText('Замены значений',{exact:true}).press('Enter');
  await labelMapping.getByLabel('Значения из файла',{exact:true}).selectOption({label:'логистика'});
  await labelMapping.getByLabel('Значение после замены',{exact:true}).fill('складская логистика');
  const report = await validate(page,endpoint);
  await expect(page.getByText('Недопустимое значение',{exact:true})).toBeVisible();
  expect(report).toMatchObject({
    columns:['Тема из файла','Сведения','Метка','Метка'],total:2,valid:1,problemCount:1,
    problems:[{row:4,field:'title',code:'INVALID_FIELD'}],
  });
  const fullReport = page.waitForEvent('download');
  await page.getByRole('link',{name:'Скачать отчёт',exact:true}).press('Enter');
  const reportFile = await fullReport;
  expect(reportFile.suggestedFilename()).toBe('import-report.json');
  const reportBytes = await buffer(await reportFile.createReadStream());
  expect(JSON.parse(reportBytes.toString())).toMatchObject({problems:report.problems});
  await page.getByLabel('Название сопоставления',{exact:true}).fill('Еженедельная выгрузка склада');
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api'+project+'/imports/mappings' &&
    response.request().method() === 'POST');
  await page.getByRole('button',{name:'Сохранить сопоставление',exact:true}).press('Enter');
  const savedResponse = await saved;
  expect(savedResponse.status(),await savedResponse.text()).toBe(201);
  const {mapping} = await savedResponse.json() as ImportSavedMapping;
  expect(mapping.columns.map(column => column.field)).toEqual(['title','description','labels','labels']);
  expect(mapping.columns[2]?.values).toEqual([{from:'логистика',to:'складская логистика'}]);
  const exported = page.waitForEvent('download');
  await page.getByRole('button',{name:'Скачать сопоставление',exact:true}).press('Enter');
  const mappingFile = await exported;
  const mappingBytes = await buffer(await mappingFile.createReadStream());
  expect(JSON.parse(mappingBytes.toString())).toEqual(mapping);

  await page.reload();
  await readColumns();
  await expect(page.getByText('Еженедельная выгрузка склада',{exact:true})).toBeVisible();
  const mappingReads:string[] = [];
  const countMappingReads = (request:Request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api'+project+'/imports/mappings') mappingReads.push(request.url());
  };
  page.on('request',countMappingReads);
  await page.getByRole('radio',{name:'Подключение по API',exact:true}).check();
  await expect(page.getByText('Еженедельная выгрузка склада',{exact:true})).toBeHidden();
  await page.getByRole('radio',{name:'Загрузка файла',exact:true}).check();
  await expect(page.getByText('Еженедельная выгрузка склада',{exact:true})).toBeVisible();
  await expect(page.locator('.import-library .loading')).toHaveCount(0);
  page.off('request',countMappingReads);
  expect(mappingReads,'Returning to the file method keeps the saved mapping list').toEqual([]);
  await page.getByRole('button',{name:'Применить',exact:true}).press('Enter');
  await expect(titleField).toHaveValue('title');
  expect(await validate(page,endpoint)).toEqual(report);
  await page.getByText('Загрузить сопоставление из файла',{exact:true}).press('Enter');
  await page.getByTestId('import-mapping-file').setInputFiles({
    name:mappingFile.suggestedFilename(),mimeType:'application/json',buffer:mappingBytes,
  });
  await expect(page.getByText('Сопоставление применено',{exact:true})).toBeVisible();
  expect(await validate(page,endpoint)).toEqual(report);
  const issues = await page.request.get('/api'+project+'/issues');
  expect(issues.status(),await issues.text()).toBe(200);
  expect(await issues.json()).toMatchObject({items:[]});
  await capture(page,'project-csv-preview','ru');
  const englishPreview = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}});
  expect(englishPreview.status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading',{name:'Validation results',exact:true})).toBeVisible();
  await capture(page,'project-csv-preview','en');
  const russian = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(russian.status()).toBe(200);
  await page.reload();
  await page.getByRole('button',{name:'Отменить импорт',exact:true}).press('Enter');
  await expect(page.getByText('Импорт отменён',{exact:true})).toBeVisible();

  const formulas = ['+Уточнить окно; курьер','=Сверить заявки','-Закрыть накладные','@Подтвердить поставку'];
  const untrustedTitle = 'Проверить <img src=x onerror=alert(1)> в названии';
  const acceptedTitles = [...formulas,untrustedTitle];
  const fixed = {...source,buffer:Buffer.from(
    '\uFEFFТема из файла;Сведения;Метка;Метка\r\n'+
    acceptedTitles.map(title => '"'+title+'";План поставки;логистика;поставки\r\n').join(''),'utf16le',
  )};
  for (let attempt = 0; attempt < 2; attempt++) {
    await readColumns(fixed);
    await page.getByRole('button',{name:'Применить',exact:true}).press('Enter');
    expect(await validate(page,endpoint)).toMatchObject({valid:acceptedTitles.length,problemCount:0});
    await startImport(page);
    const listed = await page.request.get('/api'+project+'/issues');
    expect(listed.status(),await listed.text()).toBe(200);
    const {items} = await listed.json() as {items:{title:string;labels:string[]}[]};
    expect(items.map(item => item.title).sort()).toEqual(acceptedTitles.slice().sort());
    expect(items.find(item => item.title === acceptedTitles[0])?.labels).toEqual(['складская логистика','поставки']);
  }
  const csv = await page.request.get('/api/query/export?'+new URLSearchParams({q:'project = '+key,columns:'title'}));
  expect(csv.status()).toBe(200);
  const csvLines = (await csv.text()).split('\r\n');
  for (const formula of formulas) expect(csvLines).toContain("'"+formula);
  await capture(page,'project-csv-complete','ru');
  const english = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}});
  expect(english.status()).toBe(200);
  await page.reload();
  await expect(page.getByText('Import completed',{exact:true})).toBeVisible();
  await capture(page,'project-csv-complete','en');

  await page.goto(project+'/issues');
  const title = page.getByText(untrustedTitle,{exact:true});
  await expect(title).toBeVisible();
  await expect(title.locator('img')).toHaveCount(0);
});

test('external JSON previews administrative data and shows localized settings and row failures',async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const profile = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(profile.status()).toBe(200);
  await page.goto('/admin/import');
  await expect(page.getByRole('navigation',{name:'Администрирование',exact:true})
    .getByRole('link',{name:'Импорт данных',exact:true})).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('heading',{name:'Импорт данных',exact:true})).toBeVisible();
  await page.getByLabel('Формат файла',{exact:true}).selectOption({label:'JSON'});
  await page.getByTestId('import-source-file').setInputFiles({
    name:'архив-поставок.json', mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({
      users:[{name:administrator.name,email:administrator.email}],
      projects:[{key:projectKey('IMP'),name:'Архив поставок',versions:[{name:'Январь 2026'}],components:[{name:'Оптовые поставки'}],issues:[
        {sourceId:'41',title:'Сверить остатки',comments:[{body:'Подтверждено складом'}],
          worklogs:[{seconds:5400,startedAt:'2026-01-30T09:15:00+02:00'}]},
        {sourceId:'42',title:'Проверить недостачу',worklogs:[{seconds:-1,startedAt:'вчера'}]},
      ]}],
      links:[{from:'41',to:'42',type:'blocks'}],
    })),
  });
  const report = await validate(page,'/api/imports/jobs');
  expect(report).toMatchObject({
    total:2,valid:1,problemCount:1,problems:[{row:2,field:'worklogs',code:'INVALID_FIELD'}],
    entities:{projects:1,users:1,versions:1,components:1,comments:1,worklogs:2,links:1},
  });
  await expect(page.getByText('Недопустимое значение',{exact:true})).toBeVisible();
  await expect(page.getByText(administrator.email,{exact:true})).toHaveCount(0);
  await page.getByText('Ограничения импорта',{exact:true}).press('Enter');
  await capture(page,'admin-json-preview','ru');
  const english = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}});
  expect(english.status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading',{name:'Validation results',exact:true})).toBeVisible();
  await page.getByText('Import limits',{exact:true}).press('Enter');
  const sizeLimit = page.getByRole('spinbutton',{name:'File size, MiB',exact:true});
  await expect(sizeLimit).toBeVisible();
  expect(Number(await sizeLimit.inputValue())).toBeGreaterThanOrEqual(100);
  const settings = await page.request.get('/api/imports/settings');
  const before = await settings.json() as ImportSettings;
  await page.route('**/api/imports/settings',async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    const submitted = route.request().postDataJSON() as ImportSettings;
    expect(submitted).toMatchObject({maxFileBytes:128.5*1024**2,version:before.version});
    await route.fulfill({json:{...submitted,version:before.version+1}});
  });
  await sizeLimit.fill('128.5');
  await page.getByRole('button',{name:'Save changes',exact:true}).press('Enter');
  await expect(page.getByText('Maximum file size is 128.5 MiB.',{exact:true})).toBeVisible();
  await page.unroute('**/api/imports/settings');
  await capture(page,'admin-json-preview','en');

  const russian = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(russian.status()).toBe(200);
  await page.goto('/admin/import');
  const keys = [projectKey('DEPT'),projectKey('ARCH')];
  await page.getByLabel('Формат файла',{exact:true}).selectOption('json');
  await page.getByTestId('import-source-file').setInputFiles({
    name:'перенос-складов.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({
      projects:keys.map((key,index) => ({
        key,name:'Архив склада № '+(index+1),issues:[{sourceId:'архив-'+index,title:'Сверить архив склада '+key}],
      })),
    })),
  });
  expect(await validate(page,'/api/imports/jobs')).toMatchObject({valid:2,problemCount:0,entities:{projects:2}});
  await startImport(page);
  const listed = await page.request.get('/api/projects?limit=100');
  expect(listed.status(),await listed.text()).toBe(200);
  const {items} = await listed.json() as {items:{id:string;key:string}[]};
  for (const key of keys) {
    const project = items.find(item => item.key === key);
    expect(project).toBeDefined();
    const imported = await page.request.get('/api/projects/'+project!.id+'/issues');
    expect(imported.status(),await imported.text()).toBe(200);
    expect(await imported.json()).toMatchObject({items:[{title:'Сверить архив склада '+key}]});
  }
});

test('the project import wizard reads a local Trello export and creates its card',async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const profile = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(profile.status()).toBe(200);
  const created = await page.request.post('/api/projects',{headers,data:{key:projectKey('TRL'),name:'Документы склада'}});
  expect(created.status(),await created.text()).toBe(201);
  const {id} = await created.json() as {id:string};
  const project = '/projects/'+id;
  await page.goto(project+'/settings/import');
  await page.getByLabel('Формат файла',{exact:true}).selectOption('trello');
  await page.getByTestId('import-source-file').setInputFiles({
    name:'складская-доска.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({cards:[{
      id:'5abbe4b7ddc1b351ef961414',name:'Подписать акт приёма',desc:'Акт для внешнего склада',
      closed:false,idMembers:[],due:null,labels:[{name:'склад'}],attachments:[],
    }]})),
  });
  expect(await validate(page,'/api'+project+'/imports/jobs')).toMatchObject({valid:1,problemCount:0});
  await startImport(page);
  const imported = await page.request.get('/api'+project+'/issues');
  expect(imported.status(),await imported.text()).toBe(200);
  expect(await imported.json()).toMatchObject({items:[{title:'Подписать акт приёма',labels:['склад']}]});
});

test('a later JSON export can update the matched issue from the keyboard',async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const language = async (value:'ru'|'en') => {
    const updated = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:value,theme:'system'}});
    expect(updated.status()).toBe(200);
  };
  await language('ru');
  const key = projectKey('REIM');
  const created = await page.request.post('/api/projects',{headers,data:{key,name:'Возвраты поставок'}});
  expect(created.status(),await created.text()).toBe(201);
  const {id} = await created.json() as {id:string};
  const project = '/projects/'+id;
  const endpoint = '/api'+project+'/imports/jobs';
  await page.goto(project+'/settings/import');
  await page.getByLabel('Формат файла',{exact:true}).selectOption('json');
  const picker = page.getByTestId('import-source-file');
  const upload = (issues:{sourceId:string;title:string}[]) => picker.setInputFiles({
    name:'архив-возвратов.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({issues})),
  });
  const original = {sourceId:'возврат-84',title:'Проверить накладную'};
  await upload([original]);
  expect(await validate(page,endpoint)).toMatchObject({valid:1,problemCount:0});
  await startImport(page);

  const revised = {...original,title:'Проверить исправленную накладную'};
  const another = {sourceId:'возврат-85',title:'Выслать подтверждение поставщику'};
  await upload([revised,another]);
  expect(await validate(page,endpoint)).toMatchObject({valid:2,problemCount:0});
  await expect(page.getByRole('link',{name:key+'-1',exact:true})).toBeVisible();
  const mode = page.getByRole('combobox',{name:'Совпадения по идентификатору',exact:true});
  const count = (label:string) => page.getByText(label,{exact:true}).locator('..').locator('dd');
  await expect(mode).toHaveValue('create');
  await expect(mode.locator('option')).toHaveText([
    'Создать отдельные задачи','Обновить найденные задачи','Пропустить найденные задачи',
  ]);
  await expect(count('Будет создано')).toHaveText('2');
  await expect(count('Будет обновлено')).toHaveText('0');
  await expect(page.getByRole('heading',{name:'Результаты проверки',exact:true})).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link',{name:'Скачать отчёт',exact:true})).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(mode).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(mode).toHaveValue('update');
  await expect(count('Будет создано')).toHaveText('1');
  await expect(count('Будет обновлено')).toHaveText('1');
  await expect(count('Будет пропущено')).toHaveText('0');
  await capture(page,'reimport-preview','ru','import-round3');

  await language('en');
  await page.reload();
  await expect(page.getByRole('heading',{name:'Validation results',exact:true})).toBeVisible();
  const englishMode = page.getByRole('combobox',{name:'Matching source IDs',exact:true});
  await expect(englishMode).toHaveValue('create');
  await englishMode.press('ArrowDown');
  await expect(englishMode).toHaveValue('update');
  await expect(count('To update')).toHaveText('1');
  await capture(page,'reimport-preview','en','import-round3');

  const job = new URL(page.url()).searchParams.get('job')!;
  const run = page.waitForRequest(request => new URL(request.url()).pathname===endpoint+'/'+job+'/run' &&
    request.method()==='POST');
  await startImport(page,'en');
  expect((await run).postDataJSON()).toEqual({sourceMatches:'update'});
  const finished = await page.request.get(endpoint+'/'+job);
  expect(finished.status(),await finished.text()).toBe(200);
  expect(importJobSchema.parse(await finished.json())).toMatchObject({state:'completed',created:1,updated:1,skipped:0});
  const imported = await page.request.get('/api'+project+'/issues');
  expect(imported.status(),await imported.text()).toBe(200);
  const {items} = await imported.json() as {items:{key:string;title:string}[]};
  expect(items.map(({key,title}) => ({key,title})).sort((a,b) => a.key.localeCompare(b.key))).toEqual([
    {key:key+'-1',title:revised.title},
    {key:key+'-2',title:another.title},
  ]);
});

test('a direct connection browses a paginated source and validates the selected board',async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const profile = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(profile.status()).toBe(200);
  const created = await page.request.post('/api/projects',{headers,data:{key:projectKey('DIR'),name:'Заявки поставщиков'}});
  expect(created.status(),await created.text()).toBe(201);
  const {id} = await created.json() as {id:string};
  const project = '/projects/'+id;
  const api = '/api'+project+'/imports';
  const jobId = '742ba91a-11fe-4187-9a89-927172c02abd';
  const updatedJobId = '1859f5df-80a1-4484-9110-c151e4cc7298';
  const connectionId = '77a8b436-7074-49ee-b10f-6e32b844aa95';
  const rejectedConnectionId = '725c4303-1301-4839-a78b-d3031f2cb078';
  const token = 'local-test-provider-access-token';
  const ready = {
    id:jobId,mode:'preview',state:'ready',processed:0,total:2,created:0,updated:0,skipped:0,errorCode:null,
    sourceValues:[{index:1,values:['склад'],truncated:false}],
    sourceWarnings:[{row:2,issueKey:'DOCK-82'}],
    report:{columns:['title','labels'],total:2,valid:2,problemCount:0,problems:[],
      entities:{projects:0,users:0,components:0,versions:0,links:0,comments:0,worklogs:0}},
  };
  await page.route('**'+api+'/connections',async route => {
    const input = route.request().postDataJSON() as {token: string};
    if (input.token === 'invalid-test-token') {
      await route.fulfill({status:201,json:{id:rejectedConnectionId,provider:'trello'}});
      return;
    }
    expect(input).toMatchObject({provider:'trello',account:'local-trello-key',token});
    await route.fulfill({status:201,json:{id:connectionId,provider:'trello'}});
  });
  await page.route('**'+api+'/connections/'+rejectedConnectionId+'/sources**',route =>
    route.fulfill({status:422,json:{error:{code:'IMPORT_PROVIDER_AUTH',message:'Provider denied credentials'}}}));
  await page.route('**'+api+'/connections/'+rejectedConnectionId,async route => {
    expect(route.request().method()).toBe('DELETE');
    await route.fulfill({status:204});
  });
  await page.route('**'+api+'/connections/'+connectionId+'/sources**',async route => {
    const params = new URL(route.request().url()).searchParams;
    const first = [{id:'warehouse-workspace',name:'Складские операции',selectable:false}];
    const boards = [{id:'first-board',name:'Расходные накладные',selectable:true}];
    const next = [{id:'target-board',name:'Электронные заявки',selectable:true}];
    const items = params.has('cursor') ? next : params.has('parent') ? boards : first;
    const nextCursor = params.has('parent') && !params.has('cursor') ? 'local-next-page' : null;
    await route.fulfill({json:{items,nextCursor}});
  });
  await page.route('**'+api+'/jobs/remote',async route => {
    const payload = route.request().postDataJSON() as {options: {mapping?: unknown}};
    expect(payload).toMatchObject({connectionId,sourceId:'target-board',options:{format:'json',mode:'preview'}});
    expect(route.request().postData()).not.toContain(token);
    if (payload.options.mapping) expect(payload.options.mapping).toMatchObject({columns:[
      {index:0,header:'title',field:'title'},
      {index:1,header:'labels',field:'labels',values:[{from:'склад',to:'поставки склада'}]},
    ]});
    await route.fulfill({status:202,json:payload.options.mapping ? {...ready,id:updatedJobId} : ready});
  });
  let status = ready;
  await page.route('**'+api+'/jobs/'+jobId,route => route.fulfill({json:status}));
  await page.route('**'+api+'/jobs/'+updatedJobId,route => route.fulfill({json:{...status,id:updatedJobId}}));
  await page.route('**'+api+'/jobs/'+updatedJobId+'/run',async route => {
    status = {...ready,id:updatedJobId,mode:'import',state:'completed',processed:2,created:1,skipped:1};
    await route.fulfill({status:202,json:status});
  });

  for (const language of ['ru','en'] as const) {
    if (language === 'en') {
      const english = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}});
      expect(english.status()).toBe(200);
      status = ready;
    }
    const english = language === 'en';
    await page.goto(project+'/settings/import');
    const method = page.getByRole('radio',{name:english ? 'API connection' : 'Подключение по API',exact:true});
    await method.check();
    const provider = page.getByLabel(english ? 'Source service' : 'Сервис-источник',{exact:true});
    await provider.selectOption('trello');
    await capture(page,'remote-connect',language,'import-round2');
    const account = page.getByLabel(english ? 'Trello API key' : 'Ключ API Trello',{exact:true});
    await account.fill('local-trello-key');
    const credential = page.getByLabel(english ? 'Access token' : 'Токен доступа',{exact:true});
    const connect = page.getByRole('button',{name:english ? 'Connect' : 'Подключиться',exact:true});
    if (!english) {
      await credential.fill('invalid-test-token');
      await connect.press('Enter');
      await expect(page.getByRole('alert')).toContainText('Сервис отклонил учётные данные.');
      await expect(credential).toHaveCount(0);
      await page.getByRole('button',{name:'Отключить',exact:true}).press('Enter');
      await expect(provider).toBeFocused();
      await account.fill('local-trello-key');
    }
    await credential.fill(token);
    await connect.press('Enter');
    await page.getByRole('button',{name:'Складские операции',exact:true}).press('Enter');
    const sourceHeading = page.getByRole('heading',{name:'Складские операции',exact:true});
    await expect(sourceHeading).toBeFocused();
    await page.getByRole('button',{name:english ? 'Show more sources' : 'Показать ещё источники',exact:true}).press('Enter');
    const board = page.getByRole('radio',{name:'Электронные заявки',exact:true});
    await expect(board).toBeFocused();
    await board.check();
    await expect(credential).toHaveCount(0);
    await expect(page).not.toHaveURL(new RegExp(token));
    await capture(page,'remote-source',language,'import-round2');
    await submit(page,api+'/jobs/remote',english ? 'Validate data' : 'Проверить данные');
    const report = page.getByRole('heading',{name:english ? 'Validation results' : 'Результаты проверки',exact:true});
    await expect(report).toBeFocused();
    await expect(page.getByRole('link',{name:'DOCK-82',exact:true})).toHaveAttribute('href','/browse/DOCK-82');
    await capture(page,'remote-preview',language,'import-round2');
    const editMapping = page.getByText(english ? 'Change field mapping' : 'Изменить сопоставление полей',{exact:true});
    if (!english) {
      await page.getByRole('radio',{name:'Расходные накладные',exact:true}).check();
      await expect(page.getByRole('button',{name:'Начать импорт',exact:true})).toHaveCount(0);
      await board.check();
      await submit(page,api+'/jobs/remote','Проверить данные');
      await editMapping.press('Enter');
      const labelField = page.getByLabel('Поле для столбца 2: Метки',{exact:true});
      const labelMapping = page.getByRole('listitem').filter({has:labelField});
      await labelMapping.getByText('Замены значений',{exact:true}).press('Enter');
      await labelMapping.getByLabel('Значения из источника',{exact:true}).selectOption({label:'склад'});
      await labelMapping.getByLabel('Значение после замены',{exact:true}).fill('поставки склада');
      await expect(page.getByRole('button',{name:'Начать импорт',exact:true})).toBeDisabled();
      await capture(page,'remote-mapping',language,'import-round2');
      expect(await submit(page,api+'/jobs/remote','Проверить с этим сопоставлением')).toBe(updatedJobId);
      await expect(report).toBeFocused();
      await startImport(page);
    } else {
      await editMapping.press('Enter');
      const labelField = page.getByLabel('Field for column 2: Labels',{exact:true});
      const labelMapping = page.getByRole('listitem').filter({has:labelField});
      await labelMapping.getByText('Value replacements',{exact:true}).press('Enter');
      await capture(page,'remote-mapping',language,'import-round2');
    }
    await page.reload();
    await expect(method).toBeChecked();
    if (english) await expect(report).toBeVisible();
    else await expect(page.getByText('Импорт завершён',{exact:true})).toBeVisible();
  }
});

test('a direct connection from administration validates its Taskcup destination',async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const connectionId = '242d2bdd-022d-4e51-b920-b6839a838aff';
  const project = {key:projectKey('DST'),name:'Претензии к доставке'};
  const job = {
    id:'992fde7f-88cf-437e-988a-e5cbf9df0602',mode:'preview',state:'ready',processed:0,total:2,created:0,updated:0,skipped:0,
    errorCode:null,sourceValues:[],sourceWarnings:[],report:{columns:['title'],total:2,valid:2,problemCount:0,problems:[],
      entities:{projects:1,users:0,components:0,versions:0,links:0,comments:0,worklogs:0}},
  };
  await page.route('**/api/imports/connections',route => route.fulfill({status:201,json:{id:connectionId,provider:'github'}}));
  await page.route('**/api/imports/connections/'+connectionId+'/sources**',route => route.fulfill({
    json:{items:[{id:'transport/complaints',name:'Заявки транспортного отдела',selectable:true}],nextCursor:null},
  }));
  await page.route('**/api/imports/jobs/remote',async route => {
    expect(route.request().postDataJSON()).toMatchObject({connectionId,sourceId:'transport/complaints',destination:project});
    await route.fulfill({status:202,json:job});
  });
  await page.route('**/api/imports/jobs/'+job.id,route => route.fulfill({json:job}));

  for (const language of ['ru','en'] as const) {
    const profile = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}});
    expect(profile.status()).toBe(200);
    const english = language === 'en';
    await page.goto('/admin/import');
    await page.getByRole('radio',{name:english ? 'API connection' : 'Подключение по API',exact:true}).check();
    await page.getByLabel(english ? 'Source service' : 'Сервис-источник',{exact:true}).selectOption('github');
    await page.getByLabel(english ? 'Access token' : 'Токен доступа',{exact:true}).fill('local-github-token');
    await page.getByRole('button',{name:english ? 'Connect' : 'Подключиться',exact:true}).press('Enter');
    await page.getByRole('radio',{name:'Заявки транспортного отдела',exact:true}).check();
    const button = english ? 'Validate data' : 'Проверить данные';
    await expect(page.getByRole('button',{name:button,exact:true})).toBeDisabled();
    await page.getByLabel(english ? 'Taskcup project key' : 'Ключ проекта Taskcup',{exact:true}).fill(project.key.toLowerCase());
    await page.getByLabel(english ? 'New project name' : 'Название нового проекта',{exact:true}).fill(project.name);
    await capture(page,'admin-remote-destination',language,'import-round2');
    await submit(page,'/api/imports/jobs/remote',button);
    await expect(page.getByRole('heading',{name:english ? 'Validation results' : 'Результаты проверки',exact:true})).toBeFocused();
  }
});
