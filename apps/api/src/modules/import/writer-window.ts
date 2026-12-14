import type {Actor} from '@taskcup/shared';
import type {AccessService,Transaction} from '../../core';
import type {JobRow} from './jobs';
import type {ImportItem} from './preview';
import {importSourceIdentity} from './source';

export type IssueItem = Extract<ImportItem,{kind:'issue'}>;
type ImportedIssue = IssueItem['issue'];
type BatchEntry = {projectKey:string|null;hasSource:boolean};
export type WriteWindow = {start:number;entries:(BatchEntry|null)[];batchLimit?:number};

export const batchSize = 96;

export function writeIdentity(job:JobRow,{row,issue}:IssueItem) {
  const reference = issue.sourceId ?? ('issueKey' in issue ? issue.issueKey : undefined);
  return {reference,...importSourceIdentity(job,row,issue.sourceId)};
}

function singleRow(job:JobRow,issue:ImportedIssue) {
  return Boolean(!job.remote && job.options.sourceMatches && job.options.sourceMatches !== 'create' && issue.sourceId !== undefined ||
    issue.worklogs?.length || issue.sprint || issue.customFields || issue.storyPoints !== undefined || issue.originalEstimate !== undefined ||
    issue.remainingEstimate !== undefined || issue.versions?.length || issue.fixVersions?.length ||
    ('reporter' in issue && issue.reporter) || ('issueKey' in issue && issue.issueKey));
}

export function batchLength(entries:WriteWindow['entries'],limit:number) {
  const first = entries[0];
  if (!first) return 0;
  let end = 1;
  while (end < Math.min(entries.length,limit) && entries[end]?.projectKey === first.projectKey) end++;
  return end;
}

type Identity = ReturnType<typeof writeIdentity>;
type Sources = Map<string,string|null>;
export type PreparedSources = Map<string,Sources>;

export async function writeSources(tx:Transaction,projectId:string,identities:readonly Identity[]):Promise<Sources> {
  const {rows} = await tx.client.query<{source:string;issue_id:string|null}>(
    'SELECT source,issue_id FROM import_issue_sources WHERE project_id=$1 AND source=ANY($2::text[]) FOR SHARE',
    [projectId,[...new Set(identities.flatMap(({source,file}) => [source,file]))]],
  );
  return new Map(rows.map(({source,issue_id}) => [source,issue_id]));
}

export const needsRevision = (sources:Sources,{source,file}:Identity) =>
  source !== file && sources.has(source) !== sources.has(file);

function sourceIssues(sources:Sources,{source,file}:Identity) {
  return [sources.get(source),sources.get(file)].filter((id):id is string => Boolean(id));
}

export async function readableWriteSources(tx:Transaction,access:AccessService,actor:Actor,projectId:string,
  sources:Sources,identities:readonly Identity[]) {
  const ids = [...new Set(identities.flatMap(identity => sourceIssues(sources,identity)))];
  const visible = ids.length ? await access.can(actor,'issue.view',{projectId,issueIds:ids},tx.client) : new Set<string>();
  return (identity:Identity) => sourceIssues(sources,identity).every(id => visible.has(id));
}

// The checkpoint stores the shape. Locked source matches are available only in the turn that prepared all the rows.
export async function prepareWriteWindow(tx:Transaction,access:AccessService,actor:Actor,job:JobRow,items:readonly ImportItem[],
  preparedSources?:PreparedSources) {
  const entries:WriteWindow['entries'] = items.map(() => null);
  const candidates = new Map<string|null,{index:number;identity:Identity}[]>();
  for (const [index,item] of items.entries()) {
    if (item.kind !== 'issue' || singleRow(job,item.issue)) continue;
    const key = job.project_id ? null : 'projectKey' in item.issue ? item.issue.projectKey : undefined;
    if (key === undefined) continue;
    const series = candidates.get(key) ?? [];
    series.push({index,identity:writeIdentity(job,item)});
    candidates.set(key,series);
  }
  const projects = new Map<string|null,string>();
  if (job.project_id) projects.set(null,job.project_id);
  else if (candidates.size) {
    const {rows} = await tx.client.query<{id:string;key:string}>('SELECT id,key FROM projects WHERE key=ANY($1::text[])',
      [[...candidates.keys()]]);
    for (const {id,key} of rows) projects.set(key,id);
  }
  for (const [projectKey,series] of candidates) {
    const projectId = projects.get(projectKey);
    const identities = series.map(({identity}) => identity);
    const sources = projectId ? await writeSources(tx,projectId,identities) : new Map<string,string|null>();
    if (preparedSources && projectId && sources.size) {
      const previous = preparedSources.get(projectId);
      if (previous) for (const [source,id] of sources) previous.set(source,id);
      else preparedSources.set(projectId,sources);
    }
    const eligible = series.filter(({identity}) => !needsRevision(sources,identity));
    const readable = projectId && await readableWriteSources(tx,access,actor,projectId,sources,eligible.map(row => row.identity));
    for (const {index,identity} of eligible)
      if (!readable || readable(identity)) entries[index] = {projectKey,hasSource:sources.has(identity.file)};
  }
  return entries;
}
