import {saveEvidenceScreenshot} from './screenshots';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Download, Locator, Page } from '@playwright/test';
import type { SiteBackup, SiteBackupSchedule, SiteMaintenanceSettings, SiteProjectStreamRecord, User } from '../packages/shared/src';
import { expect, owner, projectKey, signIn, signInOwner, test, uniqueEmail } from './fixtures';
import { projectExportChromiumArgs } from './project-export-proxy';

test.use({channel:'chromium',launchOptions:{args:projectExportChromiumArgs}});

async function capture(page: Page, heading: Locator, name: string, fullPage = true, language = 'ru') {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width,height:900});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await page.evaluate(()=>window.scrollTo(0,0));
      await expect.poll(()=>page.evaluate(()=>({
        fits:document.documentElement.scrollWidth<=innerWidth,
        color:getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits:true,color:theme});
      await expect(heading).toBeInViewport();
      await saveEvidenceScreenshot(page, 'site-export-'+name+'-'+language+'-'+width+'-'+theme+'.png', {animations:'disabled', fullPage});
    }
  }
}

test('opens backup administration, queues XML and saves a versioned schedule',async ({page,baseURL})=>{
  const headers = await signInOwner(page.request,baseURL!);
  const profile = await (await page.request.get('/api/profile')).json() as User;
  const setProfile = async (language:User['language'],theme:User['theme'])=>{
    expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,language,theme}})).status()).toBe(200);
  };
  const path = '/api/admin/site-export/schedule';
  const original = await (await page.request.get(path)).json() as SiteBackupSchedule;
  try {
    await setProfile('ru','system');
    await page.goto('/admin/site-export');
    const title = page.getByRole('heading',{name:'Резервные копии',exact:true});
    await expect(title).toBeVisible();
    await expect(page.getByRole('link',{name:'Резервные копии',exact:true})).toBeVisible();
    const history = page.getByRole('region',{name:'История копий'});
    const manual = page.getByRole('form',{name:'Создать копию'});
    await expect(history.getByText('Резервных копий пока нет')).toBeVisible();
    await manual.getByLabel('Формат копии').selectOption('xml');
    const queue = manual.getByRole('button',{name:'Поставить в очередь'});
    await queue.focus();
    await page.keyboard.press('Enter');
    await expect(history.getByText('В очереди',{exact:true})).toBeVisible();
    await expect(history.getByText('XML',{exact:true})).toBeVisible();

    const schedule = page.getByRole('form',{name:'Расписание'});
    await schedule.getByLabel('Создавать копии по расписанию').check();
    await schedule.getByLabel('Интервал, часов').fill('12');
    await schedule.getByLabel('Срок хранения, дней').fill('15');
    await schedule.getByLabel('Формат копии').selectOption('xml');
    await schedule.getByRole('button',{name:'Сохранить расписание'}).click();
    await expect(schedule.getByRole('status')).toContainText('Расписание сохранено');
    await expect(schedule.getByText('Следующий запуск')).toBeVisible();
    await page.getByText('Команды на сервере',{exact:true}).click();
    await expect(page.getByText(/make verify-backup BACKUP_FILE=/)).toBeVisible();
    await expect(page.getByText(/make restore-sandbox BACKUP_FILE=/)).toBeVisible();
    await capture(page,title,'backups');

    await setProfile('en','system');
    await page.reload();
    await expect(page.getByRole('heading',{name:'Backups',exact:true})).toBeVisible();
    await expect(page.getByRole('spinbutton',{name:'Interval, hours'})).toHaveValue('12');
  } finally {
    const saved = await (await page.request.get(path)).json() as SiteBackupSchedule;
    const {nextRunAt:_nextRunAt,...restore} = original;
    expect((await page.request.put(path,{headers,data:{...restore,revision:saved.revision}})).status()).toBe(200);
    await setProfile(profile.language,profile.theme);
  }
});

