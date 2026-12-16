import {expect,projectKey,signIn,test} from './fixtures';
import {captureScreen} from './screen-audit';

test('managers confirm uncertain project access, inspect losses and review quarantined issues and files',async({page,baseURL,administrator})=>{
  test.setTimeout(120_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  const response=await page.request.post('/api/projects',{headers,data:{key:projectKey('BOX'),name:'Warehouse'}});
  expect(response.status()).toBe(201);
  const {id}=await response.json() as {id:string};
  const created=await page.request.post('/api/projects/'+id+'/issues',{headers,data:{title:'Check pallet labels'}});
  expect(created.status()).toBe(201);
  const {key}=await created.json() as {key:string};
  const directory='/projects/'+id+'/peer-sites';
  const site={id:'a4669ce8-cae4-4550-89a8-19aa20b9d1c5',name:'Warehouse Jira',provider:'jira-cloud',
    baseUrl:'https://warehouse.example.test',version:1,enabled:true,available:true,projectSync:true};
  const project={id:'10000',key:'SHOP',name:'Orders'};
  const api='/api'+directory+'/'+site.id+'/project-sync';
  const choices={statuses:[],types:[],priorities:[],people:[]};
  const preview={project,options:choices,targets:choices,keyOccupied:false,accessConfirmationRequired:true,
    counts:{issues:0,comments:0,attachments:0,worklogs:0,people:0},problems:[{reason:'attachment-size',count:1}]};
  const progress={phase:'changes',state:'running',direction:'inbound',processed:36,projectId:id,problems:preview.problems};
  let pass:typeof progress|null=null;
  let keptOpen=false,attachmentPending=true;
  const sourceUrl='https://warehouse.example.test/secure/attachment/file-1/Waybill.pdf';
  const sourceAccess=()=>({restricted:true,keptOpen,attachments:[
    ...attachmentPending?[{remoteId:'file-1',name:'Waybill.pdf',sourceUrl}]:[],
    {remoteId:'file-2',name:'Manifest.pdf'},
  ]});
  const actions:string[]=[];
  await page.route('**/api'+directory+'?**',route=>route.fulfill({json:{items:[site],nextCursor:null}}));
  await page.route('**'+api+'/**',async route=>{
    const url=new URL(route.request().url()),action=url.pathname.split('/').pop();
    switch (action) {
      case 'passes': return route.fulfill({json:{items:[],next:null}});
      case 'projects': return route.fulfill({json:{items:[project],next:null}});
      case 'status': return route.fulfill({json:{pass}});
      case 'preview': return route.fulfill({json:preview});
      case 'start':
        expect(route.request().postDataJSON()).toMatchObject({remoteProject:project.id,confirmUnrestricted:true});
        pass=progress;
        return route.fulfill({json:{pass}});
      case 'report': {
        const second=url.searchParams.has('cursor');
        const issueKey=second?'SHOP-2':'SHOP-1';
        const details=second?{reason:'invalid-record',kind:'comment',sourceId:'comment-2',size:null,warnings:['unknown-node:diagram']}:
          {reason:'attachment-size',kind:'attachment',sourceId:'file-1',size:32000000};
        const items=[{...details,issueKey,issueUrl:'https://warehouse.example.test/browse/'+issueKey},
          ...second?['retry','unconfirmed-absence'].map(reason=>({reason,kind:'issue',sourceId:'10022',issueKey:null,issueUrl:null,size:null})):[]];
        return route.fulfill({json:{items,next:second?null:'second'}});
      }
      case 'report.csv':
        return route.fulfill({body:'reason,issue_key\r\nattachment-size,SHOP-1\r\n',contentType:'text/csv',
          headers:{'content-disposition':'attachment; filename="project-transfer-report.csv"'}});
      default: throw new Error('Unexpected project transfer request');
    }
  });
  await page.route('**/api/issues/'+key+'/project-source-access**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if (path.endsWith('/keep-open')) {actions.push('keep-open');keptOpen=true;}
    if (path.endsWith('/open-attachment')) {
      expect(route.request().postDataJSON()).toEqual({remoteId:'file-1'});
      actions.push('open-attachment');
      attachmentPending=false;
    }
    return route.fulfill({json:sourceAccess()});
  });
  for (const language of ['en','ru'] as const) {
    const ru=language==='ru';
    const locale=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}});
    expect(locale.ok()).toBeTruthy();
    for (const width of [390,1440]) {
      const viewport={width,height:width===390?844:960};
      await page.setViewportSize(viewport);
      pass=null;
      keptOpen=false;
      attachmentPending=true;
      await page.goto(directory.replace('/peer-sites','/settings/peer-sites'));
      await page.getByRole('button',{name:ru?'Перенести проект':'Import project',exact:true}).click();
      const dialog=page.getByRole('dialog',{name:site.name});
      await dialog.getByLabel(ru?'Исходный проект':'Source project').selectOption(project.id);
      await dialog.getByRole('button',{name:ru?'Предпросмотр':'Preview',exact:true}).click();
      const start=dialog.getByRole('button',{name:ru?'Начать перенос':'Start import'});
      await expect(start).toBeDisabled();
      await captureScreen(page,'project-access','confirmation-'+width,['light'],undefined,language,{fullPage:false});
      await page.setViewportSize(viewport);
      await dialog.getByRole('checkbox',{name:ru?'Подтверждаю, что в исходном проекте нет закрытых задач':'I confirm the source project has no restricted issues'}).check();
      await start.click();
      await dialog.getByRole('button',{name:ru?'Список проблем':'View problems'}).click();
      const issue=dialog.getByRole('link',{name:'SHOP-1'});
      await expect(issue).toHaveAttribute('href','https://warehouse.example.test/browse/SHOP-1');
      await captureScreen(page,'project-access','report-'+width,['light'],undefined,language,{fullPage:false});
      await page.setViewportSize(viewport);
      await dialog.getByRole('button',{name:ru?'Следующая страница':'Next page'}).click();
      await expect(dialog.getByRole('link',{name:'SHOP-2'})).toBeVisible();
      await expect(dialog.getByText('unknown-node:diagram')).toBeVisible();
      await expect(dialog.getByText(ru?'Запись источника не удалось обработать':'Source record could not be processed')).toBeVisible();
      await expect(dialog.getByText(ru?'Перенос повторит попытку для этой записи':'Transfer will retry this record')).toBeVisible();
      const absence=dialog.getByText(ru?'Не удалось подтвердить, что запись исчезла из источника':
        'Could not confirm the record is missing from the source');
      await expect(absence).toBeVisible();
      await captureScreen(page,'project-access','report-reasons-'+width,['light'],()=>absence.scrollIntoViewIfNeeded(),language,{fullPage:false});
      await page.setViewportSize(viewport);
      const download=page.waitForEvent('download');
      await dialog.getByRole('button',{name:ru?'Скачать отчёт':'Download report'}).click();
      expect((await download).suggestedFilename()).toBe('project-transfer-report.csv');

      await page.goto('/browse/'+key);
      const access=page.getByRole('region',{name:ru?'Доступ к данным источника':'Source access'});
      await expect(access.getByText('Waybill.pdf')).toBeVisible();
      const jiraLink=access.getByRole('link',{name:ru?'Открыть в Jira':'View in Jira'});
      await expect(jiraLink).toHaveCount(1);
      await expect(jiraLink).toHaveAttribute('href',sourceUrl);
      await captureScreen(page,'project-access','issue-and-file-'+width,['light'],()=>access.scrollIntoViewIfNeeded(),language,{fullPage:false});
      await page.setViewportSize(viewport);
      await access.getByRole('button',{name:ru?'Оставить задачу открытой':'Keep issue open'}).click();
      await expect(access.getByText(ru?'Задача оставлена открытой в Taskcup.':'This issue stays open in Taskcup.')).toBeVisible();
      await access.getByRole('listitem').filter({hasText:'Waybill.pdf'}).getByRole('button',{name:ru?'Открыть доступ к файлу':'Make file visible'}).click();
      await expect(access.getByText('Waybill.pdf')).toHaveCount(0);
    }
  }
  expect(actions).toEqual(Array.from({length:4},()=>['keep-open','open-attachment']).flat());
});
