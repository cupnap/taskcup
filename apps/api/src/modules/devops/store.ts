import type { Actor, DevopsRecordInput } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, visibleIssues, type Transaction } from '../../core';

type Capture = {
  id:string; kind:DevopsRecordInput['kind']; issueIds:string[]; linkedIssueIds:string[]; revision:number; signalRevision?:number;
  status?:Extract<DevopsRecordInput,{kind:'build';status:unknown}>['status'];
  deleted:boolean;
};
type Upserted = {id:string; ordinal:number; signal_revision:number|null};

export type DevopsPublisher = {id:string; repositoryId?:string; actor?:Actor};

function writeRow(record:DevopsRecordInput, ordinal:number) {
  const {provider,kind,pipelineId:pipeline_id,externalId:external_id,sequence:revision} = record;
  const identity = {provider,kind,pipeline_id,external_id,revision,ordinal};
  if ('deleted' in record) return identity;
  const {issueKeys, sequence:_, ...item} = record;
  return {...identity,item,last_updated:item.lastUpdated,discoverable:item.kind==='vulnerability' && !issueKeys.length,
    status:'status' in item ? item.status : null,
    environment_type:item.kind==='deployment' ? item.environment.type : null};
}

async function upsert(client:PoolClient, projectId:string, publisher:DevopsPublisher, records:DevopsRecordInput[]) {
  return client.query<Upserted>(`WITH incoming AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($3::jsonb) AS x(
      provider text, kind text, pipeline_id text, external_id text, revision bigint,
      ordinal integer, item jsonb, last_updated timestamptz, status text, environment_type text, discoverable boolean
    )
  ), saved AS (
    INSERT INTO devops_records AS d(project_id,publisher_id,provider,kind,pipeline_id,external_id,
      revision,item,last_updated,status,environment_type,repository_id,discoverable,signal_revision)
    SELECT $1,$2,provider,kind,pipeline_id,external_id,revision,item,last_updated,status,environment_type,$4,
      coalesce(discoverable,false),CASE WHEN kind IN ('build','deployment') AND status IS NOT NULL THEN revision END
    FROM incoming ORDER BY provider,kind,pipeline_id,external_id
    ON CONFLICT(project_id,publisher_id,provider,pipeline_id,external_id,kind) DO UPDATE SET
      revision=excluded.revision,item=excluded.item,last_updated=excluded.last_updated,
      status=excluded.status,environment_type=excluded.environment_type,discoverable=excluded.discoverable,
      retained_at=statement_timestamp(),
      signal_revision=CASE WHEN excluded.status IS DISTINCT FROM d.status
        THEN excluded.signal_revision ELSE d.signal_revision END
    WHERE d.revision < excluded.revision
    RETURNING id,provider,kind,pipeline_id,external_id,signal_revision::float8 AS signal_revision
  )
  SELECT id,ordinal,signal_revision FROM saved JOIN incoming USING(provider,kind,pipeline_id,external_id)`,
  [projectId,publisher.id,JSON.stringify(records.map(writeRow)),publisher.repositoryId ?? null]);
}

export async function saveDevopsRecords(
  tx:Transaction, access:AccessService, projectId:string, publisher:DevopsPublisher, records:DevopsRecordInput[],
) {
  const {client} = tx;
  const {rows} = await upsert(client,projectId,publisher,records);
  if (!rows.length) return;
  const ids = rows.map(row=>row.id);
  const refs = rows.flatMap(({id,ordinal}) => {
    const record = records[ordinal]!;
    return 'issueKeys' in record ? record.issueKeys.map(key=>({id,key})) : [];
  });
  const scope = publisher.actor && visibleIssues(access,publisher.actor);
  const visible = scope?.sql.replace(/\$(\d+)/g,(_,n:string)=>'$'+(Number(n)+3));
  // Preserve unchanged rows so a concurrent trigger waiting to lock a live
  // association can still see it after a metadata-only revision commits.
  const {rows:linksChanged} = await client.query<{record_id:string;issue_id:string;linked:boolean}>(`
    WITH refs AS MATERIALIZED (
      SELECT DISTINCT x.id,split_part(x.key,'-',2)::int AS number
      FROM jsonb_to_recordset($2::jsonb) x(id uuid,key text)
      JOIN projects p ON p.id=$1 AND p.key=split_part(x.key,'-',1)
    ), matches AS (
      SELECT r.id AS record_id,i.id AS issue_id FROM refs r
      JOIN issues i ON i.project_id=$1 AND i.number=r.number
      UNION
      SELECT r.id AS record_id,a.issue_id FROM refs r
      JOIN issue_ops_key_aliases a ON a.project_id=$1 AND a.number=r.number
    ), wanted AS MATERIALIZED (
      SELECT m.record_id,m.issue_id FROM matches m JOIN issues i ON i.id=m.issue_id
      WHERE i.project_id=$1 AND i.archived_at IS NULL AND i.deleted_at IS NULL
        ${visible ? 'AND i.id IN (SELECT id FROM ('+visible+') allowed)' : ''}
    ), removed AS (
      DELETE FROM devops_issue_links l
      WHERE l.record_id=ANY($3::uuid[]) AND NOT l.triaged
        AND NOT EXISTS (SELECT FROM wanted w WHERE (w.record_id,w.issue_id)=(l.record_id,l.issue_id))
      RETURNING l.record_id,l.issue_id
    ), inserted AS (
      INSERT INTO devops_issue_links(record_id,issue_id)
      SELECT record_id,issue_id FROM wanted ORDER BY record_id,issue_id ON CONFLICT DO NOTHING
    )
    SELECT record_id,issue_id,true AS linked FROM wanted
    UNION ALL SELECT record_id,issue_id,true FROM devops_issue_links WHERE record_id=ANY($3::uuid[]) AND triaged
    UNION ALL SELECT record_id,issue_id,false FROM removed
  `,[projectId,JSON.stringify(refs),ids,...scope?.values ?? []]);
  const currentLinks = groupLinks(linksChanged.filter(link=>link.linked));
  const links = groupLinks(linksChanged);
  const captures:Capture[] = rows.map(({id,ordinal,signal_revision}) => {
    const record = records[ordinal]!;
    const deleted = 'deleted' in record;
    return {id,kind:record.kind,issueIds:[...links.get(id) ?? []],revision:record.sequence,
      signalRevision:signal_revision===record.sequence ? signal_revision : undefined,
      linkedIssueIds:deleted ? [] : [...currentLinks.get(id) ?? []],deleted,
      status:!deleted && (record.kind==='build' || record.kind==='deployment') ? record.status : undefined};
  });
  tx.publish({type:'devops.changed',payload:{projectId,captures}});
}

