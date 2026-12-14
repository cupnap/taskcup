import type {PlanDependency, PlanRelease, PlanViewSettings, PlanWorkItem, TimelineSnapshot} from '@taskcup/shared';
import type {MessageKey, useText} from '../../i18n';
import {
  addTimelineDays, timelineDaysBetween, type TimelineChartRow, type TimelineLayoutInput, type TimelineScale,
} from '../timeline/calendar';

type Text = ReturnType<typeof useText>;
type Grouping = PlanViewSettings['groupBy'];
type GroupValue = {id:string; label:string; date?:string|null};
type Group = {id:string; label:string; items:PlanWorkItem[]; level:number; firstDate:string|null};
type PlanChartRow = TimelineChartRow & {item: PlanWorkItem};

export const planDateRange = (item: PlanWorkItem, rollups: boolean) =>
  rollups ? {start:item.start,end:item.end} : {start:item.ownStart ?? null,end:item.ownEnd ?? null};

export function draftLabel(item: PlanWorkItem, t: Text['t']) {
  if (!item.draftKind) return undefined;
  return t(item.draftKind === 'create' ? 'plans.newWorkDraft' : 'plans.unsavedWorkDraft');
}

function groupingValues(item: PlanWorkItem, by: Grouping): GroupValue[] {
  const requested = item.groupValues?.[by];
  if (requested?.length === 0) return [];
  const named = (id: string|null, label: string|null, date?: string|null) =>
    label ? [{id:id ?? label,label,date}] : [];
  switch (by) {
    case 'project': return named(item.projectId,item.project);
    case 'assignee': return named(item.assigneeId,item.assignee);
    case 'team': return named(item.teamId,item.team);
    case 'sprint': return named(item.sprintId && item.teamId ? item.sprintId + '/' + item.teamId : item.sprintId,
      item.sprint && item.team ? item.sprint + ' · ' + item.team : item.sprint,item.sprintStart);
    case 'release': return item.releases.map(({id,name,date}) => ({id,label:name,date}));
    case 'hierarchy': return named(String(item.level),requested?.[0] ?? item.type);
    case 'status': case 'type': case 'priority': return named(null,item[by]);
    default: return (requested ?? []).map(label => ({id:label,label}));
  }
}

const hierarchyLabels = new Map<string,MessageKey>([
  ['Subtask','plans.subtaskLevel'], ['Story','plans.storyLevel'], ['Epic','plans.epicLevel'],
]);

export function planWorkGroups(items: PlanWorkItem[], by: Grouping, {t,locale}: Pick<Text,'t'|'locale'>) {
  if (by === 'none') return [{id:'',label:'',items}];
  const map = new Map<string,Group>();
  for (const item of items) {
    const values = groupingValues(item,by);
    const options = new Map((values.length ? values : [{id:'',label:''}]).map(value => [value.id,value]));
    for (const {id,label,date} of options.values()) {
      const hierarchy = hierarchyLabels.get(label);
      const name = by === 'hierarchy' && hierarchy ? t(hierarchy) : label;
      const group = map.get(id) ?? {id,label:name,items:[],level:item.level,firstDate:null};
      group.items.push(item);
      if (date && (!group.firstDate || date < group.firstDate)) group.firstDate = date;
      map.set(id,group);
    }
  }
  const noDate = '9999-12-31';
  return [...map.values()].sort((left,right) => {
    if (!left.label || !right.label) return Number(!left.label) - Number(!right.label);
    if (by === 'hierarchy' && left.level !== right.level) return right.level - left.level;
    const dates = (left.firstDate ?? noDate).localeCompare(right.firstDate ?? noDate);
    return dates || left.label.localeCompare(right.label,locale,{numeric:true}) || left.id.localeCompare(right.id);
  });
}

export function planTone(item: PlanWorkItem, by: Grouping) {
  const value = groupingValues(item,by)[0]?.id;
  const hash = Array.from(value ?? '').reduce((sum,char) => Math.imul(sum,31) + char.codePointAt(0)!,0);
  return value ? Math.abs(hash % 6) + 1 : 0;
}

