import {z} from 'zod';
import {characterLength,clipCharacters} from '@taskcup/shared';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourceIssuePage,type SourceProject,type SourceRenderContext,type SourceValue} from '../project-source';
import {shareAssignees} from './source-assignees';
import {createdAt,invalid,query,read,trelloId,trelloStatus,trelloTime,type TrelloClient} from './trello-http';
import {trelloPerson} from './trello-project-boards';
import {archivedStatus} from './source-archive';
import {cardType,trelloLists} from './trello-project-environment';
import {trelloFieldValues} from './trello-project-fields';
import {trelloFrame,trelloText} from './trello-project-text';
import {sourceEnum} from './source-http';
import {framedPairText,mergeState} from './writeback-text';
import {sourceLabels} from './source-labels';

const text=z.string().max(16384);
const count=z.number().int().safe().nonnegative();
const position=z.union([z.number().finite(),z.string().regex(/^-?\d{1,20}(?:\.\d{1,20})?$/u).transform(Number)]);
export const attachmentShape=z.object({id:trelloId,name:text.nullish(),url:z.string().max(8192),isUpload:z.boolean(),date:trelloTime,
  bytes:z.union([count,z.string().regex(/^\d{1,15}$/u).transform(Number)]).nullish(),mimeType:z.string().max(255).nullish(),idMember:trelloId.nullish()});
export const checklistShape=z.object({id:trelloId,name:text,pos:position,
  checkItems:z.array(z.object({id:trelloId,name:text,state:sourceEnum(['complete','incomplete'],'incomplete'),pos:position})).max(10000)});
const label=z.object({id:trelloId,name:text.nullish(),color:z.string().max(64).nullish()});
const card=z.object({id:trelloId,idShort:z.number().int().min(1).max(2147483647),name:text,desc:z.string().max(1_000_000),closed:z.boolean(),
  idBoard:trelloId,idList:trelloId,idMembers:z.array(trelloId).max(1000),labels:z.array(label).max(1000),due:trelloTime.nullable(),
  dateLastActivity:trelloTime,badges:z.object({comments:count}),members:z.array(z.unknown()).max(1000),
  attachments:z.array(attachmentShape).max(10000),checklists:z.array(checklistShape).max(1000),
  customFieldItems:z.array(z.unknown()).max(10000).nullish()});
type Card=z.output<typeof card>;

export const attachmentFields='id,name,url,isUpload,date,bytes,mimeType,idMember';
export const cardQuery={fields:'id,idShort,name,desc,closed,idBoard,idList,idMembers,labels,due,dateLastActivity,badges',
  members:'true',member_fields:'fullName,username',attachments:'true',attachment_fields:attachmentFields,checklists:'all',customFieldItems:'true'};
const pageSize=100;
const titleLimit=255;

// A label without a name is known by its colour.
const labelName=({name,color}:z.output<typeof label>)=>name?.trim()||color;

export const cardLinks=(attachments:z.output<typeof attachmentShape>[])=>
  attachments.filter(file=>!file.isUpload).map(file=>({name:file.name??'',url:file.url}));

function title(name:string,fallback:string) {
  const value=name.replace(/[\0\p{Cs}\p{Cc}]/gu,' ').trim();
  if (!value) return {title:fallback,overflow:false};
  if (characterLength(value)<=titleLimit) return {title:value,overflow:false};
  return {title:clipCharacters(value,titleLimit-1)+'…',overflow:true};
}

// The day Taskcup shows for a due moment; writing a new day keeps the zone this reading puts the moment in.
export const trelloDueDay=(due:string)=>new Date(due).toISOString().slice(0,10);

export const titleOverflows=(name:string)=>title(name,'').overflow;