function groupLinks(rows:{record_id:string;issue_id:string}[]) {
  const links = new Map<string,Set<string>>();
  for (const {record_id,issue_id} of rows) {
    const issues = links.get(record_id) ?? new Set<string>();
    issues.add(issue_id);
    links.set(record_id,issues);
  }
  return links;
}

export type JiraVulnerabilityUpdate = {
  record:Extract<DevopsRecordInput,{kind:'vulnerability';status:string}>;
  associationRevision?:number;
  addIds:string[];
  removeIds:string[];
};

export async function saveJiraVulnerabilities(tx:Transaction,projectId:string,publisher:DevopsPublisher,
  batch:readonly JiraVulnerabilityUpdate[]) {
  const {client} = tx;
  const {rows:metadata} = await upsert(client,projectId,publisher,batch.map(change=>change.record));
  const deltas = batch.flatMap(({record,associationRevision,addIds,removeIds})=>associationRevision!==undefined && (addIds.length || removeIds.length)
    ? [{provider:record.provider,external_id:record.externalId,association_revision:associationRevision,add_ids:addIds,remove_ids:removeIds}]
    : []);
  const {rows:associated} = deltas.length ? await client.query<{id:string;revision:number;add_ids:string[];remove_ids:string[]}>(`
    UPDATE devops_records d SET jira_association_revision=x.association_revision,retained_at=statement_timestamp()
    FROM jsonb_to_recordset($3) x(provider text,external_id text,association_revision bigint,add_ids uuid[],remove_ids uuid[])
    WHERE d.project_id=$1 AND d.publisher_id=$2 AND d.pipeline_id='jira-security' AND d.kind='vulnerability'
      AND d.item IS NOT NULL AND d.provider=x.provider AND d.external_id=x.external_id
      AND (d.jira_association_revision IS NULL OR d.jira_association_revision<x.association_revision)
    RETURNING d.id,d.revision::float8,x.add_ids,x.remove_ids`,[projectId,publisher.id,JSON.stringify(deltas)]) : {rows:[]};
  const revisions = new Map(metadata.map(({id,ordinal})=>[id,batch[ordinal]!.record.sequence]));
  for (const {id,revision} of associated) revisions.set(id,revision);
  if (!revisions.size) return;
  const ids = [...revisions.keys()];
  const {rows:previous} = await client.query<{record_id:string;issue_id:string}>(
    'SELECT record_id,issue_id FROM devops_issue_links WHERE record_id=ANY($1::uuid[])',[ids]);
  if (associated.length) {
    const records = JSON.stringify(associated);
    await client.query(`
      DELETE FROM devops_issue_links l USING jsonb_to_recordset($1) x(id uuid,remove_ids uuid[])
      WHERE l.record_id=x.id AND l.issue_id=ANY(x.remove_ids) AND NOT l.triaged`,[records]);
    await client.query(`
      INSERT INTO devops_issue_links(record_id,issue_id)
      SELECT x.id,i.id FROM jsonb_to_recordset($2) x(id uuid,add_ids uuid[],remove_ids uuid[])
      CROSS JOIN LATERAL unnest(x.add_ids) ref(id)
      JOIN issues i ON i.id=ref.id AND i.project_id=$1 AND i.archived_at IS NULL AND i.deleted_at IS NULL
      WHERE NOT (ref.id=ANY(x.remove_ids)) ON CONFLICT DO NOTHING`,[projectId,records]);
  }
  const {rows:current} = await client.query<{record_id:string;issue_id:string}>(
    'SELECT record_id,issue_id FROM devops_issue_links WHERE record_id=ANY($1::uuid[])',[ids]);
  const priorLinks = groupLinks([...previous,...current]);
  const liveLinks = groupLinks(current);
  tx.publish({type:'devops.changed',payload:{projectId,captures:[...revisions].map(([id,revision])=>({
    id,revision,kind:'vulnerability',issueIds:[...priorLinks.get(id) ?? []],linkedIssueIds:[...liveLinks.get(id) ?? []],deleted:false,
  }))}});
}
