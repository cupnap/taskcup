import {taskcupPipeline, taskcupUnion,taskcupNumber,
  offsetDateTimeCheck, boardKindSchema, idSchema, nameSchema, startSprintSchema, type BoardEpic, type BoardIssue,
  type BoardSummary, type Sprint, type SprintStatus,
} from '@taskcup/shared';
import {z} from 'zod';
import type {Database} from '../../core';
import {restEntityRef,restExternalIds,restId} from '../../core/rest-ids';
import {jiraPageFields,jiraPageQuery,restIssueRef} from '../../core/rest-api';

export const agilePath = '/rest/agile/1.0';
export const rankField = 10000;
export const agilePageQuery = jiraPageQuery;
export const agileIssueQuery = agilePageQuery.extend({
  jql: z.string().trim().min(1).max(8192).regex(/^[^\0]*$/).optional().describe('Query in Task Query Language'),
  fields: z.string().max(4096).regex(/^[^\0]*$/).optional(),
  validateQuery: z.enum(['true','false']).optional(),
});
export type AgilePageInput = z.output<typeof agilePageQuery>;
export type AgileIssueInput = z.output<typeof agileIssueQuery>;

type AgilePage<T> = {
  items:T[]; nextCursor:string|null; isLast:boolean; maxResults:number; startAt:number; total?:number;
};
export function pageValues<T,U>({items,nextCursor,...page}:AgilePage<T>, map:(value:T)=>U) {
  return {values:items.map(map),nextPageToken:nextCursor,...page};
}
export async function pageIssues(db:Database,{items,nextCursor,...page}:AgilePage<AgileCard>,fields?:string) {
  return {issues:await publicAgileCards(db,items,fields),nextPageToken:nextCursor,...page};
}

const pageFields = {nextPageToken:z.string().nullable(),...jiraPageFields};
export const agilePageOf = <T extends z.ZodTypeAny>(schema: T) => z.object({values:z.array(schema), ...pageFields});

export const agileBoardSchema = z.object({
  id:taskcupNumber().int().positive(), self:z.string(), name:z.string(), type:boardKindSchema,
  location:z.object({projectId:restId.optional(), accountId:idSchema.optional()}).optional(),
});
export function agileBoard(board: BoardSummary) {
  const {id,name,kind,location} = board;
  return {id,name,type:kind,self:agilePath + '/board/' + id,
    ...(location && {location: location.kind === 'project' ? {projectId:location.id} : {accountId:location.id}})};
}

const sprintState = z.enum(['future','active','closed']);
const nativeStates = {future:'planned',active:'active',closed:'completed'} as const;
const states = {planned:'future',active:'active',completed:'closed'} as const;
export const sprintListQuery = agilePageQuery.extend({
  state: taskcupPipeline(taskcupPipeline(taskcupPipeline(z.string().max(32).transform(value => value.split(',').map(item => item.trim())))
    .pipe(z.array(sprintState).min(1).max(3))).transform(values => [...new Set(values.map(value => nativeStates[value]))])).optional(),
});
export const agileSprintSchema = z.object({
  id:taskcupNumber().int().positive(), self:z.string(), state:sprintState, name:z.string(), startDate:z.string().nullable(), endDate:z.string().nullable(),
  completeDate:z.string().nullable(), createdDate:z.string(), originBoardId:taskcupNumber().int().positive().nullable(), goal:z.string(),
});
export function agileSprint(sprint: Sprint, originBoardId: string | null = sprint.boardId) {
  return {
    id:sprint.id,self:agilePath + '/sprint/' + sprint.id,state:states[sprint.status],name:sprint.name,
    startDate:sprint.startDate,endDate:sprint.endDate,completeDate:sprint.completedAt,createdDate:sprint.createdAt,
    originBoardId,goal:sprint.goal,
  };
}
const date = taskcupUnion([
  startSprintSchema.shape.startDate,
  taskcupPipeline(taskcupPipeline(z.string().check(offsetDateTimeCheck).transform(value => value.slice(0,10))).pipe(startSprintSchema.shape.startDate)),
]).nullable().optional();
const sprintFields = {name:nameSchema, goal:z.string().trim().max(4000).regex(/^[^\0]*$/).optional(), startDate:date, endDate:date};
export const sprintCreate = z.object({...sprintFields, originBoardId:restEntityRef}).strict();
export const sprintUpdate = z.object({...sprintFields,name:nameSchema.optional(),state:sprintState.optional()}).strict()
  .refine(value => Object.keys(value).length > 0);
export type AgileSprintUpdate = z.output<typeof sprintUpdate>;

export function nativeSprintStatus(state: NonNullable<AgileSprintUpdate['state']>): SprintStatus {
  return nativeStates[state];
}

const refs = z.array(restIssueRef).min(1).max(50)
  .refine(values => new Set(values).size === values.length, 'Issues must be distinct');
const rankAnchors = {
  rankBeforeIssue:restIssueRef.optional(), rankAfterIssue:restIssueRef.optional(),
  rankCustomFieldId:z.literal(rankField).optional(),
};
const differentAnchors = (input: {rankBeforeIssue?:string;rankAfterIssue?:string}) => !input.rankBeforeIssue || !input.rankAfterIssue;
export const agileIssueMove = z.object({issues:refs, ...rankAnchors}).strict().refine(differentAnchors);
export const agileEpicMove = z.object({issues:refs}).strict();
export const agileRank = z.object({issues:refs, ...rankAnchors}).strict()
  .refine(input => differentAnchors(input) && Boolean(input.rankBeforeIssue || input.rankAfterIssue));

