import type {PreviewedIssue} from './project-preview-sample';
import {SourceFailure,type ProjectSource,type SourceItem,type SourcePage,type SourcePerson,type SourceProject} from './project-source';

const separateWarnings=new Set(['unmapped-mention','unsafe-link','invalid-document','document-limit']);

// Count each category at most once per document, including comments and worklogs.
export function previewWarnings(warnings:string[],note:(reason:string)=>void) {
  if (!warnings.length) return;
  const reasons=new Set<string>();
  for (const code of warnings) {
    if (code!=='unmapped-attachment') reasons.add(separateWarnings.has(code)?code:'unknown-node');
  }
  for (const reason of reasons) note(reason);
}

export async function previewIssueDetails(source:ProjectSource,project:SourceProject,issue:PreviewedIssue,attachmentLimit:number) {
  const people=new Map<string,SourcePerson>();
  const problems=new Map<string,number>();
  const counts={comments:0,worklogs:0,attachments:0};
  const problem=(reason:string)=>problems.set(reason,(problems.get(reason)??0)+1);
  // Only identities and counters survive a page. Merge them after all of the issue's pages remain visible.
  for (const [kind,countKey] of [['comment','comments'],['worklog','worklogs'],['attachment','attachments']] as const) {
    if (!issue[countKey]) continue;
    let page:string|null=null;
    do {
      const embedded=issue.previewItems?.[kind];
      const current:SourcePage<SourceItem>=embedded?{items:embedded,next:null}:await source.details(project,issue,kind,page,{projectKey:project.key});
      for (const error of current.problems??[]) problem(error.reason);
      for (const item of current.items) {
        if (item.kind!==kind) throw new SourceFailure('invalid-response');
        if (item.restricted) {problem('restricted-'+kind);continue;}
        if (item.kind==='attachment' && item.size>attachmentLimit) {problem('attachment-size');continue;}
        counts[countKey]++;
        if (item.author) people.set(item.author.id,item.author);
        if ('body' in item) previewWarnings(item.body.warnings,problem);
      }
      if (current.next!==null && current.next===page) throw new SourceFailure('invalid-response');
      page=current.next;
    } while (page!==null);
  }
  return {counts,people,problems};
}
