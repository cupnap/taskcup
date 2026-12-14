import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {PlanDependency, PlanIteration, PlanPlanning, PlanTeam, PlanWorkItem} from '@taskcup/shared';
import {capacityFor, createSchedule, type PlanningCalendars} from '../src/modules/plans/scheduling';

const calendars:PlanningCalendars = {
  site:{timeZone:'Europe/Athens',weekdays:[1,2,3,4,5],holidays:['2029-05-01']},boards:new Map(),hoursPerDay:8,
};
let sequence = 0;

function item(title:string, fields:Partial<PlanWorkItem> = {}):PlanWorkItem {
  const id = randomUUID();
  return {
    id,key:'DOCK-' + ++sequence,title,revision:'2029-01-01 00:00:00',canEdit:true,statusCategory:'todo',level:0,
    targetDates:{start:null,end:null},releases:[],sprintId:null,sprintBoardId:null,sprintStart:null,sprintEnd:null,
    start:null,end:null,estimate:null,originalEstimate:null,teamId:null,...fields,
  } as unknown as PlanWorkItem;
}

function planning(items:PlanWorkItem[], iterations:Omit<PlanIteration,'id'|'teamId'|'sprintId'|'capacity'>[] = [], capacity = 10):PlanPlanning {
  const team:PlanTeam = {
    id:randomUUID(),name:'Причальная бригада',teamId:null,boardId:null,unit:'points',capacity,members:1,iterationDays:7,
    issueIds:items.map(({id}) => id),
  };
  return {
    version:1,canManage:true,teams:[team],allocations:[],releases:[],
    iterations:iterations.map(iteration => ({...iteration,id:randomUUID(),teamId:team.id,sprintId:null,capacity:null})),
  };
}

const blocks = (from:PlanWorkItem, to:PlanWorkItem):PlanDependency =>
  ({id:randomUUID(),fromId:from.id,toId:to.id,fromKey:from.key,toKey:to.key,conflict:false});

test('capacity keeps work pinned to non-working days in the iteration its dates fall in', () => {
  const spanning = item('Приёмка парома со среды по воскресенье',{estimate:3,start:'2029-05-02',end:'2029-05-06'});
  const weekend = item('Покраска причала в выходные',{estimate:5,start:'2029-05-12',end:'2029-05-13'});
  const holiday = item('Дежурство в праздник',{estimate:2,start:'2029-05-01',end:'2029-05-01'});
  const outside = item('Работа после итераций',{estimate:7,start:'2029-06-02',end:'2029-06-03'});
  const resources = planning([spanning,weekend,holiday,outside],[
    {name:'Неделя 1',start:'2029-04-30',end:'2029-05-04'},
    {name:'Неделя 2',start:'2029-05-05',end:'2029-05-11'},
    {name:'Две недели',start:'2029-05-12',end:'2029-05-25'},
  ]);
  const loads = capacityFor(resources,[spanning,weekend,holiday,outside],calendars);
  assert.deepEqual(loads.map(({planned}) => planned),[5,0,5]);
});

test('sprint capacity counts assigned estimates and reports unassigned work separately', () => {
  const sprintId = randomUUID();
  const boardId = randomUUID();
  const assigned = item('Погрузка в спринте',{estimate:3,sprintId,sprintBoardId:boardId});
  const weekday = item('Подготовка в будни',{estimate:5,start:'2029-05-08',end:'2029-05-09'});
  const weekend = item('Инвентаризация в выходные',{estimate:8,start:'2029-05-12',end:'2029-05-13'});
  const other = item('Чужой спринт',{estimate:13,sprintId:randomUUID(),sprintBoardId:boardId,start:'2029-05-08',end:'2029-05-09'});
  const outside = item('Следующая неделя',{estimate:7,start:'2029-05-22',end:'2029-05-23'});
  const epic = item('Эпик со сроком в спринте',{level:1,estimate:20,start:'2029-05-08',end:'2029-05-09'});
  const subtask = item('Подзадача в спринте',{level:-1,sprintId,sprintBoardId:boardId});
  const items = [assigned,weekday,weekend,other,outside,epic,subtask];
  const resources = planning(items,[{name:'Спринт 7',start:'2029-05-07',end:'2029-05-18'}],20);
  resources.teams[0]!.boardId = boardId;
  resources.iterations[0]!.sprintId = sprintId;
  const [load] = capacityFor(resources,items,calendars);
  assert.equal(load!.planned,3);
  assert.equal(load!.unassignedIssues,2);
  assert.equal(load!.unestimated,0);
});

test('auto-scheduling reports the constraint that prevents a schedule', () => {
  const pinnedBefore = item('Предшественник до пятницы',{estimate:1,targetDates:{start:'2029-04-30',end:'2029-05-04'},end:'2029-05-04'});
  const dueSaturday = item('Срок в субботу после предшественника',{estimate:1,targetDates:{start:null,end:'2029-05-05'}});
  const startsEarly = item('Закреплённый старт раньше конца предшественника',{estimate:1,targetDates:{start:'2029-05-02',end:null}});
  const undatedBefore = item('Предшественник без дат');
  const afterUndated = item('Ждёт предшественника без дат',{estimate:1});
  const weekendWindow = item('Срок в воскресенье при старте в субботу',{estimate:2,targetDates:{start:null,end:'2029-05-06'}});
  const noEstimate = item('Без оценки и без дат');
  const dated = item('Без оценки, но с датами спринта',{sprintStart:'2029-05-07',sprintEnd:'2029-05-11',targetDates:{start:null,end:'2029-05-06'}});
  const overloaded = item('Больше ёмкости до срока',{estimate:40,targetDates:{start:null,end:'2029-05-11'}});
  const fits = item('Помещается до срока',{estimate:2,targetDates:{start:null,end:'2029-05-08'}});
  const all = [pinnedBefore,dueSaturday,startsEarly,undatedBefore,afterUndated];
  const dependencies = [blocks(pinnedBefore,dueSaturday),blocks(pinnedBefore,startsEarly),blocks(undatedBefore,afterUndated)];
  const reasons = (result:ReturnType<typeof createSchedule>) =>
    Object.fromEntries(result.unscheduled.map(({key,reason}) => [key,reason]));
  const chained = createSchedule({start:'2029-04-30',overwrite:false,issueIds:[dueSaturday.id,startsEarly.id,afterUndated.id]},
    planning(all),all,dependencies,calendars,false);
  assert.deepEqual(reasons(chained),{
    [dueSaturday.key]:'dependencyDates',[startsEarly.key]:'dependencyDates',[afterUndated.key]:'dependency',
  });
  const windows = [weekendWindow,noEstimate,dated,overloaded,fits];
  const weekend = createSchedule({start:'2029-05-05',overwrite:false},planning(windows),windows,[],calendars,false);
  assert.deepEqual(reasons(weekend),{
    [weekendWindow.key]:'dueDate',[noEstimate.key]:'noEstimate',[dated.key]:'dueDate',[overloaded.key]:'capacity',
  });
  assert.deepEqual(weekend.changes.map(({key,patch}) => [key,patch]),[[fits.key,{start:'2029-05-07',end:'2029-05-08'}]]);
  const free = createSchedule({start:'2029-04-30',overwrite:false,issueIds:[dueSaturday.id]},planning(all),all,[],calendars,false);
  assert.deepEqual(free.unscheduled,[]);
  assert.deepEqual(free.changes.map(({patch}) => patch),[{start:'2029-04-30',end:'2029-05-05'}]);
});