export const agileQuickFilterSchema = z.object({id:idSchema,name:z.string(),jql:z.string(),boardId:taskcupNumber().int().positive(),position:taskcupNumber().int()});
export const agileEpicSchema = z.object({
  id:taskcupNumber().int().positive(), key:z.string(), self:z.string(), name:z.string(), summary:z.string(),
  color:z.object({key:z.string()}).nullable(), done:z.boolean(),
});
export function agileEpic(epic: BoardEpic) {
  return {id:epic.id,key:epic.key,self:agilePath + '/epic/' + epic.id,
    name:epic.epicName ?? epic.title,summary:epic.title,color:epic.epicColor ? {key:epic.epicColor} : null,done:epic.epicStatus === 'done'};
}

const cardFields = z.object({
  summary:z.string(),status:z.object({id:idSchema,statusCategory:z.object({key:z.string()})}),
  issuetype:z.object({name:z.string()}),priority:z.object({name:z.string()}),assignee:z.object({accountId:idSchema,displayName:z.string()}).nullable(),
  sprint:z.object({id:taskcupNumber().int().positive(),self:z.string()}).nullable(),
  closedSprints:z.array(z.object({id:taskcupNumber().int().positive(),self:z.string()})),
  epic:z.object({id:taskcupNumber().int().positive(),name:z.string().nullable(),self:z.string()}).nullable(),
  flagged:z.boolean(), labels:z.array(z.string()), updated:z.string(), storyPoints:taskcupNumber().nullable(), rank:z.string(),
}).partial();
export const agileCardSchema = z.object({id:restId,key:z.string(),self:z.string(),fields:cardFields});
export const agileIssuePage = z.object({issues:z.array(agileCardSchema), ...pageFields});

const sprintLink = (id: string) => ({id:Number(id),self:agilePath + '/sprint/' + id});
export type AgileCard = BoardIssue & {closedSprintIds:string[]};
function agileCard(card:AgileCard,id:string,sprints:ReadonlyMap<string,string>,epics:ReadonlyMap<string,string>,
  selection?:string) {
  const fields = {
    summary:card.title,status:{id:card.statusId,statusCategory:{key:card.statusCategory}},
    issuetype:{name:card.typeName},priority:{name:card.priorityName},
    assignee:card.assigneeId && card.assigneeName ? {accountId:card.assigneeId,displayName:card.assigneeName} : null,
    sprint:card.sprintId && sprints.has(card.sprintId) ? sprintLink(sprints.get(card.sprintId)!) : null,
    closedSprints:card.closedSprintIds.flatMap(id=>sprints.has(id) ? [sprintLink(sprints.get(id)!)] : []),
    epic:card.epicId && epics.has(card.epicId) ? {id:Number(epics.get(card.epicId)),name:card.epicName,self:agilePath + '/epic/' + epics.get(card.epicId)} : null,
    flagged:card.flagged ?? false,labels:card.labels,updated:card.updatedAt,storyPoints:card.storyPoints,rank:card.rank,
  };
  const selected = new Set(selection?.split(',').map(value => value.trim()));
  const includes = [...selected].some(key => !key.startsWith('-'));
  const all = !includes || selected.has('*all') || selected.has('*navigable');
  const picked = selection === undefined ? fields : Object.fromEntries(
    Object.entries(fields).filter(([key]) => (all || selected.has(key)) && !selected.has('-' + key)),
  );
  return {id,key:card.key,self:agilePath + '/issue/' + id,fields:picked};
}

export async function publicAgileCards(db:Database,cards:AgileCard[],fields?:string) {
  const [issues,sprints] = await Promise.all([
    restExternalIds(db.pool,'issues',cards.flatMap(card=>[card.id,...(card.epicId ? [card.epicId] : [])])),
    restExternalIds(db.pool,'board_sprints',cards.flatMap(card=>[...card.closedSprintIds,...(card.sprintId ? [card.sprintId] : [])])),
  ]);
  return cards.flatMap(card=>issues.has(card.id) ? [agileCard(card,issues.get(card.id)!,sprints,issues,fields)] : []);
}

export async function publicAgileBoards(db:Database,boards:ReturnType<typeof agileBoard>[]) {
  const [ids,projects] = await Promise.all([
    restExternalIds(db.pool,'boards',boards.map(({id})=>id)),
    restExternalIds(db.pool,'projects',boards.flatMap(({location})=>location?.projectId ? [location.projectId] : [])),
  ]);
  return boards.flatMap(board=>{
    const id = ids.get(board.id);
    if (!id) return [];
    const location = board.location?.projectId ? {projectId:projects.get(board.location.projectId)} : board.location;
    return [{...board,id:Number(id),self:agilePath+'/board/'+id,...(location && {location})}];
  });
}

export async function publicAgileSprints(db:Database,sprints:ReturnType<typeof agileSprint>[]) {
  const [ids,boards] = await Promise.all([
    restExternalIds(db.pool,'board_sprints',sprints.map(({id})=>id)),
    restExternalIds(db.pool,'boards',sprints.flatMap(({originBoardId})=>originBoardId ? [originBoardId] : [])),
  ]);
  return sprints.flatMap(sprint=>{
    const id = ids.get(sprint.id);
    if (!id) return [];
    const origin = sprint.originBoardId ? boards.get(sprint.originBoardId) : undefined;
    return [{...sprint,id:Number(id),self:agilePath+'/sprint/'+id,originBoardId:origin ? Number(origin) : null}];
  });
}

export async function publicAgileEpics(db:Database,epics:ReturnType<typeof agileEpic>[]) {
  const ids = await restExternalIds(db.pool,'issues',epics.map(({id})=>id));
  return epics.flatMap(epic=>{
    const id = ids.get(epic.id);
    return id ? [{...epic,id:Number(id),self:agilePath+'/epic/'+id}] : [];
  });
}
