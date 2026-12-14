import {tokenAllows,type Actor,type ImportJob} from '@taskcup/shared';
import type {AccessService,Database,Transaction} from '../../core';
import type {JobRow} from './jobs';
import {fileSourceReference,importFilePrefix,importSourcePrefix,isFileSource,privateFilePrefix} from './source';

type SourcePlan = Pick<ImportJob,'sourcePlan'|'sourceWarnings'>;
type Queryable = Pick<Transaction['client'],'query'>;
type PlannedJob = Pick<JobRow,'id'|'project_id'|'digest'|'remote'|'source_namespace'>;
export type SourceMatchSample = {line:number;projectId:string;issueId:string;priority:number};
type Candidate = SourceMatchSample & {ordinal:number};

const pageRows = 1000;
const warningLimit = 100;
// 1 and 2: this file, 3: the same named export, 4: a bare ID from an earlier file, 5: an explicit work item key.
const updates = new Set([3,5]);
const skips = new Set([1,2]);
const currentLease = "SELECT FROM import_jobs WHERE id=$1 AND lease=$2 AND state='running' FOR SHARE";

// Each page of prepared rows finds its earlier sources by key, then the readable matches
// in one grant check per project, so the plan is a sum of indexed page reads.
// Every match gets its own row, so a ready plan rechecks all of them in one query; the sample for warnings stays on the job.
export async function planImportSources(db:Database,access:AccessService,actor:Actor,
  job:PlannedJob,lease:string,itemCount:number,total:number,signal?:AbortSignal) {
  let updated = 0;
  let skipped = 0;
  let possible = 0;
  const samples:SourceMatchSample[] = [];
  await db.pool.query(`DELETE FROM import_job_source_matches
    WHERE job_id=$1 AND EXISTS (${currentLease})`,[job.id,lease]);
  for (let from = 0; from < itemCount; from += pageRows) {
    signal?.throwIfAborted();
    const candidates = await pageCandidates(db,actor,job,from);
    const readable = await readableIssues(access,actor,db.pool,candidates);
    const first = updated+skipped+possible;
    const matches = bestMatches(candidates,readable);
    for (const match of matches) {
      if (updates.has(match.priority)) updated++;
      else if (skips.has(match.priority)) skipped++;
      else possible++;
      if (samples.length < warningLimit) samples.push(match);
    }
    if (matches.length) await storeMatches(db,job.id,lease,first,matches);
  }
  return {
    sourcePlan: job.project_id || updated || skipped || possible
      ? {create:total-updated-skipped,update:updated,skip:skipped,possible} : null,
    samples,
  };
}

async function pageCandidates(db:Database,actor:Actor,job:PlannedJob,from:number) {
  const stable = job.source_namespace ? importSourcePrefix(job) : null;
  const fileImport = !job.remote;
  // Use one complete index key per lookup, including before the first ANALYZE.
  const {rows} = await db.pool.query<Candidate>(
    `WITH input AS MATERIALIZED (
       SELECT r.ordinal,r.line,coalesce($4::uuid,p.id) AS project_id,
         r.value->'issue'->>'sourceId' AS source_id,r.value->'issue'->>'issueKey' AS explicit_key,
         coalesce('id:'||(r.value->'issue'->>'sourceId'),r.value->>'row') AS suffix
       FROM import_job_rows r LEFT JOIN projects p ON $4::uuid IS NULL AND p.key=r.value->'issue'->>'projectKey'
       WHERE r.job_id=$1 AND r.ordinal>=$2 AND r.ordinal<$3 AND r.value->>'kind'='issue'
     )
     SELECT x.ordinal,x.line,x.project_id AS "projectId",s.issue_id AS "issueId",prefix.priority
     FROM input x CROSS JOIN (VALUES ($5::text,1),($6::text,2)) AS prefix(value,priority)
     CROSS JOIN LATERAL (
       SELECT issue_id FROM import_issue_sources
       WHERE project_id=x.project_id AND source=prefix.value||x.suffix AND issue_id IS NOT NULL LIMIT 1
     ) s WHERE x.explicit_key IS NULL
     ${stable ? `UNION ALL
     SELECT x.ordinal,x.line,x.project_id,s.issue_id,3 FROM input x
     CROSS JOIN LATERAL (
       SELECT issue_id FROM import_issue_sources
       WHERE project_id=x.project_id AND source=$7||'id:'||x.source_id AND issue_id IS NOT NULL LIMIT 1
     ) s WHERE x.explicit_key IS NULL` : ''}
     ${fileImport ? `UNION ALL
     SELECT x.ordinal,x.line,x.project_id,s.issue_id,4 FROM input x
     CROSS JOIN LATERAL (
       SELECT issue_id FROM import_issue_sources s
       WHERE s.project_id=x.project_id AND ${fileSourceReference}=x.source_id AND ${isFileSource}
         AND s.recorded_at<=(SELECT created_at FROM import_jobs WHERE id=$1)
         ${stable ? 'AND s.export_namespace IS NULL' : ''} OFFSET 0
     ) s WHERE x.explicit_key IS NULL` : ''}
     ${job.project_id ? '' : `UNION ALL
     SELECT x.ordinal,x.line,x.project_id,i.id,5 FROM input x
     JOIN projects p ON p.id=x.project_id AND p.key=split_part(x.explicit_key,'-',1)
     CROSS JOIN LATERAL (
       SELECT id FROM issues WHERE project_id=p.id AND number=split_part(x.explicit_key,'-',2)::int LIMIT 1
     ) i WHERE x.explicit_key IS NOT NULL`}`,
    [job.id,from,from+pageRows,job.project_id,importFilePrefix(job),privateFilePrefix(job,actor.id),
      ...(stable ? [stable] : [])],
  );
  return rows;
}