test('shows ready and interrupted backups and asks for explicit restore confirmation', async ({page,baseURL})=>{
  const headers = await signInOwner(page.request,baseURL!);
  const profile = await (await page.request.get('/api/profile')).json() as User;
  const backupId = '196da9aa-8bad-4d06-8e89-db38705cc711';
  const restoreId = '7260ad91-a887-4d84-ae98-361be0593119';
  const ready:SiteBackup = {
    id:backupId,format:'native',state:'ready',source:'manual',createdAt:'2026-11-28T08:45:00.000Z',
    startedAt:'2026-11-28T08:46:00.000Z',finishedAt:'2026-11-28T08:52:00.000Z',
    verifiedAt:'2026-11-28T08:51:00.000Z',sizeBytes:34_930_070,errorCode:null,encrypted:true,
  };
  const failed:SiteBackup = {
    ...ready,id:'61c87eb6-3e87-47f8-8aa6-137a364d8298',format:'xml',source:'scheduled',state:'failed',
    createdAt:'2026-11-27T09:45:00.000Z',startedAt:'2026-11-27T09:46:00.000Z',finishedAt:'2026-11-27T09:52:00.000Z',
    verifiedAt:null,sizeBytes:null,errorCode:'BACKUP_INTERRUPTED',encrypted:false,
  };
  let submits = 0;
  const restorePath = '/api/admin/site-export/backups/'+backupId+'/restore';
  await page.route('**/api/admin/site-export/backups?**',route=>route.fulfill({json:{items:[ready,failed],nextCursor:null}}));
  await page.route('**'+restorePath,route=>{
    submits++;
    expect(route.request().postDataJSON()).toEqual({confirmation:'RESTORE'});
    if (submits===1) return route.fulfill({status:409,json:{error:{code:'SITE_RESTORE_MAINTENANCE',message:'Enable maintenance'}}});
    return route.fulfill({status:202,json:{id:restoreId,backupId,state:'queued',errorCode:null}});
  });
  await page.route('**/api/admin/site-export/restores/'+restoreId,route=>route.fulfill({
    json:{id:restoreId,backupId,state:'completed',errorCode:null},
  }));
  try {
    expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'ru',theme:'system'}})).status()).toBe(200);
    await page.goto('/admin/site-export');
    const heading = page.getByRole('heading',{name:'Резервные копии',exact:true});
    const history = page.getByRole('region',{name:'История копий'});
    const restore = history.getByRole('button',{name:/^Восстановить копию за /});
    await expect(restore).toHaveCount(1);
    await expect(history.getByRole('link',{name:/^Скачать копию за /})).toHaveAttribute('href','/api/admin/site-export/backups/'+backupId+'/archive');
    await expect(history.getByText('Выполнение прервано. Запустите копирование снова.')).toBeVisible();
    await capture(page,heading,'ready-failed-backups');
    await restore.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog',{name:'Восстановить сайт'});
    const confirm = dialog.getByRole('button',{name:'Восстановить сайт'});
    await expect(confirm).toBeDisabled();
    await expect(dialog.getByRole('button',{name:'Отмена'})).toBeFocused();
    await capture(page,dialog.getByRole('heading'),'restore-confirmation',false);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(restore).toBeFocused();
    expect(submits).toBe(0);
    await restore.click();
    await dialog.getByRole('textbox',{name:'Подтверждение'}).fill('ВОССТАНОВИТЬ');
    await confirm.click();
    await expect(dialog.getByRole('alert')).toContainText('Перед восстановлением включите режим обслуживания.');
    await confirm.click();
    const progress = page.getByRole('region',{name:'Ход восстановления'});
    await expect(progress.getByRole('heading')).toBeFocused();
    await expect(progress).toContainText('Восстановление завершено');
    expect(submits).toBe(2);
  } finally {
    await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:profile.language,theme:profile.theme}});
  }
});

