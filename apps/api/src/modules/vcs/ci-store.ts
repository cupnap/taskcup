import type { PoolClient } from 'pg';
import type { AccessService, Transaction } from '../../core';
import { devopsRecordSchema, type DevopsRecordInput } from '@taskcup/shared';
import type { NativeRecord } from './ci';
import type { VcsConnectionConfig } from './connections';
import { providerLink } from './payload';

type Source = {sha:string;issue_keys:string[]};
async function commitKeys(client:PoolClient, repositoryId:string, records:NativeRecord[]) {
  const hashes = [...new Set(records.flatMap(({commit})=>commit ? [commit] : []))];
  if (!hashes.length) return new Map<string,string[]>();
  const {rows} = await client.query<Source>(`
    SELECT external_id AS sha,issue_keys FROM vcs_items
    WHERE repository_id=$1 AND kind='commit' AND external_id=ANY($2::text[]) AND NOT deleted`,
  [repositoryId,hashes]);
  return new Map(rows.map(({sha,issue_keys})=>[sha,issue_keys]));
}

type PriorReference = {project_id:string;provider:string;pipeline_id:string;external_id:string;issue_keys:string[]};

function identity(record:NativeRecord['record']) {
  return JSON.stringify([record.provider,record.pipelineId,record.externalId]);
}

async function vulnerabilityRefs(client:PoolClient, repositoryId:string, records:NativeRecord[], projectIds:string[]) {
  const vulnerabilities = records.flatMap(({record})=>record.kind==='vulnerability' ? [{
    provider:record.provider,pipeline_id:record.pipelineId,external_id:record.externalId,
  }] : []);
  const refs = new Map<string,Map<string,string[]>>();
  if (!vulnerabilities.length) return refs;
  const {rows} = await client.query<PriorReference>(`
    SELECT r.project_id,r.provider,r.pipeline_id,r.external_id,
      coalesce(array_agg(DISTINCT p.key || '-' || i.number) FILTER (WHERE i.id IS NOT NULL),'{}') AS issue_keys
    FROM jsonb_to_recordset($2::jsonb) x(provider text,pipeline_id text,external_id text)
    JOIN devops_records r ON (r.provider,r.pipeline_id,r.external_id)=(x.provider,x.pipeline_id,x.external_id)
    JOIN projects p ON p.id=r.project_id
    LEFT JOIN devops_issue_links l ON l.record_id=r.id
    LEFT JOIN issues i ON i.id=l.issue_id AND i.project_id=r.project_id AND i.deleted_at IS NULL AND i.archived_at IS NULL
    WHERE r.publisher_id=$1 AND r.repository_id=$1 AND r.project_id=ANY($3::uuid[])
      AND r.kind='vulnerability' AND r.item IS NOT NULL AND NOT r.discoverable
    GROUP BY r.id`,[repositoryId,JSON.stringify(vulnerabilities),projectIds]);
  for (const row of rows) {
    const key = JSON.stringify([row.provider,row.pipeline_id,row.external_id]);
    const projects = refs.get(key) ?? new Map<string,string[]>();
    projects.set(row.project_id,row.issue_keys);
    refs.set(key,projects);
  }
  return refs;
}

type Pending = {project_id:string;commit_sha:string;record:NativeRecord['record']};
type Replay = {project_id:string;record:unknown;issue_keys:string[]};

async function stageUnmatched(client:PoolClient, repositoryId:string, pending:Pending[]) {
  if (!pending.length) return;
  await client.query(`
    WITH incoming AS MATERIALIZED (
      SELECT x.project_id,x.commit_sha,x.record FROM jsonb_to_recordset($2::jsonb)
        x(project_id uuid,commit_sha text,record jsonb)
    )
    INSERT INTO vcs_unmatched_ci AS current
      (repository_id,project_id,commit_sha,kind,provider,pipeline_id,external_id,revision,record)
    SELECT $1,project_id,commit_sha,record->>'kind',record->>'provider',record->>'pipelineId',record->>'externalId',
      (record->>'sequence')::bigint,record FROM incoming
    ON CONFLICT(repository_id,project_id,provider,kind,pipeline_id,external_id) DO UPDATE SET
      commit_sha=excluded.commit_sha,record=excluded.record,revision=excluded.revision,observed_at=excluded.observed_at
    WHERE excluded.revision>current.revision`,[repositoryId,JSON.stringify(pending)]);
}

