import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {expect,projectKey,signIn,test,uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({actionTimeout:10_000});

const text={
  ru:{
    project:'Контроль поставок',template:'Акт приёмки',answer:'Доставка согласована',filterName:'Согласованные доставки',
    launch:'Экспорт ответов',templateAction:'Экспорт ответов формы «Акт приёмки»',recent:'Последний экспорт',
    scope:'Отбор задач',all:'Все задачи проекта',tql:'Запрос TQL',saved:'Сохранённый фильтр',
    form:'Шаблон формы',generate:'Подготовить XLSX',ready:'Файл готов',download:'Скачать XLSX',
  },
  en:{
    project:'Delivery control',template:'Receiving report',answer:'Delivery confirmed',filterName:'Confirmed deliveries',
    launch:'Export responses',templateAction:'Export responses for “Receiving report”',recent:'Latest export',
    scope:'Issue selection',all:'All project issues',tql:'TQL query',saved:'Saved filter',
    form:'Form template',generate:'Prepare XLSX',ready:'File ready',download:'Download XLSX',
  },
} as const;

for (const language of ['ru','en'] as const) test('project form export tracks a filtered spreadsheet and restores it after reload ('+language+')',
  async ({page,browser,administrator,baseURL})=>{
    test.setTimeout(120_000);
    const copy=text[language];
    const headers=await signIn(page.request,administrator,baseURL!);
    expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}})).status()).toBe(200);
    const key=projectKey('RECV');
    const project=await page.request.post('/api/projects',{headers,data:{key,name:copy.project}});
    expect(project.status(),await project.text()).toBe(201);
    const {id}=await project.json() as {id:string};
    const issue=await page.request.post('/api/projects/'+id+'/issues',{headers,data:{title:copy.answer}});
    expect(issue.status(),await issue.text()).toBe(201);
    const {typeId}=await issue.json() as {typeId:string};
    const fieldId=randomUUID();
    const form=await page.request.post('/api/projects/'+id+'/forms',{headers,data:{
      name:copy.template,typeId,fields:[{id:fieldId,label:copy.answer,kind:'text',mapping:'title',required:true}],
    }});
    expect(form.status(),await form.text()).toBe(201);
    const {id:templateId,version}=await form.json() as {id:string;version:number};
    const submission=await page.request.post('/api/forms/share/'+templateId,{headers,data:{version,answers:{[fieldId]:copy.answer}}});
    expect(submission.status(),await submission.text()).toBe(201);
    const q='project = '+key;
    const filter=await page.request.post('/api/query/filters',{headers,data:{name:copy.filterName,q}});
    expect(filter.status(),await filter.text()).toBe(201);
    const {id:filterId}=await filter.json() as {id:string};

    const settings='/projects/'+id+'/settings/forms';
    await page.goto(settings);
    const launch=page.getByRole('button',{name:copy.launch,exact:true});
    await launch.press('Enter');
    const dialog=page.getByRole('dialog',{name:copy.launch,exact:true});
    await expect(dialog.getByLabel(copy.form,{exact:true})).toBeFocused();
    await expect(dialog.getByLabel(copy.scope,{exact:true})).toHaveValue('all');
    await dialog.getByLabel(copy.scope,{exact:true}).selectOption('tql');
    await dialog.getByLabel(copy.tql,{exact:true}).fill(q);
    const shot=async(name:string)=>{
      const findings=await captureScreen(page,'forms-round2-export',name,['light','dark'],undefined,language);
      for (const finding of Object.values(findings)) {
        expect(finding.truncated).toEqual([]);
        expect(finding.nativeControls).toEqual([]);
      }
    };
    const generate=async(selection:{tql:string}|{templateId:string;filterId:string})=>{
      const [request]=await Promise.all([
        page.waitForRequest(req=>req.url().endsWith('/forms/exports') && req.method()==='POST'),
        dialog.getByRole('button',{name:copy.generate,exact:true}).press('Enter'),
      ]);
      expect(request.postDataJSON()).toEqual({language,...selection});
      await expect(dialog.getByRole('status')).toHaveText(copy.ready,{timeout:30_000});
    };
    await shot('query');
    await generate({tql:q});
    await page.keyboard.press('Escape');
    await expect(launch).toBeFocused();

    const template=page.getByRole('button',{name:copy.templateAction,exact:true});
    await template.press('Enter');
    await expect(dialog.getByLabel(copy.form,{exact:true})).toHaveValue(templateId);
    await dialog.getByLabel(copy.scope,{exact:true}).selectOption('saved');
    await dialog.getByLabel(copy.saved,{exact:true}).selectOption(filterId);
    await shot('template-filter');
    await generate({templateId,filterId});
    await shot('ready');
    const [download]=await Promise.all([
      page.waitForEvent('download'),dialog.getByRole('link',{name:copy.download,exact:true}).click(),
    ]);
    expect(await download.failure()).toBeNull();
    expect(download.suggestedFilename()).toMatch(/\.xlsx$/i);
    expect((await readFile((await download.path())!)).readUInt32LE(0)).toBe(0x04034b50);
    await page.keyboard.press('Escape');
    await expect(template).toBeFocused();
    await page.reload();
    const recent=page.getByRole('button',{name:copy.recent,exact:true});
    await expect(recent).toBeVisible();
    await shot('settings');
    await recent.press('Enter');
    await expect(dialog.getByRole('link',{name:copy.download,exact:true})).toBeVisible();

    const viewer=await browser.newContext({baseURL});
    try {
      const account={name:'Example Export Viewer',email:uniqueEmail('export-viewer'),password:'Export-Viewer-2026!'};
      const invite=await page.request.post('/api/invites',{headers,data:{name:account.name,email:account.email}});
      expect(invite.status(),await invite.text()).toBe(201);
      const {url,userId}=await invite.json() as {url:string;userId:string};
      expect((await viewer.request.post('/api/invites/accept',{headers,data:{
        token:new URL(url).searchParams.get('token'),password:account.password,
      }})).status()).toBe(204);
      expect((await page.request.post('/api/projects/'+id+'/members',{headers,data:{userId,role:'viewer'}})).status()).toBe(201);
      await signIn(viewer.request,account,baseURL!);
      const reader=await viewer.newPage();
      await reader.goto(settings);
      await expect(reader.getByRole('heading',{name:copy.template,exact:true})).toBeVisible();
      await expect(reader.getByRole('button',{name:text.ru.launch,exact:true})).toHaveCount(0);
      await expect(reader.getByRole('button',{name:text.en.launch,exact:true})).toHaveCount(0);
    } finally {
      await viewer.close();
    }
  });
