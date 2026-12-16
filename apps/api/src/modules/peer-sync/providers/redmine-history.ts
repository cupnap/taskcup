import {z} from 'zod';
import type {SourceEnvironment,SourceHistory} from '../project-environment';
import {SourceFailure,type RecordProblem,type SourceHistoryPage,type SourceIssueIdentity,type SourceProject} from '../project-source';
import {issueKey,read,redmineNamed,redmineRecords,type RedmineTransport} from './redmine-http';
import {fetchIssue,issueAvailability,issueId,journalShape,readVisibility,type RedmineJournal} from './redmine-records';
import {redmineStandardFields} from './redmine-fields';

const chunk=20;
const priorities=z.object({issue_priorities:z.array(redmineNamed)});
const journals=z.object({journals:z.array(z.unknown()).optional(),custom_fields:z.array(z.object({id:z.number().int()})).optional()});
// https://www.redmine.org/projects/redmine/wiki/Rest_IssueJournals: attribute details carry raw ids.
const attributes:Record<string,{field:string;names?:'statuses'|'types'|'priorities'|'versions'|'components'}>={
  subject:{field:'title'},description:{field:'description'},due_date:{field:'dueDate'},
  status_id:{field:'status',names:'statuses'},tracker_id:{field:'type',names:'types'},priority_id:{field:'priority',names:'priorities'},
  fixed_version_id:{field:'fixVersions',names:'versions'},category_id:{field:'components',names:'components'},
  ...Object.fromEntries(redmineStandardFields.map(f=>[f.id,{field:f.id}])),
};

const core=['title','description','dueDate','status','type','priority','fixVersions','components'];
type Names=Record<'statuses'|'types'|'priorities'|'versions'|'components',Map<string,string>>;

function changes(journal:RedmineJournal,names:Names,customFields:Set<string>) {
  return (journal.details??[]).flatMap(detail=>{
    const from=detail.old_value??null,to=detail.new_value??null;
    if (detail.property==='cf') return customFields.has(detail.name)?[{field:detail.name,from,to}]:[];
    const attribute=detail.property==='attr'?attributes[detail.name]:undefined;
    if (!attribute) return [];
    if (!attribute.names) return [{field:attribute.field,from,to}];
    const label=(id:string|null)=>id===null?null:names[attribute.names!].get(id)??id;
    return [{field:attribute.field,from:label(from),to:label(to),fromId:from,toId:to}];
  });
}

export async function redmineHistory(transport:RedmineTransport,project:SourceProject,issues:SourceIssueIdentity[],cursor:string|null,
  environment:SourceEnvironment):Promise<SourceHistoryPage> {
  if (cursor!==null && !/^\d{1,9}$/u.test(cursor)) throw new SourceFailure('invalid-cursor');
  const start=Number(cursor??0);
  if (start>issues.length) throw new SourceFailure('invalid-cursor');
  if (!issues.length) return {items:[],next:null,visibleFields:{}};
  const readable=(environment.fields??[]).filter(f=>f.readable!==false).map(f=>f.id);
  const standard=redmineStandardFields.map(f=>f.id).filter(f=>readable.includes(f));
  const names:Names={
    statuses:new Map(environment.statuses?.map(s=>[s.id,s.name])),types:new Map(environment.types?.map(t=>[t.id,t.name])),
    priorities:new Map(read(priorities,await transport.json('/enumerations/issue_priorities.json')).issue_priorities.map(p=>[p.id,p.name])),
    versions:new Map(environment.versions?.map(v=>[v.id,v.name])),components:new Map(environment.components?.map(c=>[c.id,c.name])),
  };
  const items:SourceHistory[]=[],restrictedIssues:string[]=[],problems:RecordProblem[]=[];
  const visibleFields:Record<string,string[]>=Object.create(null) as Record<string,string[]>;
  for (const requested of issues.slice(start,start+chunk)) {
    const id=issueId(requested);
    const raw=await fetchIssue(transport,id,'journals');
    const visibility=raw===undefined?undefined:readVisibility(raw);
    if (!visibility || visibility.id!==id || requested.key!==issueKey(project.key,id) || issueAvailability(visibility,project)!=='available') {
      restrictedIssues.push(id);continue;
    }
    const data=read(journals,raw);
    const present=new Set((data.custom_fields??[]).map(f=>String(f.id)));
    const customFields=new Set(readable.filter(field=>present.has(field)));
    visibleFields[id]=[...core,...standard,...customFields];
    const parsed=redmineRecords(data.journals??[],row=>read(journalShape,row));
    for (const problem of parsed.problems) problems.push({...problem,id:JSON.stringify([id,'history',problem.id])});
    for (const journal of parsed.items) {
      // Redmine keeps attribute changes out of private journals. Any that remain stay private.
      if (journal.private_notes) continue;
      const found=changes(journal,names,customFields);
      if (found.length) items.push({id:journal.id,issueId:id,author:journal.user??null,created:journal.created_on,changes:found});
    }
  }
  const next=start+chunk<issues.length?String(start+chunk):null;
  return {items,next,visibleFields,restrictedIssues,problems};
}