test('uploads a site archive from the admin dialog and resumes after a lost response',async ({page,baseURL})=>{
  const headers = await signInOwner(page.request,baseURL!);
  const profile = await (await page.request.get('/api/profile')).json() as User;
  const uploadPath = '/api/admin/site-export/restores/uploads';
  const bytes = Buffer.from('Зашифрованный архив другой копии для проверки веб-загрузки');
  let received = 0;
  let id = '';
  let starts = 0;
  let queued = 0;
  await page.route('**'+uploadPath,route=>{
    const body = route.request().postDataJSON() as {id:string;size:number};
    starts++;
    expect(body.size).toBe(bytes.length);
    if (id) expect(body.id).toBe(id);
    id = body.id;
    return route.fulfill({status:201,json:{id,received}});
  });
  await page.route(new RegExp(uploadPath+'/[^/]+\\?offset=0$'),route=>{
    expect(new URL(route.request().url()).pathname).toBe(uploadPath+'/'+id);
    expect(route.request().headers()['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    received = bytes.length;
    return route.abort('connectionreset');
  });
  await page.route('**'+uploadPath+'/*/finish',route=>{
    expect(route.request().postDataJSON()).toEqual({confirmation:'RESTORE'});
    queued++;
    return route.fulfill({status:202,json:{id,backupId:id,state:'queued',errorCode:null}});
  });
  await page.route('**/api/admin/site-export/restores/*',route=>{
    if (route.request().method()!=='GET') return route.fallback();
    return route.fulfill({json:{id,backupId:id,state:'completed',errorCode:null}});
  });
  try {
    expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'ru',theme:'system'}})).status()).toBe(200);
    await page.goto('/admin/site-export');
    const restore = page.getByRole('button',{name:'Восстановить из файла',exact:true});
    await restore.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog',{name:'Восстановить сайт'});
    const submit = dialog.getByRole('button',{name:'Восстановить сайт'});
    await expect(submit).toBeDisabled();
    await expect(dialog.getByRole('button',{name:'Отмена'})).toBeFocused();
    await dialog.getByTestId('site-restore-upload-file').setInputFiles({
      name:'резервная-копия-склада.tar.gz',mimeType:'application/octet-stream',buffer:bytes,
    });
    await expect(submit).toBeDisabled();
    await capture(page,dialog.getByRole('heading'),'restore-archive-upload',false);
    await dialog.getByRole('textbox',{name:'Подтверждение'}).fill('ВОССТАНОВИТЬ');
    await submit.click();
    await expect(dialog.getByRole('alert')).toContainText('Нет связи с сервером.');
    await submit.click();
    const progress = page.getByRole('region',{name:'Ход восстановления'});
    await expect(progress.getByRole('heading')).toBeFocused();
    await expect(progress).toContainText('Восстановление завершено');
    expect([starts,queued]).toEqual([2,1]);
  } finally {
    await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:profile.language,theme:profile.theme}});
  }
});

