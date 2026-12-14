import type {IssueTestUser} from './issues-fixture';
import {categoryNames, issueCount, teamNames, trackedParents, versionNames} from './query-registry-perf-fixture';

export type Condition = {expression: string; count: number | false; budget?: number; actor?: IssueTestUser};
export type Scenario = {
  field: string;
  broad: Condition;
  negative: Condition;
  empty: number | false;
  sortable: boolean;
  orderBy?: string;
};
export const data = 150_000;
export const empty = issueCount - data;
export const part = issueCount / 4;
export const oneThird = Math.floor(issueCount / 3);
export const quoted = JSON.stringify;
export const condition = (expression: string, count: number | false): Condition => ({expression, count});
export const fieldToken = (field: string) => field.includes(' ') && !field.startsWith('"') ? quoted(field) : field;
const equals = (field: string, value: string, count: number) => condition(fieldToken(field) + ' = ' + value, count);
const neq = (field: string, value: string, count: number) => condition(fieldToken(field) + ' != ' + value, count);
export function scalar(field: string, value: string, hits: number, other: number, missing: number | false, sortable = true): Scenario {
  return {field, broad: equals(field,value,hits), negative: neq(field,value,other), empty: missing, sortable};
}
function calendar(field: string, hits: number, missing: number): Scenario {
  const day = '"2000-01-01"';
  return {field, broad: condition(fieldToken(field) + ' > ' + day, hits), negative: neq(field,day,hits), empty: missing, sortable: true};
}
function search(field: string, value: string, hits: number, missing: number, sortable = false): Scenario {
  return {field, broad: condition(field + ' ~ ' + quoted(value), hits),
    negative: condition(field + ' !~ ' + quoted(value), issueCount - hits), empty: missing, sortable};
}
function development(field: string, linked: number): Scenario {
  return {field, broad: condition(field + ' > 0', linked), negative: neq(field,'1',issueCount-part), empty: false, sortable: false};
}

const versionFields = ['fixVersion','fixVersions','affectedVersion','affectedVersions','affectsVersion','affectsVersions'];
// Security level, attachment and hierarchy level workloads are listed once with their modules below.
export const projectAndActivityCases: Scenario[] = [
  calendar('statusCategoryChangedDate',issueCount,0),
  ...['parentProject','parentSpace'].map(field => ({
    field, broad:equals(field,'FLEET',data), negative:neq(field,'DEPOT',data), empty, sortable:true,
  })),
  scalar('storyPoints','3.5',part,data-part,empty),
  calendar('lastViewed',part,issueCount-part),
];
export const linkCountCases: Scenario[] = [
  scalar('externalLinkCount','1',data,empty,false),
  ...['linkedPageCount','design[totalCount]'].map(field => scalar(field,'1',part,issueCount-part,false)),
];
export const extensions: Scenario[] = [
  ...linkCountCases,
  ...versionFields.map(field => scalar(field,quoted(versionNames[0]),part,data-part,empty)),
  {field:'issue', broad:condition('issue > FLEET-1',issueCount-1), negative:neq('issue','FLEET-1',issueCount-1),
    empty:0, sortable:true},
  scalar('creator','"Инспектор Накладных"',part,data,0),
  calendar('startDate',data,empty),
  ...['targetStart','Target start','targetEnd','Target end'].map(field => calendar(field,data,empty)),
  calendar('Start date',data,empty),
  {field:'zoomMeeting', broad:condition('zoomMeeting > "2000-01-01"',data),
    negative:neq('zoomMeeting','"2030-10-02T06:05:00Z"',data-12),empty,sortable:true},
  search('environment','хранилище',part,empty,true),
  ...['epicName','Epic Name'].map(field => scalar(field,'"Доставка медикаментов"',part,data-part,empty)),
  ...['epicColor','Epic Color'].map(field => scalar(field,'"#134678"',part,data-part,empty)),
  ...['epicStatus','Epic Status'].map(field => scalar(field,'in_progress',part,data-part,empty)),
  scalar('flagged','Impediment',part,issueCount-part,issueCount-part),
  ...['votes','watchers'].map(field => scalar(field,'1',part,issueCount-part,false)),
  ...['voter','watcher'].map(field => scalar(field,'"Инспектор Накладных"',part,issueCount-part,issueCount-part,false)),
  {field:'classification', broad:equals('classification','confidential',issueCount),
    negative:neq('classification','internal',issueCount), empty:0, sortable:true},
  ...['level','securityLevel'].map(field => scalar(field,'"Склад"',part,data-part,empty)),
  ...['originalEstimate','timeOriginalEstimate'].map(field =>
    scalar(field,'2h',part,data-part,empty)),
  ...['remainingEstimate','timeEstimate'].map(field =>
    scalar(field,'1h',part,data-part,empty)),
  scalar('timeSpent','1h',part,data-part,empty),
  ...['aggregateOriginalEstimate','aggregateRemainingEstimate','aggregateTimeSpent'].map(field =>
    scalar(field,field==='aggregateOriginalEstimate' ? '2h' : '1h',part,data-part+trackedParents,empty-trackedParents)),
  scalar('workRatio','50',part,data-part,empty),
  scalar('worklogAuthor','"Инспектор Накладных"',part,data-part,empty),
  scalar('worklogDate','"2025-10-06"',part,data-part,empty),
  {field:'worklogComment', broad:condition('worklogComment ~ "пломбу"',part),
    negative:condition('NOT (worklogComment ~ "пломбу")',issueCount-part), empty:false, sortable:true},
  {field:'attachments', broad:condition('attachments IS NOT EMPTY',data),
    negative:condition('NOT (attachments IS NOT EMPTY)',empty), empty, sortable:true},
  scalar('formCount','3',part,data-part,empty),
  scalar('openFormCount','1',part,part,2*part),
  scalar('submittedFormCount','1',part,part,2*part),
  scalar('lockedFormCount','1',part,data-part,empty),
  scalar('checklist','open',part,issueCount-part,empty,false),
  scalar('checklistAssignee','"Инспектор Накладных"',part,issueCount-part,issueCount-part,false),
  {field:'checklistDue', broad:equals('checklistDue','"2025-10-06"',part),
    negative:condition('NOT (checklistDue = "2025-10-06")',issueCount-part), empty:issueCount-part, sortable:true},
  scalar('checklistProgress','0',part,data-part,empty),
  scalar('sprint','"Рейсы октября"',part,data-part,empty),
  scalar('component','"Контроль склада"',part,data-part,empty),
  scalar('team',quoted(teamNames[0]),part,data-part,empty),
  scalar('hierarchyLevel','2',oneThird,issueCount-oneThird,false),
  scalar('issueLinkType','blocks',part,issueCount-part,false),
  scalar('resolution','"Готово"',oneThird+1,oneThird+1,oneThird),
  development('development[commits].all',part),
  development('development[pullrequests].open',part),
  development('development[pullrequests].all',2*part),
  ...['branches].all','pullrequests].declined','reviews].all','reviews].open']
    .map(field=>({...development('development['+field,part),sortable:true})),
  {...development('development[pullrequests].merged',2*part),
    negative:neq('development[pullrequests].merged','1',issueCount-2*part),sortable:true},
  scalar('development[pullrequests].status','open',part,issueCount-part,false),
  ...[
    'builds].passing','deployments].all','deployments].deployed','deployments].successful','deployments].production',
    'featureflags].all','vulnerabilities].all','vulnerabilities].open',
  ].map(name => ({...development('development['+name,part),sortable:true})),
  ...['all','failing','failed'].map(filter=>{
    const field = 'development[builds].'+filter;
    return {...development(field,part),negative:neq(field,'1',issueCount),sortable:true};
  }),
  {field:'development[builds].status',broad:condition('development[builds].status IN (passed,failed)',part),
    negative:condition('development[builds].status NOT IN (passed,failed)',issueCount-part),empty:false,sortable:true},
  scalar('development[deployments].environment','production',part,issueCount-part,false),
];

