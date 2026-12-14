import {expect,projectKey,signIn,test,taskcupHeaders} from './fixtures';
import {captureScreen} from './screen-audit';
import {pdfPages} from '../apps/api/test/fixtures/zip';

const evidence = 'guard';
test.use({locale:'en-US',timezoneId:'UTC'});

test('DLP rules, retroscans, recognition settings and unchecked attachment marks fit both languages, widths and themes',async ({page,baseURL,administrator})=>{
  const session = await signIn(page.request,administrator,baseURL!);
  const headers = taskcupHeaders(baseURL!);
  const created = await page.request.post('/api/projects',{headers,data:{key:projectKey('GD'),name:'Склад запчастей'}});
  expect(created.status(),await created.text()).toBe(201);
  const {id:projectId} = await created.json() as {id:string};
  const issueResponse = await page.request.post('/api/projects/'+projectId+'/issues',{headers,data:{title:'Акты сверки поставщика'}});
  expect(issueResponse.status()).toBe(201);
  const {key} = await issueResponse.json() as {key:string};
  const uploaded = await page.request.post('/api/issues/'+key+'/attachments',{headers,
    multipart:{file:{name:'архив-поставщика.bin',mimeType:'application/octet-stream',buffer:Buffer.from([0,1,2,3,0,0,7,1,9,0,0,0,4,2])}}});
  expect(uploaded.status(),await uploaded.text()).toBe(201);
  const longPdf = await page.request.post('/api/issues/'+key+'/attachments',{headers,multipart:{file:{
    name:'Годовой акт сверки.pdf',mimeType:'application/pdf',
    buffer:pdfPages(Array.from({length:501},(_,index)=>'Manifest '+(index+1))),
  }}});
  expect(longPdf.status(),await longPdf.text()).toBe(201);
  await expect.poll(async()=>{
    const issue = await (await page.request.get('/api/issues/'+key)).json() as {extensions?:{attachmentScans?:Record<string,unknown>}};
    return Object.keys(issue.extensions?.attachmentScans ?? {}).length;
  },{timeout:20_000}).toBe(2);
  const alerts = await page.request.get('/api/admin/security-detect/alerts?kind=dlp');
  const {items} = await alerts.json() as {items:{id:string;issueKey:string}[]};
  const incident = items.find(item=>item.issueKey===key);
  expect(incident).toBeDefined();
  const alertPath = '/admin/security-detect/alerts/'+incident!.id;
  const rule = await page.request.post('/api/admin/security-detect/rules',{headers,data:{
    name:'Кодовое имя проекта',pattern:'проект[- ]?феникс',keywords:['совершенно секретно'],severity:'high',action:'notify',enabled:false,
  }});
  expect(rule.status(),await rule.text()).toBe(201);
  const scan = await page.request.post('/api/admin/security-detect/retroscans',{headers,data:{projectId}});
  expect(scan.status(),await scan.text()).toBe(201);
  // A retroscan queues the files again; their marks return with the new outcome.
  const {id:scanId} = await scan.json() as {id:string};
  await expect.poll(async()=>(await (await page.request.get('/api/admin/security-detect/retroscans/'+scanId)).json() as {state:string}).state,
    {timeout:60_000}).toBe('completed');
  await expect.poll(async()=>{
    const issue = await (await page.request.get('/api/issues/'+key)).json() as {extensions?:{attachmentScans?:Record<string,unknown>}};
    return Object.keys(issue.extensions?.attachmentScans ?? {}).length;
  },{timeout:20_000}).toBe(2);

  await page.goto('/browse/'+key);
  await expect(page.getByText('Не проверено: формат файла не поддерживается',{exact:true})).toBeVisible();
  await expect(page.getByText('Проверено частично (500 из 501 страницы)',{exact:true})).toBeVisible();
  await captureScreen(page,evidence,'attachment-mark');
  await page.goto(alertPath);
  await expect(page.getByText('Проверено частично (500 из 501 страницы)',{exact:true})).toBeVisible();
  await captureScreen(page,evidence,'partial-pdf-alert');
  await page.goto('/admin/security-detect/rules');
  await expect(page.getByRole('heading',{name:'Правила DLP',exact:true})).toBeVisible();
  await expect(page.getByRole('cell',{name:'Кодовое имя проекта'})).toBeVisible();
  await captureScreen(page,evidence,'rules');
  await page.getByRole('button',{name:'Новое правило',exact:true}).click();
  await page.getByLabel('Регулярное выражение',{exact:true}).fill('(a+)+$');
  await page.getByLabel('Название',{exact:true}).fill('Опасный шаблон');
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('Шаблон может работать слишком долго');
  await captureScreen(page,evidence,'rule-form');
  await page.goto('/admin/security-detect/retroscans');
  await expect(page.getByRole('heading',{name:'Сканирование существующих данных',exact:true})).toBeVisible();
  await expect(page.getByRole('cell',{name:'Склад запчастей'})).toBeVisible();
  await captureScreen(page,evidence,'retroscans');
  await page.goto('/admin/security-detect/settings');
  await expect(page.getByLabel('Распознавать текст на изображениях',{exact:true})).not.toBeChecked();
  await expect(page.getByLabel('Оповещать о частичной проверке документов',{exact:true})).toBeChecked();
  await captureScreen(page,evidence,'detection-settings');
  const profile = {name:administrator.name,theme:'system'};
  try {
    expect((await page.request.patch('/api/profile',{headers:session,data:{...profile,language:'en'}})).status()).toBe(200);
    for (const [path,name,heading] of [['/admin/security-detect/rules','rules','DLP rules'],
      ['/admin/security-detect/retroscans','retroscans','Scan existing content'],
      ['/admin/security-detect/settings','detection-settings','Detection settings'],['/browse/'+key,'attachment-mark',null]] as const) {
      await page.goto(path);
      if (heading) await expect(page.getByRole('heading',{name:heading,exact:true})).toBeVisible();
      else await expect(page.getByText('Not checked: unsupported file format',{exact:true})).toBeVisible();
      await captureScreen(page,evidence,name,['light','dark'],undefined,'en');
    }
    await page.goto('/admin/security-detect/rules');
    await page.getByRole('button',{name:'New rule',exact:true}).click();
    await page.getByLabel('Name',{exact:true}).fill('Unsafe pattern');
    await page.getByLabel('Regular expression',{exact:true}).fill('(a+)+$');
    await page.getByRole('button',{name:'Save changes',exact:true}).click();
    await expect(page.getByRole('alert')).toContainText('The pattern could run too long');
    await captureScreen(page,evidence,'rule-form',['light','dark'],undefined,'en');
    await page.goto(alertPath);
    await expect(page.getByText('Partially checked (500 of 501 pages)',{exact:true})).toBeVisible();
    await captureScreen(page,evidence,'partial-pdf-alert',['light','dark'],undefined,'en');
  } finally {
    await page.request.patch('/api/profile',{headers:session,data:{...profile,language:'ru'}});
  }
});
