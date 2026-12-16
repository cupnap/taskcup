import {rejectedRecord} from '../project-reports';
import {parseRecords} from '../project-records';
import {z} from 'zod';
import type {SourceEnvironment,SourceHistory} from '../project-environment';
import {SourceFailure,type RecordProblem,type SourceHistoryPage,type SourceIssueIdentity,type SourceProject} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {identity,personShape,scope} from './jira-project-http';
import {checkStatus,identifier,invalid,read,timestamp} from './source-http';
import {visibleName} from './source-people';

import {allowsMissingIssueSecurity,securityReadable} from './jira-project-access';

const token=z.string().min(1).max(4096);
const text=z.string().nullish();
// Cleared values are omitted. Only the JSON object's own toString is Jira data.
const item=z.preprocess(raw=>{
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return raw;
  return {...raw,afterText:Object.hasOwn(raw,'toString')?raw.toString:null};
},z.object({fieldId:identifier.nullish(),from:text,to:text,fromString:text,afterText:text}));
const created=z.union([timestamp,z.number().int().safe().nonnegative()]).transform(value=>{
  const date=new Date(typeof value==='number' && value<1e11?value*1000:value);
  if (!Number.isFinite(date.getTime())) throw invalid();
  return date.toISOString();
});
const history=z.object({id:identifier,author:z.unknown(),created,items:z.array(z.unknown())});
const changeGroup=z.object({issueId:identifier,changeHistories:z.array(z.unknown())});
const page=z.object({issueChangeLogs:z.array(z.unknown()),nextPageToken:token.nullish()});
const visibleIssue=identity.extend({fields:z.record(z.string(),z.unknown())});
const bulk=z.object({issues:z.array(z.unknown())});
const systemFields={summary:'title',description:'description',status:'status',issuetype:'type',priority:'priority',labels:'labels',
  duedate:'dueDate',assignee:'assignee',reporter:'reporter',fixVersions:'fixVersions',versions:'affectedVersions',components:'components'};

async function post(transport:PeerTransport,path:Parameters<PeerTransport['readPostPage']>[0],body:unknown,cursor=false) {
  const reply=await transport.readPostPage(path,body);
  checkStatus(reply,cursor);
  try {return JSON.parse(reply.body.toString('utf8')) as unknown;} catch {throw invalid();}
}

async function visible(transport:PeerTransport,project:SourceProject,issues:SourceIssueIdentity[],fields:Map<string,string>) {
  const visibleFields:Record<string,string[]>=Object.create(null) as Record<string,string[]>;
  const restrictedIssues:string[]=[],unconfirmedIssues=new Set(issues.map(i=>i.id));
  const keys=new Map(issues.map(i=>[i.id,i.key]));
  for (let i=0;i<issues.length;i+=100) {
    const data=read(bulk,await post(transport,'/issue/bulkfetch',{issueIdsOrKeys:issues.slice(i,i+100).map(row=>row.id),
      fields:['project','security',...fields.keys()]}));
    const visible=parseRecords(data.issues,row=>read(visibleIssue,row)).items;
    const allowMissing=visible.some(row=>row.fields.security===undefined) && await allowsMissingIssueSecurity(transport,project);
    for (const row of visible) {
      const current=scope.safeParse(row.fields);
      if (!current.success || !keys.has(row.id)) continue;
      unconfirmedIssues.delete(row.id);
      if (current.data.project.id!==project.id || !securityReadable(current.data.security,allowMissing)) {
        restrictedIssues.push(row.id);continue;
      }
      visibleFields[row.id]=[...fields].flatMap(([source,local])=>Object.hasOwn(row.fields,source)?[local]:[]);
    }
  }
  return {visibleFields,restrictedIssues,unconfirmedIssues:[...unconfirmedIssues]};
}

export async function jiraHistory(transport:PeerTransport,project:SourceProject,issues:SourceIssueIdentity[],cursor:string|null,
  environment:SourceEnvironment):Promise<SourceHistoryPage> {
  if (!issues.length) return {items:[],next:null,visibleFields:{}};
  if (issues.length>1000) throw invalid();
  const ids=issues.map(i=>read(identity,i).id);
  const fields=new Map(Object.entries(systemFields));
  const people=new Set(['assignee','reporter',...(environment.fields??[]).filter(f=>f.kind==='people').map(f=>f.id)]);
  for (const f of environment.fields??[]) {
    if (f.readable!==false && (!f.service || ['sprint','estimate'].includes(f.service))) fields.set(f.id,f.service??f.id);
  }
  const logs=read(page,await post(transport,'/changelog/bulkfetch',{issueIdsOrKeys:ids,maxResults:1000,
    ...cursor!==null&&{nextPageToken:read(token,cursor)}},cursor!==null));
  if (logs.nextPageToken!=null && logs.nextPageToken===cursor) throw new SourceFailure('invalid-cursor');
  // Authorization to browse an issue is insufficient for unrestricted copying. Check its current
  // security level and which fields are actually returned, after reading the log page.
  const visibility=await visible(transport,project,issues,fields);
  const {visibleFields}=visibility,problems:RecordProblem[]=[];
  const items:SourceHistory[]=[];
  const groups=parseRecords(logs.issueChangeLogs,row=>read(changeGroup,row));
  problems.push(...groups.problems);
  for (const group of groups.items) {
    const allowed=new Set(visibleFields[group.issueId]);
    if (!allowed.size) continue;
    const parsed=parseRecords(group.changeHistories,raw=>read(history,raw));
    for (const problem of parsed.problems) problems.push({...problem,id:JSON.stringify([group.issueId,'history',problem.id])});
    for (const revision of parsed.items) {
      const changes=revision.items.flatMap(raw=>{
        const parsed=item.safeParse(raw);
        if (!parsed.success) {problems.push(rejectedRecord(revision.id,parsed.error,JSON.stringify([group.issueId,'history',revision.id])));return [];}
        const change=parsed.data;
        const field=change.fieldId && fields.get(change.fieldId);
        if (!field || !allowed.has(field)) return [];
        const shown=(id:string|null|undefined,name:string|null|undefined)=>name && people.has(field)?visibleName(id??'…',name):name??null;
        return [{field,from:shown(change.from,change.fromString),to:shown(change.to,change.afterText),fromId:change.from??null,toId:change.to??null}];
      });
      const author=personShape.safeParse(revision.author);
      if (changes.length) items.push({id:revision.id,issueId:group.issueId,created:revision.created,author:author.success?author.data:null,changes});
    }
  }
  return {items,next:logs.nextPageToken??null,...visibility,problems};
}
