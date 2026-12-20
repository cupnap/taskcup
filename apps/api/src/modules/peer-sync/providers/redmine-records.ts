import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourceProject} from '../project-source';
import {customValue} from './redmine-fields';
import {issueKey,read,redmineDate,redmineId,redmineName,redmineNamed,redminePerson,redmineTime,type RedmineTransport} from './redmine-http';

export const attachmentShape=z.object({id:redmineId,filename:redmineName.pipe(z.string().min(1)),filesize:z.number().int().nonnegative().safe(),
  content_type:z.string().max(255).nullable().optional(),author:redminePerson.optional(),created_on:redmineTime});
export const journalShape=z.object({id:redmineId,user:redminePerson.optional(),notes:z.string().nullable().optional(),created_on:redmineTime,
  updated_on:redmineTime.nullable().optional(),private_notes:z.boolean().optional(),
  details:z.array(z.object({property:z.string(),name:z.string(),old_value:z.string().nullable().optional(),new_value:z.string().nullable().optional()})).optional()});
// https://www.redmine.org/projects/redmine/wiki/Rest_IssueRelations: the delay in days belongs to precedes and follows and is null elsewhere.
const relationShape=z.object({id:redmineId,issue_id:redmineId,issue_to_id:redmineId,relation_type:z.string().max(40),
  delay:z.number().int().safe().nullish().catch(null)});
// https://www.redmine.org/projects/redmine/wiki/Rest_Issues: optional references are omitted, empty values are null.
export const issueShape=z.object({
  id:redmineId,project:redmineNamed,tracker:redmineNamed,status:redmineNamed,priority:redmineNamed.optional(),
  author:redminePerson.optional(),assigned_to:redminePerson.optional(),category:redmineNamed.optional(),fixed_version:redmineNamed.optional(),
  parent:z.object({id:redmineId}).optional(),subject:z.string().trim().min(1).max(255),description:z.string().nullable().optional(),
  start_date:redmineDate.nullable(),due_date:redmineDate.nullable(),done_ratio:z.number().nullable().optional(),is_private:z.boolean().optional(),
  estimated_hours:z.number().nullable().optional(),spent_hours:z.number().nonnegative().optional(),
  custom_fields:z.array(customValue).optional(),created_on:redmineTime,updated_on:redmineTime,
  attachments:z.array(z.unknown()).optional(),relations:z.array(relationShape).optional(),journals:z.array(z.unknown()).optional(),
});
export type RedmineIssue=z.output<typeof issueShape>;
export type RedmineJournal=z.output<typeof journalShape>;
export type RedmineAttachment=z.output<typeof attachmentShape>;
const identity=z.object({id:redmineId,project:z.object({id:redmineId}).optional(),is_private:z.boolean().optional()});
export type RedmineVisibility=z.output<typeof identity>;

export function issueId(issue:SourceIssueIdentity) {
  if (!/^[1-9]\d{0,9}$/u.test(issue.id) || Number(issue.id)>2147483647) throw new SourceFailure('invalid-response');
  return issue.id;
}

export function issuePath(id:string,include?:string) {
  return '/issues/'+id+'.json'+(include?'?include='+include:'');
}

export async function fetchIssue(transport:RedmineTransport,id:string,include='journals,attachments,relations') {
  const raw=await transport.optional(issuePath(id,include));
  if (raw===undefined) return;
  return read(z.object({issue:z.unknown()}),raw).issue;
}

export function readVisibility(raw:unknown) {
  return read(identity,raw);
}

// Private issues are visible only to their author, assignee and roles with an explicit grant.
export function issueAvailability(row:RedmineVisibility,project:SourceProject) {
  if (row.project?.id!==project.id) return 'unavailable' as const;
  if (row.is_private===true) return 'restricted' as const;
  if (row.is_private===undefined && !project.confirmedUnrestricted) return 'unknown' as const;
  return 'available' as const;
}

export async function requireVisibleIssue(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity,include='') {
  const id=issueId(issue);
  const raw=await fetchIssue(transport,id,include);
  if (raw===undefined) throw new SourceFailure('unavailable');
  const row=readVisibility(raw);
  if (row.id!==id || issueAvailability(row,project)!=='available' || issue.key!==issueKey(project.key,id)) throw new SourceFailure('unavailable');
  return raw;
}

export function commentNotes(journal:RedmineJournal) {
  return Boolean(journal.notes?.trim());
}

export function privateAttachmentIds(journals:RedmineJournal[]) {
  return new Set(journals.filter(j=>j.private_notes).flatMap(j=>(j.details??[]).filter(d=>d.property==='attachment').map(d=>d.name)));
}

type Child={id:number;children?:Child[]};
const child:z.ZodType<Child>=z.lazy(()=>z.object({id:z.number().int().positive(),children:z.array(child).optional()}));
const family=z.object({children:z.array(child).optional(),journals:z.array(z.unknown()).optional()});
// Placement depends on the parent, privacy and project of every ancestor.
const placementAttributes=new Set(['parent_id','is_private','project_id']);

// https://www.redmine.org/projects/redmine/wiki/Rest_Issues#Showing-an-issue: include=children lists the whole subtree.
export function subtree(raw:unknown):string[] {
  const walk=(rows:Child[]):string[]=>rows.flatMap(row=>[String(row.id),...walk(row.children??[])]);
  return walk(family.safeParse(raw).data?.children??[]);
}

export function movedSince(raw:unknown,since:string) {
  const from=Date.parse(since);
  return (family.safeParse(raw).data?.journals??[]).some(entry=>{
    const journal=journalShape.safeParse(entry).data;
    return journal!==undefined && Date.parse(journal.created_on)>=from &&
      (journal.details??[]).some(detail=>detail.property==='attr' && placementAttributes.has(detail.name));
  });
}
