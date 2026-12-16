import {z} from 'zod';
import type {SourceEnvironment,SourceField,SourceIssueEnvironment,SourceSprint} from '../project-environment';
import {SourceFailure,type SourceProject} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {jiraProjectId} from './jira-project-http';
import {checkStatus,count,identifier,invalid,read,sourceEnum,timestamp} from './source-http';

const id=z.number().int().positive().safe();
const sprint=z.object({id:id.transform(String),name:identifier,state:sourceEnum(['future','active','closed'],'future'),
  goal:z.string().optional(),startDate:timestamp.nullish(),endDate:timestamp.nullish(),completeDate:timestamp.nullish()});
const board=z.object({id,type:z.string()});
const page=z.object({startAt:count,isLast:z.boolean(),values:z.array(z.unknown()).max(50)});

async function* pages(transport:PeerTransport,path:string,params:URLSearchParams) {
  let start=0;
  for (;;) {
    params.set('startAt',String(start));
    params.set('maxResults','50');
    const json=await agileResource(transport,path+'?'+params);
    const data=read(page,json);
    if (data.startAt!==start || (!data.isLast && !data.values.length)) throw invalid();
    yield* data.values;
    if (data.isLast) return;
    start+=data.values.length;
  }
}

async function agileResource(transport:PeerTransport,path:string) {
    const reply=await transport.readAgilePage(path);
    // Jira Core projects and existing grants without Agile scopes still expose
    // structured sprint values through visible issue fields.
    if ([403,404,410].includes(reply.status)) throw new SourceFailure('unavailable');
    checkStatus(reply);
    try {return JSON.parse(reply.body.toString('utf8')) as unknown;} catch {throw invalid();}
}

const estimation=z.object({estimation:z.object({type:z.string(),field:z.object({fieldId:identifier}).optional()}).optional()});

export async function jiraAgileEnvironment(transport:PeerTransport,project:SourceProject,fields:SourceField[]) {
  const empty={sprints:[] as SourceSprint[],fields};
  if (transport.readSprintCatalogue===false) return empty;
  const estimates=new Set<string>();
  const checkEstimate=transport.readEstimateConfiguration!==false && !fields.some(f=>f.service==='estimate') &&
    fields.some(f=>f.kind==='number' && !f.service && f.readable!==false);
  const found=new Map<string,SourceSprint>(),visited=new Set<number>();
  const params=new URLSearchParams({projectLocation:read(jiraProjectId,project.id),type:'scrum'});
  try {
    for await (const raw of pages(transport,'/board',params)) {
      const b=read(board,raw);
      if (b.type!=='scrum' || visited.has(b.id)) continue;
      visited.add(b.id);
      const authorized:SourceSprint[]=[];
      try {
        for await (const record of pages(transport,'/board/'+b.id+'/sprint',new URLSearchParams())) {
          const {originBoardId}=read(z.object({originBoardId:id.optional()}),record);
          if (originBoardId===undefined || originBoardId===b.id) authorized.push(read(sprint,record));
        }
      } catch (error) {
        if (error instanceof SourceFailure && error.reason==='unavailable') continue;
        throw error;
      }
      for (const item of authorized) found.set(item.id,item);
      if (checkEstimate) {
        try {
          const {estimation:config}=read(estimation,await agileResource(transport,'/board/'+b.id+'/configuration'));
          if (config?.type==='field' && config.field) estimates.add(config.field.fieldId);
        } catch (error) {
          if (!(error instanceof SourceFailure) || error.reason!=='unavailable') throw error;
        }
      }
    }
  } catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return empty;
    throw error;
  }
  const mapped=estimates.size===1?fields.map(f=>f.kind==='number' && !f.service && estimates.has(f.id)?
    {...f,service:'estimate' as const}:f):fields;
  return {sprints:[...found.values()],fields:mapped};
}

export async function jiraSprints(transport:PeerTransport,project:SourceProject) {
  return (await jiraAgileEnvironment(transport,project,[])).sprints;
}

const knownCatalogues=new WeakMap<SourceEnvironment,Set<string>>();

export function jiraSprintValues(raw:Record<string,unknown>,env:SourceEnvironment):SourceIssueEnvironment {
  const result:SourceIssueEnvironment={};
  let known=knownCatalogues.get(env);
  if (!known) {
    known=new Set(env.sprints?.map(s=>s.id));
    knownCatalogues.set(env,known);
  }
  for (const field of env.fields??[]) {
    if (!field.service || field.readable===false || !Object.hasOwn(raw,field.id)) continue;
    const value=raw[field.id];
    if (field.service==='rank' && (value===null || identifier.safeParse(value).success)) result.rank=value as string|null;
    if (field.service!=='sprint') continue;
    if (value===null) {result.sprints=[];continue;}
    if (!Array.isArray(value)) continue;
    const parsed=value.map(entry=>z.object({id}).safeParse(entry));
    // A redacted/deleted entry makes this membership set non-authoritative.
    if (!parsed.every(entry=>entry.success)) continue;
    result.sprints=parsed.map(entry=>String(entry.data.id));
    const definitions=value.flatMap(entry=>{
      const parsedSprint=sprint.safeParse(entry);
      return parsedSprint.success && !known.has(parsedSprint.data.id)?[parsedSprint.data]:[];
    });
    if (definitions.length) result.sprintDefinitions=definitions;
  }
  return result;
}