export function cardIssue(raw:unknown,project:SourceProject,lists:ReadonlyMap<string,string>,context:Pick<SourceRenderContext,'projectKey'|'merging'|'environment'>):SourceIssue {
  const row:Card=read(card,raw);
  const key=context.projectKey+'-'+row.idShort;
  if (row.idBoard!==project.id) return {id:row.id,key,availability:'unavailable'};
  const members=new Map(row.members.map(member=>{
    const person=trelloPerson(member,true);
    return [person.id,person];
  }));
  const assigned=row.idMembers.flatMap(id=>members.get(id)??[]);
  const {assignee,others}=shareAssignees(assigned);
  const heading=title(row.name,key);
  const frame=trelloFrame(heading.overflow?row.name:null,row.checklists,cardLinks(row.attachments));
  // The frame takes part in the comparison: a checklist ticked in Trello is a change of the Taskcup description.
  const description={...trelloText((heading.overflow?row.name+'\n\n':'')+row.desc,row.checklists,cardLinks(row.attachments)),
    pairText:framedPairText(row.desc,frame.head,frame.tail)};
  const declared=context.environment?.fields;
  const list=row.closed?archivedStatus.id:row.idList;
  const status:SourceValue={id:list,name:lists.get(list)??(row.closed?archivedStatus.name:list)};
  return {id:row.id,key,availability:'available',title:heading.title,description,created:createdAt(row.id),updated:row.dateLastActivity,
    author:null,assignee,participants:assigned,type:cardType,status,priority:null,parent:null,...sourceLabels(row.labels.map(labelName)),
    dueDate:row.due===null?null:trelloDueDay(row.due),comments:row.badges.comments,
    attachments:row.attachments.filter(file=>file.isUpload).length,worklogs:0,links:[],
    ...(declared?.length || others.otherAssignees)&&{environment:{...declared?.length&&trelloFieldValues(row.customFieldItems,declared),...others}},
    ...mergeState(context,{markup:'markdown',text:row.desc,document:trelloText(row.desc).document})};
}

async function listNames(client:TrelloClient,project:SourceProject,context:SourceRenderContext) {
  const known=context.environment?.statuses;
  return new Map((known??await trelloLists(client,project)).map(list=>[list.id,list.name]));
}

function before(page:string|null) {
  if (page===null) return null;
  const parsed=trelloId.safeParse(page);
  if (!parsed.success) throw new SourceFailure('invalid-cursor');
  return parsed.data;
}

// https://developer.atlassian.com/cloud/trello/guides/rest-api/nested-resources/ pages board cards by ObjectId with limit, before and sort=-id.
export async function trelloCards(client:TrelloClient,project:SourceProject,cursor:SourceCheckpoint,context:SourceRenderContext):Promise<SourceIssuePage> {
  const board=read(trelloId,project.id);
  const after=before(cursor.page);
  const params={...cardQuery,filter:'all',limit:String(pageSize),sort:'-id',...after!==null&&{before:after}};
  const raw=read(z.array(z.unknown()).max(100000),await client.json('/boards/'+board+'/cards'+query(params),after!==null));
  const lists=await listNames(client,project,context);
  const parsed=parseRecords(raw,row=>cardIssue(row,project,lists,context));
  const ids=raw.map(row=>read(z.object({id:trelloId}),row).id);
  if (after!==null && ids.some(id=>id>=after)) throw invalid();
  const more=raw.length===pageSize;
  if (more && ids.some((id,index)=>index>0 && id>=ids[index-1]!)) throw invalid();
  return {items:parsed.items,problems:parsed.problems,next:more?ids.at(-1)!:null,watermark:null};
}

// A card the token cannot read answers 401 like a revoked token. Only a readable board proves the token still works.
export async function cardResponse(client:TrelloClient,project:SourceProject,path:string) {
  const reply=await client.reply(path);
  if (reply.status===401) {
    const probe=await client.reply('/boards/'+read(trelloId,project.id)+query({fields:'id'}));
    if (probe.status===200) throw new SourceFailure('unavailable');
    trelloStatus(probe);
  }
  trelloStatus(reply);
  try {return JSON.parse(reply.body.toString('utf8')) as unknown;}
  catch {throw invalid();}
}

export async function trelloCard(client:TrelloClient,project:SourceProject,issue:SourceIssueIdentity,context:SourceRenderContext) {
  const id=read(trelloId,issue.id);
  const raw=await cardResponse(client,project,'/cards/'+id+query(cardQuery));
  const row=cardIssue(raw,project,await listNames(client,project,context),context);
  if (row.id!==id) throw invalid();
  return row;
}

export async function requireBoardCard(client:TrelloClient,project:SourceProject,issue:SourceIssueIdentity) {
  const raw=await cardResponse(client,project,'/cards/'+read(trelloId,issue.id)+query({fields:'id,idBoard'}));
  const row=read(z.object({id:trelloId,idBoard:trelloId}),raw);
  if (row.id!==issue.id || row.idBoard!==project.id) throw new SourceFailure('unavailable');
}