export function planTimelineBounds(items: PlanWorkItem[], rollups: boolean) {
  let first: string | undefined;
  let last: string | undefined;
  for (const item of items) {
    const {start,end} = planDateRange(item,rollups);
    for (const date of [start,end]) {
      if (date && (!first || date < first)) first = date;
      if (date && (!last || date > last)) last = date;
    }
  }
  return {first,last};
}

export function planTimelineScale(first: string, last: string): TimelineScale {
  const days = timelineDaysBetween(first,last);
  return days > 100 ? 'quarters' : days > 24 ? 'months' : 'weeks';
}

export function planImageWindow(items: PlanWorkItem[], rollups: boolean, today: string) {
  const bounds = planTimelineBounds(items,rollups);
  const first = bounds.first ?? today;
  const last = bounds.last ?? first;
  const start = addTimelineDays(first,-2);
  const end = addTimelineDays(last,2);
  return {start,days:Math.max(15,timelineDaysBetween(start,end) + 1),scale:planTimelineScale(first,last),fitWidth:900,today};
}

function linkedRows(rows: PlanChartRow[], links: PlanDependency[]): TimelineLayoutInput['dependencies'] {
  const placements = new Map<string,PlanChartRow[]>();
  for (const row of rows) {
    const group = placements.get(row.item.id);
    if (group) group.push(row);
    else placements.set(row.item.id,[row]);
  }
  return links.flatMap(({id,fromId,toId,fromKey,toKey,conflict}) => {
    const sources = placements.get(fromId);
    const targets = placements.get(toId);
    if (!sources?.length || !targets?.length) return [];
    const shared = sources.find(source => targets.some(target => target.group?.id === source.group?.id));
    const source = shared ?? sources[0]!;
    const target = targets.find(candidate => candidate.group?.id === source.group?.id) ?? targets[0]!;
    return [{id,sourceId:source.id,targetId:target.id,sourceKey:fromKey,targetKey:toKey,conflict}];
  });
}

type Sprint = TimelineSnapshot['sprints'][number];

export function planChartData({items,links,releases,settings,text,editable,color}: {
  items: PlanWorkItem[];
  links: PlanDependency[];
  releases: readonly PlanRelease[];
  settings: PlanViewSettings;
  text: Pick<Text,'t'|'locale'>;
  editable: boolean;
  color: (tone:number) => string|null;
}) {
  const groups = planWorkGroups(items,settings.groupBy,text);
  const rows = groups.flatMap(({id,label,items: within}) => {
    const group = settings.groupBy === 'none' ? undefined : {
      id:settings.groupBy + ':' + id, label:label || text.t('plans.unspecified'),
    };
    const rowId = (id: string) => group ? group.id + '/' + id : id;
    const ids = new Set(within.map(({id}) => id));
    return within.map((item): PlanChartRow => {
      const dates = planDateRange(item,settings.rollups);
      return {
        item, group, id:rowId(item.id), key:item.key, title:item.title,
        parentId:item.parentId && ids.has(item.parentId) ? rowId(item.parentId) : null,
        epic:item.level > 0, hierarchyLevel:item.level, status:item.statusCategory,
        color:null,barColor:color(planTone(item,settings.colorBy)) ?? undefined,
        badge:draftLabel(item,text.t), draft:item.draftKind === 'create',
        sprintId:item.sprintId, sprintDates:null, progress:{done:0,total:0},
        startDate:item.targetDates.start, dueDate:item.targetDates.end,
        rolledUpStart:dates.start, rolledUpEnd:dates.end,
        canEditDates:editable && item.canEdit,
      };
    });
  });
  const sprints = new Map<string,Sprint>();
  for (const item of items) if (item.sprintId && item.sprint && item.sprintStart && item.sprintEnd) {
    sprints.set(item.sprintId,{
      id:item.sprintId,name:item.sprint,startDate:item.sprintStart,endDate:item.sprintEnd,status:item.sprintStatus ?? 'planned',
    });
  }
  const markers = new Map<string,TimelineSnapshot['releases'][number]>();
  for (const item of items) for (const {id,name,date,released} of item.releases)
    if (date) markers.set(id,{id,name,releaseDate:date,released:!!released});
  for (const {id,name,end} of releases)
    if (end) markers.set(id,{id,name,releaseDate:end,released:false});
  return {rows,dependencies:linkedRows(rows,links),sprints:[...sprints.values()],releases:[...markers.values()]};
}