test('edits maintenance and blocks a regular browser session while administrator login remains available',async ({page,browser,baseURL})=>{
  const headers = await signInOwner(page.request,baseURL!);
  const currentProfile = await (await page.request.get('/api/profile')).json() as User;
  expect((await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const settingsPath = '/api/admin/site-export/maintenance';
  const original = await (await page.request.get(settingsPath)).json() as SiteMaintenanceSettings;
  const reader = await browser.newPage({baseURL,locale:'ru-RU'});
  try {
    const colleague = {name:'Дежурный логистики',email:uniqueEmail('backup-reader'),password:'Пароль-для-проверки-36'};
    const invitation = await page.request.post('/api/invites',{headers,data:{email:colleague.email,name:colleague.name}});
    expect(invitation.status(),await invitation.text()).toBe(201);
    const {url} = await invitation.json() as {url:string};
    const accepted = await reader.request.post('/api/invites/accept',{headers,data:{
      token:new URL(url).searchParams.get('token'),password:colleague.password,
    }});
    expect(accepted.status(),await accepted.text()).toBe(204);
    await signIn(reader.request,colleague,baseURL!);

    await page.goto('/admin/site-export/maintenance');
    const heading = page.getByRole('heading',{name:'Режим обслуживания',exact:true});
    await expect(heading).toBeVisible();
    await expect(page.getByRole('link',{name:'Режим обслуживания',exact:true})).toBeVisible();
    const message = 'Проверяем восстановление хранилища. Вернём доступ к задачам после 20:00.';
    const form = page.getByRole('form',{name:'Режим обслуживания'});
    await form.getByLabel('Включить режим обслуживания').check();
    await form.getByLabel('Сообщение для пользователей').fill(message);
    await form.getByRole('button',{name:'Сохранить режим'}).click();
    await expect(form.getByRole('status')).toContainText('Режим обслуживания сохранён');
    await expect(page.getByRole('region',{name:'Предпросмотр'})).toContainText(message);
    await capture(page,heading,'maintenance');

    await reader.goto('/projects');
    const status = reader.getByRole('heading',{name:'Режим обслуживания',exact:true});
    await expect(status).toBeFocused();
    await expect(reader.getByText(message,{exact:true})).toBeVisible();
    await capture(reader,status,'maintenance-blocked');
    await reader.getByRole('button',{name:'Войти как администратор',exact:true}).click();
    await expect(reader).toHaveURL(/\/login$/);
    await expect(reader.getByText(message,{exact:true})).toBeVisible();
    await signInOwner(reader.request,baseURL!);
    await reader.goto('/admin/site-export/maintenance');
    await expect(reader.getByRole('heading',{name:'Режим обслуживания',exact:true})).toBeVisible();
  } finally {
    const {revision} = await (await page.request.get(settingsPath)).json() as SiteMaintenanceSettings;
    expect((await page.request.put(settingsPath,{headers,data:{...original,revision}})).status()).toBe(200);
    await page.request.patch('/api/profile',{headers,data:{name:owner.name,language:currentProfile.language,theme:currentProfile.theme}});
    await reader.close();
  }
});

test('opens the project settings transfer page, exports an archive and validates it before import',async ({page,baseURL})=>{
  const headers = await signInOwner(page.request,baseURL!);
  async function createProject(prefix:string,name:string) {
    const response = await page.request.post('/api/projects',{headers,data:{key:projectKey(prefix),name}});
    expect(response.status(),await response.text()).toBe(201);
    return await response.json() as {id:string;key:string};
  }
  const sourceName = 'Подготовка запасов для зимней доставки';
  const source = await createProject('SRC',sourceName);
  const target = await createProject('DST','Копия конфигурации склада');
  const issue = await page.request.post('/api/projects/'+source.id+'/issues',{
    headers,data:{title:'Обновить номера ячеек складского журнала перед передачей дежурной смене'},
  });
  expect(issue.status(),await issue.text()).toBe(201);
  await page.goto('/projects/'+source.id+'/settings/site-export');
  const heading = page.getByRole('heading',{name:'Перенос проекта',exact:true});
  await expect(heading).toBeVisible();
  const settings = page.getByRole('navigation',{name:'Настройки проекта'});
  await expect(settings.getByRole('link',{name:'Перенос проекта',exact:true})).toBeVisible();
  await expect.poll(() => page.evaluate(async () => {
    const offline = await navigator.serviceWorker.getRegistration('/');
    return offline?.active?.state;
  })).toBe('activated');
  const fileDownload = page.waitForEvent('download');
  await page.getByText('Скачать проект',{exact:true}).click();
  const file = await fileDownload;
  expect(file.suggestedFilename()).toMatch(/\.(jsonl|ndjson)$/);
  expect(await page.evaluate(async () => {
    const archive = await navigator.serviceWorker.getRegistration('/project-archive-download/');
    return archive?.scope === location.origin + '/project-archive-download/';
  })).toBe(true);
  const formerAuthor = {id:randomUUID(),name:'Дежурный экспедитор',email:null};
  const archive = (await readFile(await file.path(),'utf8')).trimEnd().split('\n');
  archive.pop();
  const issueLine = archive.findIndex(line=>(JSON.parse(line) as SiteProjectStreamRecord).kind==='issue');
  const archivedIssue = JSON.parse(archive[issueLine]!) as SiteProjectStreamRecord;
  archive[issueLine] = JSON.stringify({...archivedIssue,data:{...archivedIssue.data,author:formerAuthor.id}});
  archive.push(JSON.stringify({kind:'user',data:formerAuthor}));
  archive.push(JSON.stringify({end:true,records:archive.length-1}));
  await page.goto('/projects/'+target.id+'/settings/site-export');
  await page.getByTestId('site-export-project-file').setInputFiles({
    name:file.suggestedFilename(),mimeType:'application/x-ndjson',buffer:Buffer.from(archive.join('\n')+'\n'),
  });
  let uploads = 0;
  const batches:unknown[] = [];
  await page.route('**/site-export/uploads',route=>{
    uploads++;
    return route.continue();
  });
  await page.route('**/site-export/uploads/*',async route=>{
    if (route.request().method()!=='PUT') return route.continue();
    batches.push(route.request().postDataJSON());
    if (batches.length!==1) return route.continue();
    const result = await route.fetch();
    expect(result.status(),await result.text()).toBe(200);
    return route.abort('connectionreset');
  });
  const inspect = page.getByRole('button',{name:'Проверить архив',exact:true});
  await inspect.click();
  await expect(page.getByRole('alert')).toContainText('Нет связи с сервером.');
  await page.getByRole('button',{name:'Продолжить загрузку',exact:true}).click();
  const preview = page.getByRole('region',{name:'Проверка архива'});
  await expect(preview).toContainText(sourceName);
  await expect(preview).toContainText('Архив совместим');
  await expect(preview.getByRole('heading')).toBeFocused();
  expect(uploads).toBe(1);
  expect(batches).toHaveLength(2);
  expect(batches[0]).toEqual(batches[1]);
  await page.getByText(/^Сопоставление пользователей/).click();
  const author = page.getByRole('group',{name:formerAuthor.name});
  const start = page.getByRole('button',{name:'Начать импорт',exact:true});
  await expect(author.getByRole('combobox',{name:'Способ сопоставления'})).toHaveValue('');
  await author.getByRole('combobox',{name:'Способ сопоставления'}).selectOption('existing');
  await expect(start).toBeDisabled();
  await author.getByRole('combobox',{name:'Способ сопоставления'}).selectOption('inactive');
  await page.setViewportSize({width:390,height:900});
  const importForm = page.getByRole('form',{name:'Импорт',exact:true});
  await expect.poll(()=>importForm.evaluate(form=>{
    const right = form.getBoundingClientRect().right;
    return [...form.children].every(child=>child.getBoundingClientRect().right<=right);
  })).toBe(true);
  await capture(page,heading,'project-transfer-people');
  const submitted = page.waitForRequest(request=>request.url().endsWith('/import') && request.method()==='POST');
  await start.click();
  expect((await submitted).postDataJSON()).toMatchObject({
    userMappings:[{sourceId:formerAuthor.id,choice:'inactive'}],
  });
  const progress = page.getByRole('region',{name:'Ход импорта'});
  await expect(progress.getByRole('heading')).toBeFocused();
  await expect(progress).toContainText('Импорт завершён');
});

test('reports an interrupted project export and downloads only after retry in ru and en',async ({page,baseURL})=>{
  const headers = await signInOwner(page.request,baseURL!);
  const profile = await (await page.request.get('/api/profile')).json() as User;
  const project = await page.request.post('/api/projects',{
    headers,data:{key:projectKey('RETRY'),name:'Проверка архивов склада'},
  });
  expect(project.status()).toBe(201);
  const {id,key} = await project.json() as {id:string;key:string};
  const path = '/projects/'+id+'/site-export/archive?mode=project&stream=true';
  const original = await page.request.get('/api'+path);
  expect(original.status()).toBe(200);
  const archive = (await original.text()).trimEnd().split('\n');
  archive.pop();
  archive.push(JSON.stringify({error:{code:'SITE_PROJECT_EXPORT_CHANGED',message:'Project changed'}}));
  const incomplete = archive.join('\n')+'\n';
  const downloads:Download[] = [];
  page.on('download',file=>downloads.push(file));
  const setProfile = async (language:User['language'],theme:User['theme'])=>{
    expect((await page.request.patch('/api/profile',{headers,data:{name:profile.name,language,theme}})).status()).toBe(200);
  };
  try {
    for (const [language,download,interrupted,retry,title] of [
      ['ru','Скачать проект','Выгрузка прервана из-за изменений в проекте.','Повторить выгрузку','Перенос проекта'],
      ['en','Download project','Export interrupted because the project changed.','Retry export','Project transfer'],
    ] as const) {
      await setProfile(language,'system');
      await page.goto('/projects/'+id+'/settings/site-export');
      expect(await page.evaluate(()=>typeof navigator.serviceWorker)).toBe('object');
      const start = page.getByText(download,{exact:true});
      const region = page.getByRole('region',{name:language==='ru' ? 'Экспорт' : 'Export',exact:true});
      const alert = region.getByRole('alert');
      const retryButton = region.getByRole('button',{name:retry,exact:true});
      const transferInterrupted = language==='ru'
        ? 'Скачивание архива прервалось. Скачайте архив заново.'
        : 'The project export was interrupted. Download a new archive.';
      for (const failure of ['changed','missing marker','invalid count','unknown marker version','network','api'] as const) {
        const before = downloads.length;
        const prefix = archive.slice(0,-1).join('\n')+'\n';
        const body = failure==='changed' ? incomplete
          : failure==='invalid count' ? prefix+'{"end":true,"records":7}\n'
          : failure==='unknown marker version' ? prefix+JSON.stringify({end:true,records:archive.length-2,version:2})+'\n'
          : prefix;
        await page.context().route('**/api'+path,route=>{
          if (failure==='network') return route.abort('connectionreset');
          if (failure==='api') return route.fulfill({status:409,json:{error:{code:'SITE_PROJECT_EXPORT_CHANGED',message:'Project changed'}}});
          return route.fulfill({status:200,body,headers:{'content-type':'application/x-ndjson',
            'content-disposition':'attachment; filename="taskcup-'+key+'-project.ndjson"'}});
        },{times:1});
        await start.press('Enter');
        await expect(alert).toContainText(failure==='changed' || failure==='api' ? interrupted : transferInterrupted);
        if (failure==='network' || failure==='api') expect(downloads).toHaveLength(before);
        for (const partial of downloads.slice(before)) expect(await partial.failure()).toBeTruthy();
        await expect(retryButton).toBeFocused();
        if (failure==='changed') await capture(page,page.getByRole('heading',{name:title,exact:true}),'project-export-interrupted',true,language);
        const saved = page.waitForEvent('download');
        await retryButton.press('Enter');
        const completed = await saved;
        expect(completed.suggestedFilename()).toBe('taskcup-'+key+'-project.ndjson');
        expect(await completed.failure()).toBeNull();
        expect(JSON.parse((await readFile(await completed.path(),'utf8')).trimEnd().split('\n').at(-1)!)).toMatchObject({end:true});
        await expect(start).toHaveAttribute('aria-disabled','false');
        await expect(region.getByRole('status')).toContainText(language==='ru'
          ? 'Проверьте архив в загрузках браузера.' : 'Check your browser downloads for the archive.');
        if (failure==='changed') await capture(page,page.getByRole('heading',{name:title,exact:true}),'project-export-browser',true,language);
        await expect(alert).toHaveCount(0);
      }
    }

    await page.getByTestId('site-export-project-file').setInputFiles({
      name:'incomplete.ndjson',mimeType:'application/x-ndjson',buffer:Buffer.from(incomplete),
    });
    await page.getByRole('button',{name:'Validate archive',exact:true}).click();
    await expect(page.getByRole('alert')).toContainText('Export interrupted because the project changed.');
  } finally {
    await setProfile(profile.language,profile.theme);
  }
});

test('downloads a native archive when the browser has no service worker',async ({page,baseURL})=>{
  const headers = await signInOwner(page.request,baseURL!);
  const created = await page.request.post('/api/projects',{
    headers,data:{key:projectKey('DIRECT'),name:'Опись поставок для выгрузки'},
  });
  expect(created.status()).toBe(201);
  const {id,key} = await created.json() as {id:string;key:string};
  await page.addInitScript(()=>Object.defineProperty(navigator,'serviceWorker',{value:undefined}));
  await page.goto('/projects/'+id+'/settings/site-export');
  const pending = page.waitForEvent('download');
  await page.getByRole('button',{name:/^(Скачать проект|Download project)$/}).press('Enter');
  const saved = await pending;
  expect(saved.suggestedFilename()).toBe('taskcup-'+key+'-project.ndjson');
  expect(await saved.failure()).toBeNull();
  expect(JSON.parse((await readFile(await saved.path(),'utf8')).trimEnd().split('\n').at(-1)!)).toMatchObject({end:true});
});