async function readableIssues(access:AccessService,actor:Actor,query:Queryable,candidates:readonly SourceMatchSample[]) {
  const byProject = new Map<string,Set<string>>();
  for (const {projectId,issueId} of candidates) {
    const ids = byProject.get(projectId) ?? new Set<string>();
    byProject.set(projectId,ids.add(issueId));
  }
  const readable = new Set<string>();
  for (const [projectId,ids] of byProject)
    for (const id of await access.can(actor,'issue.view',{projectId,issueIds:[...ids]},query)) readable.add(id);
  return readable;
}

// A row takes its first source tier with exactly one readable work item.
function bestMatches(candidates:readonly Candidate[],readable:ReadonlySet<string>) {
  const tiers = new Map<number,Map<number,Map<string,SourceMatchSample>>>();
  for (const {ordinal,...sample} of candidates) {
    const {issueId,priority} = sample;
    if (!readable.has(issueId)) continue;
    const byPriority = tiers.get(ordinal) ?? new Map<number,Map<string,SourceMatchSample>>();
    const matches = byPriority.get(priority) ?? new Map<string,SourceMatchSample>();
    matches.set(issueId,sample);
    byPriority.set(priority,matches);
    tiers.set(ordinal,byPriority);
  }
  return [...tiers].sort(([left],[right]) => left-right).flatMap(([,byPriority]) => {
    const entry = [...byPriority].sort(([left],[right]) => left-right).find(([,issues]) => issues.size === 1);
    return entry ? [...entry[1].values()] : [];
  });
}

async function storeMatches(db:Database,jobId:string,lease:string,first:number,matches:readonly SourceMatchSample[]) {
  await db.pool.query(
    `INSERT INTO import_job_source_matches(job_id,match_no,line,project_id,issue_id,priority)
     SELECT $1,$3+m.n-1,m.line,m.project_id,m.issue_id,m.priority
     FROM unnest($4::int[],$5::uuid[],$6::uuid[],$7::smallint[]) WITH ORDINALITY AS m(line,project_id,issue_id,priority,n)
     WHERE EXISTS (${currentLease})`,
    [jobId,lease,first,matches.map(match => match.line),matches.map(match => match.projectId),
      matches.map(match => match.issueId),matches.map(match => match.priority)],
  );
}

