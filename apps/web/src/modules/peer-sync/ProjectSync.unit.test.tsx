// @vitest-environment jsdom
import {act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {MemoryRouter,Outlet,Route,Routes} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {get,page,send} from '../../client';
import {Language} from '../../i18n';
import {ConnectedSites} from './Project';

vi.mock('../../client',async load=>({...await load<typeof import('../../client')>(),get:vi.fn(),page:vi.fn(),send:vi.fn()}));

const site={id:'warehouse',provider:'jira-cloud',name:'Склад',baseUrl:'https://warehouse.example',available:true,projectSync:true};
const project={id:'10000',key:'SHOP',name:'Заказы'};
const choices={statuses:[],types:[],priorities:[],people:[]};
const preview={project,options:choices,targets:choices,keyOccupied:false,problems:[],counts:{issues:35,comments:0,worklogs:0,people:0,attachments:1}};
const pass={state:'running',phase:'snapshot',processed:7,direction:'inbound',projectId:'target',problems:[]};
const base='/projects/main';
const path=base+'/peer-sites/'+site.id+'/project-sync';
let host:HTMLDivElement;
let root:Root;
const button=(text:string)=>[...host.querySelectorAll('button')].find(item=>item.textContent===text);
const click=(text:string)=>act(async()=>button(text)!.click());
const render=()=>act(async()=>root.render(<Language value="ru"><MemoryRouter><Routes>
  <Route element={<Outlet context={{base,project:{id:'main',actions:['peer-sync.manage']}}}/>}>
    <Route index element={<ConnectedSites/>}/>
  </Route>
</Routes></MemoryRouter></Language>));

beforeEach(()=>{
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.stubGlobal('CSS',{escape:(value:string)=>value});
  HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  HTMLDialogElement.prototype.close=function(){this.open=false;};
  host=document.createElement('div');
  document.body.append(host);
  root=createRoot(host);
  vi.mocked(page).mockImplementation(async url=>({items:url.endsWith('/peer-sites')?[site]:[],nextCursor:null}));
  vi.mocked(get).mockImplementation(async url=>{
    if (url.endsWith('/issue-options')) return {statuses:[],priorities:[]};
    if (url.endsWith('/sync')) return {configuration:{version:1,enabled:false,authentication:'token',authorization:'configured'}};
    if (url.endsWith('/projects')) return {items:[project],next:null};
    if (url.endsWith('/passes')) return {items:[],next:null};
    return {pass:null};
  });
});

afterEach(()=>{
  act(()=>root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function selectProject() {
  await render();
  await click('Перенести проект');
  const select=host.querySelector<HTMLSelectElement>('dialog select')!;
  await act(async()=>{
    select.value=project.id;
    select.dispatchEvent(new Event('change',{bubbles:true}));
  });
}

it('site card opens the running import with the correct project selected',async()=>{
  vi.mocked(get).mockImplementation(async url=>{
    if (url===path+'/passes') return {items:[{...project,state:'running',phase:'snapshot',scanned:7,snapshotTotal:35},
      {...project,key:'OPS',id:'10001',state:'authorization',phase:'changes'}],next:null};
    if (url===path+'/status?remoteProject=10000') return {pass};
    return {items:[],next:null};
  });
  await render();
  expect(host.textContent).toContain('SHOP · Снимок 7 из 35');
  expect(host.textContent).toContain('OPS · Требуется авторизация');
  expect(button('Переносы проектов')).toBeDefined();
  await click('SHOP · Снимок 7 из 35');
  expect(host.querySelector<HTMLSelectElement>('dialog select')?.value).toBe(project.id);
  expect(host.querySelector('dialog')?.textContent).toContain('Обработано задач: 7');
  expect(button('Переносы проектов')).toBeDefined();
  await act(async()=>host.querySelector<HTMLButtonElement>('dialog header button')!.click());
  expect(document.activeElement).toBe(button('SHOP · Снимок 7 из 35'));
});

it('site card polls every three seconds until the last running import pauses',async()=>{
  vi.useFakeTimers();
  let requests=0;
  vi.mocked(get).mockImplementation(async()=>({items:[{...project,phase:'changes',state:++requests===1?'running':'paused'}],next:null}));
  await render();
  expect(host.textContent).toContain('SHOP · Догрузка изменений');
  await act(async()=>{await vi.advanceTimersByTimeAsync(2999);});
  expect(requests).toBe(1);
  await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
  expect(host.textContent).toContain('SHOP · Пауза');
  await act(async()=>{await vi.advanceTimersByTimeAsync(9000);});
  expect(requests).toBe(2);
});

it('saving site sync closes the dialog and confirms the save on the directory',async()=>{
  await render();
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-site-action="sync"]')!.click());
  await click('Сохранить');
  expect(send).toHaveBeenCalledOnce();
  expect(host.querySelector('dialog')).toBeNull();
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Изменения сохранены');
});

it('preview explains the wait while the source is being read',async()=>{
  await selectProject();
  vi.mocked(send).mockReturnValue(new Promise(()=>{}));
  await click('Предпросмотр');
  expect(host.querySelector('dialog [role="status"]')?.textContent).toContain('Читаем проект из источника');
  expect(button('Предпросмотр')?.disabled).toBe(true);
});

it('start switches from preview to progress before the import request resolves',async()=>{
  await selectProject();
  vi.mocked(send).mockResolvedValueOnce(preview).mockReturnValueOnce(new Promise(()=>{}));
  await click('Предпросмотр');
  await click('Начать перенос');
  expect(host.querySelector('dialog [role="status"]')?.textContent).toContain('Начинаем перенос');
  expect(host.querySelector('.project-sync-counts')).toBeNull();
  expect(button('Начать перенос')).toBeUndefined();
  expect(send).toHaveBeenLastCalledWith(path+'/start','POST',expect.anything(),expect.objectContaining({snapshotTotal:35}));
});

it('a source without access marks warns before the transfer and asks to accept it',async()=>{
  vi.mocked(send).mockImplementation(async url=>url.endsWith('/preview')?{...preview,accessConfirmationRequired:true,accessUnmarked:true}:{pass});
  await selectProject();
  await click('Предпросмотр');
  expect(host.textContent).toContain('Источник не сообщает, какие записи и поля закрыты.');
  expect(host.textContent).toContain('Перенесётся всё, что доступно токену');
  expect(host.textContent).not.toContain('в исходном проекте нет закрытых задач');
  expect(button('Начать перенос')!.disabled).toBe(true);
  await act(async()=>host.querySelector<HTMLInputElement>('.project-sync-access-confirmation input')!.click());
  await click('Начать перенос');
  expect(vi.mocked(send).mock.calls.find(([url])=>url.endsWith('/start'))?.[3]).toMatchObject({confirmUnrestricted:true});
});

it('a source with unreported issue access keeps its own confirmation next to the warning',async()=>{
  vi.mocked(send).mockImplementation(async()=>({...preview,accessConfirmationRequired:true,accessUnmarked:true,problems:[{reason:'unknown-access',count:3}]}));
  await selectProject();
  await click('Предпросмотр');
  expect(host.textContent).toContain('Источник не сообщает, какие записи и поля закрыты.');
  expect(host.textContent).toContain('Подтверждаю, что в исходном проекте нет закрытых задач');
});

const option=(id:string,name=id)=>({id,name});
const boardPreview=(status:string|null,missing=false)=>({...preview,createClassifications:true,
  options:{...choices,statuses:status?[{id:status+':1',name:'Согласовано',suggested:null}]:[{id:'1',name:'Готово',suggested:null}],
    people:[{id:'51001',name:'Планировщик',suggested:null}]},
  targets:{...choices,statuses:[option('Закрыта')],people:[option('u1','Оператор')]},
  columns:[{id:'status',role:'status',subitem:false,selected:status,automatic:'status',...missing&&{missing},
    options:[option('status','Статус'),option('stage','Этап'),option('stage_2','Этап')]},
  {id:'dueDate',role:'dueDate',subitem:false,selected:null,automatic:null,options:[option('live','Запуск')]},
  {id:'sub:status',role:'status',subitem:true,selected:null,automatic:'sub:status',options:[option('sub:status','Статус')]}]});
const choose=(select:HTMLSelectElement,value:string)=>act(async()=>{
  select.value=value;
  select.dispatchEvent(new Event('change',{bubbles:true}));
});
const labelled=(text:string,within:ParentNode=host)=>{
  const label=[...within.querySelectorAll('label')].find(item=>item.textContent===text)!;
  return host.querySelector<HTMLSelectElement>('#'+label.htmlFor.replaceAll(':','\\:'))!;
};
const requests=(end:string)=>vi.mocked(send).mock.calls.filter(([url])=>url.endsWith(end)).map(call=>call[3]);

it('columns of the source are chosen before the transfer and the preview is read again for them',async()=>{
  vi.mocked(send).mockImplementation(async(url,_method,_schema,body)=>url.endsWith('/preview')
    ?boardPreview((body as {columns?:Record<string,string>}).columns?.status??null):{pass});
  await selectProject();
  await click('Предпросмотр');
  const group=[...host.querySelectorAll('fieldset')].find(item=>item.querySelector('legend')?.textContent==='Колонки источника')!;
  const status=labelled('Статус',group);
  expect([...status.options].map(item=>item.textContent)).toEqual(['Автоматически: Статус','Статус','Этап (stage)','Этап (stage_2)']);
  expect(labelled('Срок',group).options[0]!.textContent).toBe('Автоматически: колонка не найдена');
  expect([...host.querySelectorAll('legend')].map(item=>item.textContent)).toContain('Подзадачи');
  await act(async()=>host.querySelectorAll('.project-sync-mappings details').forEach(item=>{
    (item as HTMLDetailsElement).open=true;
    item.dispatchEvent(new Event('toggle'));
  }));
  await choose(labelled('Планировщик'),'u1');
  expect(button('Обновить предпросмотр')!.disabled).toBe(true);
  await choose(status,'stage');
  expect(requests('/preview')).toHaveLength(1);
  expect(button('Начать перенос')!.disabled).toBe(true);
  expect(host.querySelector('#'+button('Начать перенос')!.getAttribute('aria-describedby')!.replaceAll(':','\\:'))?.textContent)
    .toBe('Обновите предпросмотр, чтобы сопоставить значения выбранных колонок.');
  await click('Обновить предпросмотр');
  expect(requests('/preview').at(-1)).toEqual({remoteProject:project.id,columns:{status:'stage'}});
  expect(labelled('Статус',group).value).toBe('stage');
  expect(labelled('Планировщик').value).toBe('u1');
  expect(labelled('Согласовано')).toBeTruthy();
  await click('Начать перенос');
  expect(requests('/start')[0]).toMatchObject({mapping:{columns:{status:'stage'},people:{'51001':'u1'},statuses:{}}});
});

it('a chosen column that left the source is named, and the automatic one can be saved instead',async()=>{
  vi.mocked(get).mockImplementation(async url=>url.includes('/status')?{pass:{...pass,state:'failed'}}:
    url.endsWith('/projects')?{items:[project],next:null}:{items:[],next:null});
  vi.mocked(send).mockImplementation(async url=>url.endsWith('/preview')?{...boardPreview(null,true),mappingRevision:'a'.repeat(64)}:{pass});
  await selectProject();
  await click('Изменить сопоставление полей');
  const status=labelled('Статус');
  expect(status.value).toBe('');
  expect(host.querySelector('#'+status.getAttribute('aria-describedby')!.replaceAll(':','\\:'))?.textContent)
    .toBe('Выбранной колонки больше нет в источнике. Выберите другую.');
  await click('Сохранить сопоставление');
  expect(requests('/mapping')[0]).toMatchObject({mapping:{statuses:{}}});
  expect((requests('/mapping')[0] as {mapping:object}).mapping).not.toHaveProperty('columns');
});

it('the report says how long a description is and how much the source accepts',async()=>{
  vi.mocked(get).mockImplementation(async url=>url.includes('/report')?{next:null,items:[{reason:'writeback-failed',kind:'issue',sourceId:'9120000001',
    issueKey:null,issueUrl:null,size:null,warnings:['description:too-long:2429:2000','title:rejected']}]}:
    url.includes('/status')?{pass:{...pass,direction:'both',problems:[{reason:'writeback-failed',count:1}]}}:
    url.endsWith('/projects')?{items:[project],next:null}:{items:[],next:null});
  await selectProject();
  await click('Список проблем');
  expect(host.querySelector('.project-sync-losses')?.textContent).toMatch(/Описание слишком длинное: знаков — 2\s429, источник принимает до 2\s000\./u);
  expect(host.querySelector('.project-sync-warning-codes')?.textContent).toBe('title:rejected');
});

it.each([
  [{everySeconds:2592},/Интервал обновления из источника: 44 минуты\. Он зависит от суточного лимита запросов вашего тарифа\./u,/исчерпан/u],
  [{everySeconds:5185,pausedUntil:'2026-12-18T00:01:00.000Z'},/Суточный лимит запросов к источнику исчерпан\. Обновление продолжится 18 дек\. 2026/u,/секунд/u],
] as const)('the settings say how often a source with a daily limit of calls is read, and until when an exhausted limit holds it',async(refresh,shown,hidden)=>{
  vi.mocked(get).mockImplementation(async url=>url.includes('/status')?{pass:{...pass,refresh}}:
    url.endsWith('/projects')?{items:[project],next:null}:{items:[],next:null});
  await selectProject();
  expect(host.textContent).toMatch(shown);
  expect(host.textContent).not.toMatch(hidden);
});

it('shows the source title and how to resume sync in the conflict report',async()=>{
  vi.mocked(get).mockImplementation(async url=>url.includes('/report')?{next:null,items:[{reason:'conflict',kind:'issue',sourceId:'9120000001',
    issueKey:null,issueUrl:null,size:null,warnings:['title'],sourceValues:{title:'Dispatch postponed'}}]}:
    url.includes('/status')?{pass:{...pass,direction:'both',problems:[{reason:'conflict',count:1}]}}:
    url.endsWith('/projects')?{items:[project],next:null}:{items:[],next:null});
  await selectProject();
  await click('Список проблем');
  const row=host.querySelector('.project-sync-losses li')?.textContent;
  expect(row).toContain('Dispatch postponed');
  expect(row).toContain('Значения различаются. Чтобы возобновить обмен этим полем, укажите одинаковое значение в Taskcup и в источнике.');
});

it.each([['issues',['35+','0+','1+','0+','0+'],undefined],['details',['35','0+','1+','0+','0+'],35]] as const)(
  'a preview of a part of the project marks what it did not count to the end: %s',async(partial,shown,total)=>{
    vi.mocked(send).mockImplementation(async url=>url.endsWith('/preview')?{...preview,partial,problems:[{reason:'preview-limit',count:1}]}:{pass});
    await selectProject();
    await click('Предпросмотр');
    expect([...host.querySelectorAll('.project-sync-counts dd')].map(cell=>cell.textContent)).toEqual(shown);
    expect(host.textContent).toContain('предпросмотр прочитал часть проекта');
    await click('Начать перенос');
    const body=vi.mocked(send).mock.calls.find(([url])=>url.endsWith('/start'))![3] as {snapshotTotal?:number};
    expect(body.snapshotTotal).toBe(total);
  });

it('a person with an account whom the user leaves external is named in the request',async()=>{
  const people=[{id:'planner',name:'Мира',suggested:'u1'},{id:'driver',name:'Олег',suggested:null}];
  vi.mocked(send).mockImplementation(async url=>url.endsWith('/preview')?{...preview,options:{...choices,people},
    targets:{...choices,people:[{id:'u1',name:'Мира С.'}]}}:{pass});
  await selectProject();
  await click('Предпросмотр');
  const group=host.querySelector<HTMLDetailsElement>('.project-sync-mappings details')!;
  await act(async()=>{group.open=true;group.dispatchEvent(new Event('toggle'));});
  const select=host.querySelector<HTMLSelectElement>('[aria-label="Мира"] select')!;
  await act(async()=>{select.value='';select.dispatchEvent(new Event('change',{bubbles:true}));});
  await click('Начать перенос');
  expect(vi.mocked(send).mock.calls.find(([url])=>url.endsWith('/start'))![3]).toMatchObject({mapping:{people:{},externalPeople:['planner']}});
});

it('shows remaining detail recovery work in the existing transfer status',async()=>{
  const read=vi.mocked(get).getMockImplementation()!;
  vi.mocked(get).mockImplementation(async url=>url.includes('/status?')
    ?{pass:{...pass,phase:'changes',recoveryRemaining:37}}:read(url));
  await selectProject();
  expect(host.querySelector('dialog [role="status"]')?.textContent).toContain('Задач для повторной проверки — 37');
});

it('shows the reason and deadline of a source pause',async()=>{
  const read=vi.mocked(get).getMockImplementation()!;
  const sourceRetryAt='2027-01-03T11:24:00.000Z';
  vi.mocked(get).mockImplementation(async url=>url.includes('/status?')
    ?{pass:{...pass,phase:'changes',sourceRetryAt}}:read(url));
  await selectProject();
  expect(host.textContent).toContain('Источник попросил приостановить запросы до');
  expect(host.querySelector('time')?.dateTime).toBe(sourceRetryAt);
});

it.each([[3,true],[undefined,false]])('tells how many issues with unsent edits a removed connection leaves behind: %s',async(unsentIssues,shown)=>{
  const read=vi.mocked(get).getMockImplementation()!;
  vi.mocked(get).mockImplementation(async url=>url.endsWith('/removal')
    ?{pending:{relations:0,files:0,details:0,history:0},canForce:true,unsentIssues}:read(url));
  await render();
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-site-action="remove"]')!.click());
  const dialog=host.querySelector('dialog')!;
  expect(dialog.textContent!.includes('Задач с правками, которые не дошли до источника, — 3.')).toBe(shown);
  expect(dialog.querySelector<HTMLButtonElement>('.issue-delete-button')!.disabled).toBe(false);
});
