import {clipCharacters,plainTextDocument} from '@taskcup/shared';
import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourceProject} from '../project-source';
import {type ClickUpClient,isoTime,millis,read,recordId,user} from './clickup-http';
import {clickUpScope} from './clickup-spaces';

const duration=z.union([z.string().regex(/^-?\d{1,15}$/u).transform(Number),z.number().int()]);
const interval=z.object({id:recordId,start:millis.nullable(),time:duration,date_added:millis});
const tracked=z.object({data:z.array(z.object({user:user.nullable(),intervals:z.array(interval)}))});
const entry=z.object({id:recordId,description:z.string().nullable().optional(),
  user:user.nullish().catch(undefined),start:millis.optional().catch(undefined),duration:duration.optional().catch(undefined)});
type Interval=z.infer<typeof interval> & {user:z.infer<typeof user>|null};
const maxNote=20_000;
const second=1000;

const startOf=(row:Interval)=>row.start??row.date_added;
const signature=(author:{id:string}|null|undefined,start:number|undefined,time:number|undefined)=>
  author && start!==undefined && time!==undefined?JSON.stringify([author.id,start,time]):undefined;
const intervalSignature=(row:Interval)=>signature(row.user,startOf(row),row.time);

// ClickUp hides the time of other people from everyone but workspace owners and admins.
async function entries(client:ClickUpClient,path:string,query:Record<string,string|number>,people:string[]):Promise<unknown> {
  try {return await client.get(path,{...query,assignee:people.join(',')});}
  catch (error) {
    if (!(error instanceof SourceFailure) || error.reason==='retry') throw error;
  }
  // Without assignees the answer holds the entries of the token's own user.
  try {return await client.get(path,query);}
  catch (error) {
    if (!(error instanceof SourceFailure) || error.reason==='retry') throw error;
    return undefined;
  }
}

// https://developer.clickup.com/reference/gettrackedtime lists the time of everyone without notes. The notes come from
// https://developer.clickup.com/reference/gettimeentrieswithinadaterange. Neither says that both give a time entry the same
// id, so an interval left without one takes the only entry left with its author, start and duration. Equal ones cannot be told
// apart: their notes go to the report.
async function notes(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity,rows:Interval[]) {
  const people=[...new Set(rows.flatMap(row=>row.user?[row.user.id]:[]))];
  const raw=await entries(client,'/team/'+clickUpScope(project).team+'/time_entries',{task_id:issue.id,
    start_date:Math.max(0,Math.min(...rows.map(startOf))-second),end_date:Math.max(...rows.map(row=>startOf(row)+row.time))+second},people);
  const listed=z.object({data:z.array(z.unknown())}).safeParse(raw);
  const found=new Map((listed.success?listed.data.data:[]).flatMap(value=>{
    const parsed=entry.safeParse(value);
    return parsed.success?[[parsed.data.id,parsed.data] as const]:[];
  }));
  const strangers=[...found.values()].filter(row=>!rows.some(known=>known.id===row.id)),orphans=rows.filter(row=>!found.has(row.id));
  const only=(key:string|undefined)=>{
    const matches=strangers.filter(row=>signature(row.user,row.start,row.duration)===key);
    return key!==undefined && matches.length===1 && orphans.filter(row=>intervalSignature(row)===key).length===1?matches[0]:undefined;
  };
  return new Map(rows.flatMap(row=>{
    const description=(found.get(row.id)??only(intervalSignature(row)))?.description;
    return description===undefined?[]:[[row.id,description??''] as const];
  }));
}

function note(text:string) {
  const clean=clipCharacters(text.replace(/[\0\p{Cs}]/gu,'�').trim(),maxNote);
  return {text:clean,document:plainTextDocument(clean),warnings:[]};
}

export async function clickUpWorklogs(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity):Promise<SourcePage<SourceItem>> {
  const {data}=read(tracked,await client.get('/task/'+issue.id+'/time'));
  const rows=[...new Map(data.flatMap(group=>group.intervals.filter(row=>row.time>0).map(row=>({...row,user:group.user}))).map(row=>[row.id,row])).values()];
  if (!rows.length) return {items:[],next:null};
  const texts=await notes(client,project,issue,rows);
  const items=rows.map((row):Extract<SourceItem,{kind:'worklog'}>=>{
    const text=texts.get(row.id),added=isoTime(row.date_added);
    return {kind:'worklog',id:row.id,author:row.user,created:added,updated:added,started:isoTime(startOf(row)),
      seconds:Math.max(1,Math.round(row.time/1000)),body:note(text??''),restricted:false,...text===undefined&&{noteHidden:true as const}};
  });
  return {items,next:null,...items.some(item=>item.noteHidden)&&{problems:[{id:'notes',reason:'worklog-notes'}]}};
}
