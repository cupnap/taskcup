// @vitest-environment jsdom
import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {Plan, PlanCapacity, PlanDraftReview, PlanPlanning, PlanScenario} from '@taskcup/shared';
import {get, RequestError, send} from '../../client';
import {Language} from '../../i18n';
import {useSession} from '../../session';
import {ScheduleDialog} from './PlanActions';
import {ReviewDialog} from './PlanDraftDialogs';
import {PlanningView} from './Planning';

vi.mock('../../client', async original => ({
  ...(await original<typeof import('../../client')>()),
  get:vi.fn(),send:vi.fn(),
}));
vi.mock('../../session', () => ({useSession:vi.fn()}));

const plan:Plan = {
  id:'74752f09-45a3-4e8f-afba-0bcf15c8e9d2',ownerId:'5e2ac0bd-6f6e-4531-bb4f-8d894aeba88c',
  name:'График отгрузок',description:'',access:'private',version:1,canEdit:true,canManage:true,
  sources:[{kind:'project',id:'e3a7b45b-f357-463c-bc25-c879503381c5'}],shares:[],
  exclusions:{completedBeforeDays:null,typeIds:[],statusIds:[],issueIds:[]},
  defaultScenarioId:'c771af12-5f8a-488a-8f99-0d5f8ca0f504',defaultViewId:null,
};
const scenario:PlanScenario = {id:plan.defaultScenarioId,name:'Основной',isDefault:true,color:null,version:1};
const base = '/plans/' + plan.id;
const reviewPath = base + '/scenarios/' + scenario.id + '/drafts';
const draft = {
  issueId:'c41f22af-f76a-4009-943c-defa986a7dd4',key:'SHIP-22',title:'Сверить путевые листы',
  author:{id:plan.ownerId,name:'Пример Владельца'},patch:{storyPoints:8},before:{storyPoints:3},
  revision:'2029-05-09 07:00:00',conflict:true,canEdit:false,outsidePlan:true,draftKind:'update',
} satisfies PlanDraftReview['items'][number];
const updated = vi.fn();
const close = vi.fn();
let root:Root;
let host:HTMLDivElement;
const button = (text:string) => [...host.querySelectorAll('button')].find(node => node.textContent === text)!;