export const core: Scenario[] = [
  {field:'category', broad:equals('category',quoted(categoryNames[0]),issueCount),
    negative:neq('category',quoted(categoryNames[1]),issueCount), empty:0, sortable:true},
  {field:'project', broad:equals('project','FLEET',issueCount),
    negative:neq('project','DEPOT',issueCount), empty:0, sortable:true},
  {field:'key', broad:condition('key > FLEET-1',issueCount-1),
    negative:neq('key','FLEET-1',issueCount-1), empty:0, sortable:true},
  scalar('type','"Задача"',oneThird + 1,issueCount-oneThird-1,0),
  scalar('status','"В работе"',oneThird + 1,issueCount-oneThird-1,0),
  scalar('statusCategory','in_progress',oneThird + 1,issueCount-oneThird-1,0),
  {field:'priority', broad:condition('priority IN ("Средний", "Высокий")',80_000),
    negative:condition('priority NOT IN ("Средний", "Высокий")',120_000), empty:0, sortable:true},
  scalar('assignee','"Инспектор Накладных"',part,data-part,empty),
  scalar('reporter','"Инспектор Накладных"',part,data,0),
  scalar('labels','доставка',part,issueCount-part,empty),
  calendar('created',issueCount,0),
  calendar('updated',issueCount,0),
  calendar('resolved',oneThird+1,issueCount-oneThird-1),
  calendar('due',160_000,40_000),
  scalar('parent','FLEET-4',part,data-part,empty),
  {field:'rank', broad:condition('rank >= 150001',part), negative:neq('rank','1',issueCount-1), empty:0, sortable:true},
  {field:'issueNumber', broad:condition('issueNumber >= 150001',part), negative:neq('issueNumber','1',issueCount-1), empty:0, sortable:true},
  search('globalText','диспетчерская',part,0),
  search('simpleText','Смена',part,0),
  search('text','диспетчерская',part,0),
  {...search('summary','Смена',part,0,true),
    negative: neq('summary',quoted('Смена: Поправить отображение времени в истории перемещений · 1'),issueCount-1)},
  // A large text predicate exercises full-text matching, while comparison
  // against an empty description covers the exact negation operator.
  {...search('description','накладную',data,empty), negative: neq('description',quoted(''),data)},
  {...search('comment','диспетчерская',part,issueCount-part),orderBy:'rank'},

];
