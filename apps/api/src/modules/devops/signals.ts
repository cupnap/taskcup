import { developmentSignalSchema, type DeliveredEvent, type DevelopmentSignalName } from '@taskcup/shared';
import type { PoolClient } from 'pg';

type Evidence = {id:string;revision:number};
export type DevelopmentSignal = {
  projectId:string;
  issueId:string;
  names:(DevelopmentSignalName|'devops.changed')[];
  repositoryId?:string;
  evidence?:Evidence[];
  securityOnly?:boolean;
};

export function developmentSignals(event:DeliveredEvent):DevelopmentSignal[] {
  if (event.type!=='devops.changed' && event.type!=='vcs.lifecycle.changed') return [];
  const {projectId} = event.payload;
  const result = new Map<string,DevelopmentSignal>();
  const add = (key:string, issueIds:string[], repositoryId?:string, evidence?:Evidence) => {
    const parsed = developmentSignalSchema.safeParse('devops.'+key);
    if (!parsed.success) return;
    for (const issueId of issueIds) {
      const signal = result.get(issueId) ?? {projectId,issueId,names:[],repositoryId};
      if (!signal.names.includes(parsed.data)) signal.names.push(parsed.data);
      if (evidence) (signal.evidence ??= []).push(evidence);
      result.set(issueId,signal);
    }
  };
  if (event.type==='devops.changed') {
    for (const capture of event.payload.captures) {
      for (const issueId of capture.issueIds) {
        const subject = result.get(issueId) ?? {projectId,issueId,names:['devops.changed'],securityOnly:true};
        subject.securityOnly = subject.securityOnly && capture.kind==='vulnerability';
        result.set(issueId,subject);
      }
      if (capture.status && capture.signalRevision!==undefined && !capture.deleted)
        add(capture.kind+'.'+capture.status,capture.linkedIssueIds,undefined,{id:capture.id,revision:capture.signalRevision});
    }
  } else {
    for (const {kind,issueIds} of event.payload.changes) add(kind,issueIds,event.payload.repositoryId);
  }
  return [...result.values()];
}

export async function liveDevelopmentSignal(client:PoolClient, signal:DevelopmentSignal, name?:DevelopmentSignalName) {
  if (signal.repositoryId) {
    const mapping = await client.query('SELECT 1 FROM vcs_repository_projects WHERE project_id=$1 AND repository_id=$2 FOR KEY SHARE',
      [signal.projectId,signal.repositoryId]);
    return !!mapping.rowCount;
  }
  const [kind,status] = name?.split('.').slice(1) ?? [];
  const links = await client.query(`
    SELECT d.id FROM jsonb_to_recordset($3::jsonb) AS expected(id uuid,revision bigint)
    JOIN devops_records d ON d.id=expected.id AND d.signal_revision=expected.revision
    JOIN devops_issue_links l ON l.record_id=d.id
    WHERE d.project_id=$1 AND l.issue_id=$2 AND d.item IS NOT NULL
      AND ($4::text IS NULL OR d.kind=$4 AND d.status=$5)
    FOR SHARE OF d,l
  `,[signal.projectId,signal.issueId,JSON.stringify(signal.evidence ?? []),kind ?? null,status ?? null]);
  return !!links.rowCount;
}