beforeEach(() => {
  vi.resetAllMocks();
  Reflect.set(globalThis,'IS_REACT_ACT_ENVIRONMENT',true);
  HTMLDialogElement.prototype.showModal = function() {this.open = true;};
  HTMLDialogElement.prototype.close = function() {this.open = false;};
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

it.each([
  {zone:'Europe/Athens',instant:'2029-07-15T21:30:00Z',start:'2029-07-16'},
  {zone:'America/Los_Angeles',instant:'2029-11-05T04:30:00Z',start:'2029-11-04'},
])('auto-schedule sends the current civil date in $zone',async ({zone,instant,start}) => {
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(new Date(instant));
  vi.mocked(useSession).mockReturnValue({user:{timeZone:zone}} as ReturnType<typeof useSession>);
  vi.mocked(send).mockResolvedValue({changes:[],unscheduled:[],truncated:false});
  await act(async () => root.render(<Language value="ru">
    <ScheduleDialog plan={plan} scenario={scenario} updated={updated} close={close}/>
  </Language>));
  await act(async () => button('Рассчитать').click());
  expect(send).toHaveBeenCalledExactlyOnceWith(base + '/auto-schedule','POST',expect.anything(),{
    start,overwrite:false,scenarioId:scenario.id,
  });
});

it('review shows the author and keeps an out-of-plan draft discardable',async () => {
  vi.mocked(get)
    .mockResolvedValueOnce({version:4,items:[draft],nextCursor:null})
    .mockResolvedValueOnce({version:5,items:[],nextCursor:null});
  vi.mocked(send).mockResolvedValue({version:5});
  await act(async () => root.render(<Language value="ru">
    <ReviewDialog plan={plan} scenario={scenario} updated={updated} close={close}/>
  </Language>));
  expect(host.textContent).toContain('Автор правки — Пример Владельца');
  expect(host.textContent).toContain('Задача вне плана');
  expect(host.querySelector('input[type="checkbox"]')).toHaveProperty('disabled',true);
  expect(button('Применить к задачам').disabled).toBe(true);
  expect(button('Отменить правку').disabled).toBe(false);
  await act(async () => button('Отменить правку').click());
  expect(send).toHaveBeenCalledExactlyOnceWith(reviewPath,'POST',expect.anything(),{
    version:4,edits:[{issueId:draft.issueId,revision:draft.revision,patch:null}],
  });
  expect(updated).toHaveBeenCalledExactlyOnceWith(5);
  expect(host.textContent).toContain('В этом сценарии пока нет черновых правок.');
  expect(document.activeElement?.textContent).toContain('Выберите правки');
});

it('review explains a save conflict when a referenced item becomes unavailable',async () => {
  vi.mocked(get).mockResolvedValue({
    version:4,items:[{...draft,canEdit:true,conflict:false,outsidePlan:false}],nextCursor:null,
  });
  vi.mocked(send).mockRejectedValue(new RequestError('PLAN_DRAFT_UNAVAILABLE',409));
  await act(async () => root.render(<Language value="en">
    <ReviewDialog plan={plan} scenario={scenario} updated={updated} close={close}/>
  </Language>));
  await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  await act(async () => button('Apply to work items').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    'A work item or a reference is no longer available. Refresh the changes and review the draft.',
  );
  expect(button('Refresh data')).toBeDefined();
  expect(close).not.toHaveBeenCalled();
});

it.each([
  {language:'ru' as const,texts:['Предшествующая задача заканчивается позже закреплённых дат','До закреплённого срока не хватает рабочих дней','Не хватает ёмкости']},
  {language:'en' as const,texts:['A predecessor ends after the fixed dates','Not enough working days before the fixed end date','Insufficient capacity']},
])('auto-schedule names the constraint that left work unscheduled in $language',async ({language,texts}) => {
  vi.mocked(useSession).mockReturnValue({user:{timeZone:'Europe/Athens'}} as ReturnType<typeof useSession>);
  vi.mocked(send).mockResolvedValue({changes:[],truncated:false,unscheduled:[
    {issueId:'0f1f8f5e-3f63-4d1f-9a40-0c3f0e0f8a11',key:'SHIP-31',reason:'dependencyDates'},
    {issueId:'4b2a5d61-7c9e-4c8e-b3f6-5a1d2e3f4a22',key:'SHIP-32',reason:'dueDate'},
    {issueId:'9d8c7b6a-5e4f-4a3b-8c2d-1e0f9a8b7c33',key:'SHIP-33',reason:'capacity'},
  ]});
  await act(async () => root.render(<MemoryRouter><Language value={language}>
    <ScheduleDialog plan={plan} scenario={scenario} updated={updated} close={close}/>
  </Language></MemoryRouter>));
  await act(async () => button(language === 'ru' ? 'Рассчитать' : 'Preview schedule').click());
  expect([...host.querySelectorAll('.plans-warning')].map(node => node.textContent)).toEqual(texts);
});

it.each([
  {language:'ru' as const, label:'Задач без спринта на этот период: 2', usage:'3 из 20'},
  {language:'en' as const, label:'2 unassigned issues during sprint', usage:'3 of 20'},
])('sprint capacity shows unassigned issues separately in $language', async ({language,label,usage}) => {
  const teamId = 'c41f22af-f76a-4009-943c-defa986a7dd4';
  const baseIteration = {teamId,capacity:null,start:'2029-05-07',end:'2029-05-18'};
  const loadedSprint = {...baseIteration,id:'74752f09-45a3-4e8f-afba-0bcf15c8e9d2',
    sprintId:'e3a7b45b-f357-463c-bc25-c879503381c5',name:'Приёмка на терминале'};
  const emptySprint = {...baseIteration,id:'c771af12-5f8a-488a-8f99-0d5f8ca0f504',
    sprintId:'9d8c7b6a-5e4f-4a3b-8c2d-1e0f9a8b7c33',name:'Следующий рейс',start:'2029-05-21',end:'2029-06-01'};
  const model:PlanPlanning = {
    version:1,canManage:false,allocations:[],releases:[],iterations:[loadedSprint,emptySprint],
    teams:[{id:teamId,name:'Диспетчеры порта',teamId:null,boardId:null,unit:'points',capacity:20,members:2,iterationDays:14}],
  };
  const capacity:PlanCapacity = {truncated:false,iterations:[loadedSprint,emptySprint].map(({id},index) => ({
    id,teamId,capacity:20,planned:index ? 0 : 3,allocated:0,unestimated:0,unassignedIssues:index ? 0 : 2,overloaded:false,people:[],
  }))};
  await act(async () => root.render(<MemoryRouter><Language value={language}>
    <PlanningView plan={plan} model={model} items={[]} capacity={capacity} view="capacity" updated={updated}/>
  </Language></MemoryRouter>));
  const [loaded,empty] = host.querySelectorAll('.plans-capacity-value');
  expect(loaded?.textContent).toContain(label);
  expect(loaded?.querySelector('label')?.textContent).toBe(usage);
  expect(loaded?.querySelector('meter')?.getAttribute('value')).toBe('3');
  expect(empty?.querySelector('small')).toBeNull();
});

it('sends only release links removed in the open form, with the version at opening',async () => {
  const versionId = crypto.randomUUID();
  const retainedIssue = crypto.randomUUID();
  const release = {id:crypto.randomUUID(),name:'Осенний рейс',start:null,end:null,versionIds:[versionId],issueIds:[draft.issueId,retainedIssue]};
  const model:PlanPlanning = {
    version:7,canManage:true,teams:[],iterations:[],allocations:[],releases:[release],
    versions:[{id:versionId,name:'Мост',projectKey:'SHIP',start:null,end:null,released:false}],
  };
  vi.mocked(get).mockResolvedValue({items:[],nextCursor:null});
  vi.mocked(send).mockRejectedValue(new RequestError('CONFLICT',409));
  const render = (snapshot:PlanPlanning) => act(async () => root.render(<MemoryRouter><Language value="ru">
    <PlanningView plan={plan} model={snapshot} items={[]} view="releases" updated={updated}/>
  </Language></MemoryRouter>));
  await render(model);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label^="Настроить"]')!.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Убрать «Задача»"]')!.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label^="Убрать"]')!.click());
  await render({...model,version:8,releases:[{...release,issueIds:[draft.issueId,retainedIssue,crypto.randomUUID()]}]});
  await act(async () => button('Сохранить').click());
  expect(send).toHaveBeenCalledExactlyOnceWith(base + '/planning','PUT',expect.anything(),{
    version:7,teams:[],iterations:[],allocations:[],releases:[{...release,issueIds:[],versionIds:[]}],
    removed:{releaseIssues:[{parentId:release.id,ids:[draft.issueId]}],releaseVersions:[{parentId:release.id,ids:[versionId]}]},
  });
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(updated).not.toHaveBeenCalled();
});