// Readable, live sample matches with their current keys.
async function currentKeys(query:Queryable,access:AccessService,actor:Actor,matches:readonly SourceMatchSample[]) {
  if (!matches.length || !tokenAllows(actor,'issue.view')) return new Map<string,string>();
  const visible = access.visibleIssues(actor);
  const values = [...visible.values];
  const issues = '$'+values.push(matches.map(match => match.issueId));
  const projects = '$'+values.push(matches.map(match => match.projectId));
  const {rows} = await query.query<{id:string;project_id:string;key:string}>(
    `SELECT i.id,wanted.project_id,p.key||'-'||i.number AS key
     FROM unnest(${issues}::uuid[],${projects}::uuid[]) wanted(id,project_id)
     CROSS JOIN LATERAL (
       SELECT v.id,v.number FROM (${visible.sql}) v
       WHERE v.id=wanted.id AND (v.project_id=wanted.project_id) IS TRUE LIMIT 1
     ) i JOIN projects p ON p.id=wanted.project_id`,values,
  );
  return new Map(rows.map(({id,project_id,key}) => [project_id+'/'+id,key]));
}

// Keep each index range bounded even when a ready job accounts for a large fraction of the table.
// The aggregate also identifies old jobs whose sample was stored separately from the remaining matches.
async function goneMatches(query:Queryable,access:AccessService,actor:Actor,jobId:string,matchCount:number) {
  const visible = access.visibleIssues(actor);
  const values:unknown[] = [...visible.values];
  const id = '$'+values.push(jobId);
  const count = '$'+values.push(matchCount);
  const allowed = '$'+values.push(tokenAllows(actor,'issue.view'));
  const {rows:[result]} = await query.query<{first:number|null;updated:number;skipped:number;possible:number}>(
    `SELECT min(m.match_no) AS first,
       count(*) FILTER (WHERE current.id IS NULL AND m.priority IN (3,5))::int AS updated,
       count(*) FILTER (WHERE current.id IS NULL AND m.priority IN (1,2))::int AS skipped,
       count(*) FILTER (WHERE current.id IS NULL AND m.priority=4)::int AS possible
     FROM generate_series(0,${count}::int-1,4096) page(start)
     CROSS JOIN LATERAL (
       SELECT m.match_no,m.issue_id,m.project_id,m.priority FROM import_job_source_matches m
       WHERE m.job_id=${id} AND m.match_no>=page.start AND m.match_no<least(page.start+4096,${count}::int)
       ORDER BY m.match_no LIMIT 4096
     ) m
     LEFT JOIN LATERAL (
       SELECT v.id FROM (${visible.sql}) v WHERE ${allowed}::boolean AND v.id=m.issue_id AND (v.project_id=m.project_id) IS TRUE LIMIT 1
     ) current ON TRUE`,values,
  );
  return result!;
}

export async function visibleSourcePlan(query:Queryable,access:AccessService,actor:Actor,
  job:Pick<JobRow,'id'|'source_plan'|'source_warnings'>):Promise<SourcePlan> {
  const stored = job.source_plan;
  const samples = (job.source_warnings ?? []).slice(0,warningLimit);
  if (!stored || samples.some(sample => 'issueKey' in sample) || (!samples.length && (stored.update || stored.skip || stored.possible)))
    return {sourcePlan:null,sourceWarnings:[]};
  if (!samples.length) return {sourcePlan:stored,sourceWarnings:[]};

  const matches = samples.filter((sample):sample is SourceMatchSample => 'issueId' in sample);
  const gone = await goneMatches(query,access,actor,job.id,stored.update+stored.skip+stored.possible);
  const sampleKeys = await currentKeys(query,access,actor,matches);
  for (const {projectId,issueId,priority} of matches.slice(0,gone.first ?? matches.length)) {
    if (sampleKeys.has(projectId+'/'+issueId)) continue;
    if (updates.has(priority)) gone.updated++;
    else if (skips.has(priority)) gone.skipped++;
    else gone.possible++;
  }
  const sourcePlan = {create:stored.create+gone.updated+gone.skipped,update:stored.update-gone.updated,
    skip:stored.skip-gone.skipped,possible:stored.possible-gone.possible};
  const sourceWarnings = matches.flatMap(({line,projectId,issueId,priority}) => {
    const issueKey = sampleKeys.get(projectId+'/'+issueId);
    if (!issueKey || priority === 5) return [];
    return [{row:line,issueKey,...(priority === 3 ? {kind:'update' as const} : priority === 4 ? {kind:'possible' as const} : {})}];
  });
  return {sourcePlan,sourceWarnings};
}
