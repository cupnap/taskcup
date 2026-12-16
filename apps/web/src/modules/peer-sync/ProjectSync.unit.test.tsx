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