export async function saveNativeRecords(tx:Transaction, access:AccessService, repositoryId:string,
  config:VcsConnectionConfig, records:NativeRecord[]) {
  const unique = new Map<string,NativeRecord>();
  for (const entry of records) {
    const key = entry.record.kind+':'+identity(entry.record);
    const prior = unique.get(key);
    if (!prior || entry.record.sequence>prior.record.sequence) unique.set(key,entry);
  }
  records = [...unique.values()];
  const {client} = tx;
  const {rows:mappings} = await client.query<{id:string;key:string}>(`
    SELECT p.id,p.key FROM vcs_repository_projects mapping JOIN projects p ON p.id=mapping.project_id
    WHERE mapping.repository_id=$1 AND NOT p.archived ORDER BY p.id FOR KEY SHARE OF mapping`,[repositoryId]);
  if (!mappings.length) return;
  const {saveDevopsRecords} = await import('../devops');
  const commits = await commitKeys(client,repositoryId,records);
  const previousVulnerabilities = await vulnerabilityRefs(client,repositoryId,records,mappings.map(project=>project.id));
  const pending:Pending[] = [];
  for (const project of mappings) {
    const eligible:NativeRecord['record'][] = [];
    for (const {record,commit} of records) {
      const previous = record.kind==='vulnerability' ? previousVulnerabilities.get(identity(record)) : undefined;
      const keys = new Set([...record.issueKeys,...(commit ? commits.get(commit) ?? [] : []),
        ...(previous?.get(project.id) ?? [])]);
      const issueKeys = Array.from(keys).filter(key=>key.startsWith(project.key+'-')).slice(0,50);
      const prepared = {...record,issueKeys,url:providerLink(config,record.url ?? null)};
      if (issueKeys.length || record.kind==='vulnerability' && !keys.size && !previous) eligible.push(prepared);
      else if (commit && (record.kind==='build' || record.kind==='deployment')) pending.push({project_id:project.id,commit_sha:commit,record:prepared});
    }
    if (eligible.length) await saveDevopsRecords(tx,access,project.id,{id:repositoryId,repositoryId},eligible);
  }
  await stageUnmatched(client,repositoryId,pending);
  await client.query("DELETE FROM vcs_unmatched_ci WHERE repository_id=$1 AND observed_at<statement_timestamp()-interval '30 days'",
    [repositoryId]);
}

// The push or range synchronization that brings in the commit can run after
// the CI status. Consume only the pending revisions that now have an issue key.
export async function reconcileNativeCommits(tx:Transaction, access:AccessService, repositoryId:string, commits:string[]) {
  if (!commits.length) return;
  const {rows} = await tx.client.query<Replay>(`
    WITH linked AS MATERIALIZED (
      SELECT n.repository_id,n.project_id,n.provider,n.kind,n.pipeline_id,n.external_id,
        ARRAY(SELECT key FROM unnest(i.issue_keys) key WHERE split_part(key,'-',1)=p.key LIMIT 50) AS issue_keys
      FROM vcs_unmatched_ci n JOIN projects p ON p.id=n.project_id
      JOIN vcs_items i ON i.repository_id=n.repository_id AND i.kind='commit' AND i.external_id=n.commit_sha
      WHERE n.repository_id=$1 AND n.commit_sha=ANY($2::text[]) AND NOT p.archived AND NOT i.deleted
        AND n.observed_at>=statement_timestamp()-interval '30 days'
    )
    DELETE FROM vcs_unmatched_ci n USING linked l
    WHERE (n.repository_id,n.project_id,n.provider,n.kind,n.pipeline_id,n.external_id)=
      (l.repository_id,l.project_id,l.provider,l.kind,l.pipeline_id,l.external_id) AND cardinality(l.issue_keys)>0
    RETURNING n.project_id,n.record,l.issue_keys`,[repositoryId,commits]);
  const projects = new Map<string,DevopsRecordInput[]>();
  for (const {project_id,record,issue_keys} of rows) {
    const parsed = devopsRecordSchema.safeParse(record);
    if (!parsed.success) continue;
    const batch = projects.get(project_id) ?? [];
    batch.push({...parsed.data,issueKeys:issue_keys});
    projects.set(project_id,batch);
  }
  if (!projects.size) return;
  const {saveDevopsRecords} = await import('../devops');
  for (const [projectId,batch] of projects)
    await saveDevopsRecords(tx,access,projectId,{id:repositoryId,repositoryId},batch);
}
