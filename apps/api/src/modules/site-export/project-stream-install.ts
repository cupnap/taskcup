import {actionRules, type Actor, type Action} from '@taskcup/shared';
import { AccessService, ApiError, type Transaction } from '../../core';
import { validatePrincipals } from '../../core/permission-principals';
import { requireSiteFeature } from '../../core/site-settings';
import { restoreIssueComponentsFrom } from '../components';
import { closedFields, restoreCustomFieldValuesFrom } from '../customfields';
import { IssueAttachments, IssueStatusChanges, recordImportedIssueHistory } from '../issues';
import { restoreIssueVersionsFrom } from '../releases';
import { projectAttachmentRangeSql } from './project-stream-attachment-range';
import { archiveFieldContextConflicts, installProjectFields } from './project-stream-fields';

export type ProjectTransferMapping = {kind:string;from:string;to:string};
const invalidBatch = () => new ApiError(400,'SITE_PROJECT_IMPORT_BATCH_FAILED','Project archive contains an invalid reference');

function data(kind:string,columns:string) {
  return `(SELECT j.* FROM transfer_records r CROSS JOIN LATERAL jsonb_to_record(r.payload) AS j(${columns})
    WHERE r.kind='${kind}')`;
}

const configurationKinds = ['securityLevel','component','version','sprint','fieldDefinition','fieldContext','permissionScheme',
  'notificationScheme','principal','resolution','projectReference','user'];
const relationKinds = ['comment','worklog','estimate','componentLink','versionLink','link','fieldValue','history','watcher','vote'];
const cursorPosition = "coalesce(right(replace($2::text,'-',''),10)::bigint,-1)";
const recordCursor = "lpad(position::text,32,'0')::uuid";

const valueTarget = `JOIN LATERAL (SELECT id FROM customfield_definitions f WHERE f.id=field.destination OR
  field.destination IS NULL AND f.name=a.name AND f.kind=a.kind AND customfield_applies(f,$1,NULL)
  ORDER BY (f.id=a.field) DESC,(f.owner_project_id=$1) DESC NULLS LAST,f.id LIMIT 1) f ON true`;

type Step = {kind:'issue'; typeIds:string[]} | {kind:'relations'} | {kind:'attachment'};

async function recordsForConfiguration({client}:Transaction,upload:string) {
  await client.query(`CREATE TEMP TABLE transfer_records ON COMMIT DROP AS
    SELECT position,record->>'kind' AS kind,record->'data' AS payload FROM site_export_project_upload_records
    WHERE upload_id=$1 AND record->>'kind'=ANY($2::text[])`,[upload,configurationKinds]);
}

async function batchRecords({client}:Transaction,upload:string,cursor:string|null,step:Step,size:number) {
  const kinds = step.kind==='relations' ? relationKinds : [step.kind];
  await client.query(`CREATE TEMP TABLE transfer_records ON COMMIT DROP AS
    SELECT position,record->>'kind' AS kind,record->'data' AS payload FROM site_export_project_upload_records
    WHERE upload_id=$1 AND position>${cursorPosition} AND record->>'kind'=ANY($3::text[])
      AND ($4::text[] IS NULL OR record->'data'->>'typeId'=ANY($4))
    ORDER BY position LIMIT $5`,[upload,cursor,kinds,step.kind==='issue' ? step.typeIds : null,size]);
  return (await client.query<{id:string}>(`SELECT ${recordCursor} AS id FROM transfer_records ORDER BY position`)).rows.map(({id})=>id);
}

async function availableKinds({client}:Transaction) {
  return new Set((await client.query<{kind:string}>('SELECT DISTINCT kind FROM transfer_records')).rows.map(({kind})=>kind));
}

async function localRefs({client}:Transaction,jobId:string) {
  await client.query(`CREATE TEMP TABLE transfer_refs ON COMMIT DROP AS
    SELECT kind,source,destination FROM site_export_project_import_refs WHERE job_id=$1`,[jobId]);
  await client.query('CREATE UNIQUE INDEX ON transfer_refs(kind,source)');
  await client.query(`SELECT set_config('taskcup.project_import_job',$1,true)`,[jobId]);
  await client.query(`CREATE OR REPLACE FUNCTION pg_temp.transfer_user(ref text) RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT destination FROM site_export_project_import_people
    WHERE job_id=current_setting('taskcup.project_import_job')::uuid AND source=lower($1)
  $$`);
}

export async function initializeStreamedProject(tx:Transaction,access:AccessService,actor:Actor,projectId:string,upload:string,
  jobId:string,mappings:ProjectTransferMapping[]) {
  await recordsForConfiguration(tx,upload);
  const available = await availableKinds(tx);
  if ((available.has('fieldDefinition') || available.has('fieldContext')) &&
      (await archiveFieldContextConflicts(tx.client,projectId,upload,
        mappings.filter(({kind})=>kind==='typeId').map(({from})=>from))).length) throw invalidBatch();
  const policies:[string,Action][] = [
    ['securityLevel','permissions.security'],['permissionScheme','permissions.manage'],['notificationScheme','notification.manage'],
    ['sprint','board.manage'],['component','components.manage'],['version','releases.manage'],['fieldDefinition','customfields.manage'],
  ];
  for (const [kind,action] of policies) {
    if (available.has(kind)) await access.requireProject(actor,action,projectId,tx.client,undefined,'write');
  }
  await localRefs(tx,jobId);
  await tx.client.query(`INSERT INTO transfer_refs SELECT kind,"from","to"
    FROM jsonb_to_recordset($1::jsonb) AS m(kind text,"from" uuid,"to" uuid)`,[JSON.stringify(mappings)]);
  await installPrincipals(tx);
  if (available.has('fieldDefinition')) await installProjectFields(tx.client,projectId);
  await installCatalogues(tx,projectId,available);
  await tx.client.query(`INSERT INTO site_export_project_import_files
    SELECT $1::uuid,a.id,left(encode(sha256(convert_to($1::uuid::text||':'||a.id::text,'UTF8')),'hex'),32)::uuid
    FROM site_export_project_upload_records r
    CROSS JOIN LATERAL jsonb_to_record(r.record->'data') AS a(id uuid)
    WHERE r.upload_id=$2 AND r.record->>'kind'='attachment'`,[jobId,upload]);
  if (available.has('resolution')) await tx.client.query(`
    INSERT INTO transfer_refs SELECT 'resolutionId',a.id,r.id FROM ${data('resolution','id uuid,name text')} a
    JOIN issue_resolutions r ON lower(r.name)=lower(a.name) AND r.retired_at IS NULL
    ON CONFLICT DO NOTHING`);
  if (available.has('projectReference')) {
    const visible = access.accessibleProjects(actor,'project.view','read');
    const target = '$'+(visible.values.length+1);
    const source = '$'+(visible.values.length+2);
    await tx.client.query(`
      INSERT INTO transfer_refs SELECT 'project',r.id,CASE WHEN r.key=u.header->'source'->>'key' THEN ${target} ELSE allowed.id END
      FROM ${data('projectReference','id uuid,key text')} r
      JOIN site_export_project_uploads u ON u.id=${source}
      LEFT JOIN projects p ON p.key=r.key
      LEFT JOIN (${visible.sql}) allowed ON allowed.id=p.id
      WHERE r.key=u.header->'source'->>'key' OR allowed.id IS NOT NULL ON CONFLICT DO NOTHING`,
    [...visible.values,projectId,upload]);
  }
  await tx.client.query(`INSERT INTO site_export_project_import_refs SELECT $1,kind,source,destination FROM transfer_refs`,[jobId]);
}

export async function finalizeStreamedProject(tx:Transaction,access:AccessService,actor:Actor,projectId:string,upload:string,jobId:string) {
  await recordsForConfiguration(tx,upload);
  await localRefs(tx,jobId);
  await installPrincipals(tx);
  const available = await availableKinds(tx);
  if (available.has('permissionScheme')) await access.requireProject(actor,'permissions.manage',projectId,tx.client,undefined,'write');
  if (available.has('notificationScheme')) await access.requireProject(actor,'notification.manage',projectId,tx.client,undefined,'write');
  await installSchemes(tx,projectId,available);
  if (available.has('permissionScheme')) await access.assertManagers(tx.client,[projectId]);
}

export async function installStreamBatch(tx:Transaction,access:AccessService,statuses:IssueStatusChanges,
  attachments:IssueAttachments,actor:Actor,projectId:string,upload:string,jobId:string,cursor:string|null,step:Step,size:number) {
  const ids = await batchRecords(tx,upload,cursor,step,size);
  if (!ids.length) return ids;
  const {client} = tx;
  const available = await availableKinds(tx);
  await localRefs(tx,jobId);
  await client.query(`CREATE TEMP TABLE transfer_issue_ids(number integer PRIMARY KEY,id uuid NOT NULL) ON COMMIT DROP`);
  await client.query(`INSERT INTO transfer_issue_ids
    SELECT i.source_number,i.issue_id FROM site_export_project_import_items i
    WHERE i.job_id=$1 AND i.issue_id IS NOT NULL AND i.source_number IN (
      SELECT candidate.value::integer FROM transfer_records r,
        LATERAL (VALUES(r.payload->>'issue'),(r.payload->>'parentNumber'),(r.payload->>'target')) candidate(value)
      WHERE candidate.value IS NOT NULL
    )`,[jobId]);
  if (step.kind==='issue') {
    await client.query(`INSERT INTO transfer_issue_ids
      SELECT (payload->>'number')::integer,gen_random_uuid() FROM transfer_records`);
    await insertStreamIssues(tx,statuses,actor,projectId,ids.length);
    await client.query(`INSERT INTO site_export_project_import_items(job_id,id,source_number,input,issue_id)
      SELECT $1,${recordCursor},i.number,'{}'::jsonb,i.id
      FROM transfer_records r JOIN transfer_issue_ids i ON i.number=(r.payload->>'number')::integer`,[jobId]);
  } else {
    if ((await client.query(`SELECT 1 FROM transfer_records r LEFT JOIN transfer_issue_ids i ON i.number=(r.payload->>'issue')::integer
      WHERE i.id IS NULL LIMIT 1`)).rowCount) throw invalidBatch();
    await installPrincipals(tx,upload);
    if (step.kind==='attachment') {
      await access.requireProject(actor,'issue.attach',projectId,client,undefined,'write');
      await installAttachments(tx,attachments,projectId,actor.id,upload,jobId);
    } else {
      if (available.has('fieldValue')) await access.requireProject(actor,'customfields.manage',projectId,client,undefined,'write');
      await installRelations(tx,projectId,actor.id,available);
      if (available.has('link')) await installExternalLinks(tx,access,actor,projectId);
    }
  }
  return ids;
}

async function insertStreamIssues(tx:Transaction,statuses:IssueStatusChanges,actor:Actor,projectId:string,count:number) {
  const {client} = tx;
  const issueRows = data('issue',`number int,title text,description text,"typeId" uuid,"statusId" uuid,"priorityId" uuid,
    author text,assignee text,labels text[],"dueDate" date,"parentNumber" int,"securityLevelId" uuid,resolution_id uuid,created_at timestamptz,
    updated_at timestamptz,resolved_at timestamptz,board_sprint_id uuid,board_rank_override text,story_points float8`);
  await client.query(`CREATE TEMP TABLE transfer_issues ON COMMIT DROP AS SELECT * FROM ${issueRows} i`);
  await client.query('CREATE UNIQUE INDEX ON transfer_issues(number)');
  await client.query('ANALYZE transfer_issues');
  await client.query(`
    CREATE TEMP TABLE transfer_allowed_status ON COMMIT DROP AS
    SELECT t.id AS type_id,status.value::uuid AS status_id
    FROM issue_types t JOIN workflow_schemes scheme ON scheme.project_id=t.project_id
    CROSS JOIN LATERAL (
      SELECT f->'statusIds' AS statuses FROM jsonb_array_elements(scheme.live->'workflows') f
      WHERE f->'typeIds' ? t.id::text OR f->'typeIds'='[]'::jsonb
      ORDER BY (f->'typeIds'='[]'::jsonb) LIMIT 1
    ) workflow CROSS JOIN LATERAL jsonb_array_elements_text(workflow.statuses) status(value)
    WHERE t.project_id=$1`,[projectId]);
  const issues = await statuses.restoreInitialIssues(tx,`
    SELECT ids.id,$1,i.number,i.title,i.description,t.destination,s.destination,p.destination,
      coalesce(pg_temp.transfer_user(i.author),(SELECT id FROM users WHERE anonymous_author),$2),pg_temp.transfer_user(i.assignee),
      i.labels,i."dueDate",parent.id,level.destination,i.created_at,i.updated_at,i.resolved_at,
      sprint.destination,i.board_rank_override,i.story_points,true,resolution.destination
    FROM transfer_issues i JOIN transfer_issue_ids ids USING(number)
    JOIN transfer_refs t ON t.kind='typeId' AND t.source=i."typeId"
    JOIN transfer_refs s ON s.kind='statusId' AND s.source=i."statusId"
    JOIN transfer_refs p ON p.kind='priorityId' AND p.source=i."priorityId"
    JOIN issue_types type ON type.id=t.destination
    JOIN transfer_allowed_status allowed ON allowed.type_id=t.destination AND allowed.status_id=s.destination
    LEFT JOIN transfer_issue_ids parent ON parent.number=i."parentNumber"
    LEFT JOIN issues ancestor ON ancestor.id=parent.id AND ancestor.project_id=$1
    LEFT JOIN issue_types parent_type ON parent_type.id=ancestor.type_id
    LEFT JOIN transfer_refs level ON level.kind='securityLevelId' AND level.source=i."securityLevelId"
    LEFT JOIN transfer_refs sprint ON sprint.kind='sprint' AND sprint.source=i.board_sprint_id
    LEFT JOIN transfer_refs resolution ON resolution.kind='resolutionId' AND resolution.source=i.resolution_id
    WHERE (i."parentNumber" IS NULL AND NOT type.subtask OR parent_type.hierarchy_level=type.hierarchy_level+1)
      AND (i."securityLevelId" IS NULL OR level.destination IS NOT NULL)
      AND (i.board_sprint_id IS NULL OR sprint.destination IS NOT NULL)`,[projectId,actor.id]);
  if (issues.rowCount!==count) throw invalidBatch();
}

async function installPrincipals({client}:Transaction,upload?:string) {
  const rows = upload ? `(SELECT record->'data'->>'token' AS token,record->'data'->>'name' AS name
    FROM site_export_project_upload_records WHERE upload_id=$1 AND record->>'kind'='principal')` : data('principal','token text,name text');
  await client.query(`
    CREATE TEMP TABLE transfer_principals ON COMMIT DROP AS
    SELECT p.token,CASE
      WHEN p.token LIKE 'user:%' THEN 'user:'||coalesce(pg_temp.transfer_user(substr(p.token,6)),pg_temp.transfer_user(p.name))::text
      WHEN p.token LIKE 'group:%' THEN (SELECT 'group:'||id::text FROM permission_groups WHERE name=p.name)
      WHEN p.token LIKE 'role:%' THEN (SELECT 'role:'||id FROM permission_roles WHERE name=p.name)
      ELSE p.token END AS destination
    FROM ${rows} p
  `,upload ? [upload] : []);
  await client.query('CREATE UNIQUE INDEX ON transfer_principals(token)');
  await client.query(`
    CREATE OR REPLACE FUNCTION pg_temp.transfer_principal(token text) RETURNS text LANGUAGE sql STABLE AS $$
      SELECT CASE WHEN EXISTS(SELECT FROM transfer_principals p WHERE p.token=$1)
        THEN (SELECT destination FROM transfer_principals p WHERE p.token=$1)
        ELSE $1 END
    $$`);
}

async function installCatalogues({client}:Transaction,projectId:string,available:Set<string>) {
  if (available.has('securityLevel')) {
    const levels = data('securityLevel','id uuid,name text,principals text[]');
    const {rows} = await client.query<{principal:string|null}>(`
      SELECT DISTINCT pg_temp.transfer_principal(p) AS principal FROM ${levels} a,unnest(a.principals) p`);
    await validatePrincipals(client,rows.flatMap(({principal})=>principal ?? []),true);
    await client.query(`INSERT INTO permission_levels(project_id,name,principals)
      SELECT $1,a.name,ARRAY(SELECT pg_temp.transfer_principal(p) FROM unnest(a.principals) p
        WHERE pg_temp.transfer_principal(p) IS NOT NULL) FROM ${levels} a
      ON CONFLICT(project_id,name) WHERE NOT retiring DO UPDATE SET principals=excluded.principals`,[projectId]);
    await client.query(`INSERT INTO transfer_refs SELECT 'securityLevelId',a.id,l.id FROM ${levels} a
      JOIN permission_levels l ON l.project_id=$1 AND l.name=a.name AND NOT l.retiring`,[projectId]);
  }
  if (available.has('component')) {
    const components = data('component','id uuid,name text,description text,archived bool,default_assignee text,lead text');
    await client.query(`INSERT INTO project_components(project_id,name,description,archived,default_assignee,lead_id)
      SELECT $1,c.name,c.description,c.archived,c.default_assignee,pg_temp.transfer_user(c.lead) FROM ${components} c
      ON CONFLICT(project_id,lower(name)) DO UPDATE SET description=excluded.description,archived=excluded.archived,
        default_assignee=excluded.default_assignee,lead_id=excluded.lead_id`,[projectId]);
    await client.query(`INSERT INTO transfer_refs SELECT 'component',a.id,c.id FROM ${components} a
      JOIN project_components c ON c.project_id=$1 AND lower(c.name)=lower(a.name)`,[projectId]);
  }
  if (available.has('version')) {
    const versions = data('version','id uuid,name text,description text,start_date date,release_date date,released bool,archived bool,position int');
    await client.query(`INSERT INTO release_versions(project_id,name,description,start_date,release_date,released,archived,position)
      SELECT $1,v.name,v.description,v.start_date,v.release_date,v.released,v.archived,
        v.position+coalesce((SELECT max(position) FROM release_versions WHERE project_id=$1),0)
      FROM ${versions} v
      ON CONFLICT(project_id,lower(name)) DO UPDATE SET description=excluded.description,start_date=excluded.start_date,
        release_date=excluded.release_date,released=excluded.released,archived=excluded.archived`,[projectId]);
    await client.query(`INSERT INTO transfer_refs SELECT 'version',a.id,v.id FROM ${versions} a
      JOIN release_versions v ON v.project_id=$1 AND lower(v.name)=lower(a.name)`,[projectId]);
  }
  if (available.has('sprint')) {
    const sprints = data('sprint','id uuid,name text,board text,goal text,status text,start_date date,end_date date,started_at timestamptz,completed_at timestamptz,created_at timestamptz');
    await client.query(`INSERT INTO boards(project_id,name,kind)
      SELECT DISTINCT $1::uuid,s.board,'scrum' FROM ${sprints} s ON CONFLICT(project_id,name) DO NOTHING`,[projectId]);
    await client.query(`INSERT INTO transfer_refs SELECT DISTINCT 'board',b.id,b.id FROM ${sprints} s
      JOIN boards b ON b.project_id=$1 AND b.name=s.board`,[projectId]);
    await client.query(`INSERT INTO transfer_refs SELECT 'sprint',s.id,gen_random_uuid() FROM ${sprints} s`);
    await client.query(`INSERT INTO board_sprints(id,project_id,board_id,name,goal,status,start_date,end_date,started_at,completed_at,created_at)
      SELECT r.destination,$1,b.id,s.name,s.goal,s.status,s.start_date,s.end_date,s.started_at,s.completed_at,s.created_at
      FROM ${sprints} s JOIN transfer_refs r ON r.kind='sprint' AND r.source=s.id JOIN boards b ON b.project_id=$1 AND b.name=s.board`,[projectId]);
  }
}

async function installRelations(tx:Transaction,projectId:string,actorId:string,available:Set<string>) {
  const {client} = tx;
  const withIssue = (kind:string,shape:string) => `${data(kind,'issue int,'+shape)} a JOIN transfer_issue_ids i ON i.number=a.issue`;
  const author = 'coalesce(pg_temp.transfer_user(a.author),(SELECT id FROM users WHERE anonymous_author),$1)';
  if (available.has('comment')) await client.query(`
    INSERT INTO issue_comments(issue_id,author_id,body,created_at,edited_at,unchecked_mentions,
      visibility_kind,visibility_target,visibility_project_id)
    SELECT i.id,${author},a.body,a.created_at,a.edited_at,true,
      CASE WHEN a.visibility->>'type' IN ('role','group') AND destination IS NULL THEN 'role'
        ELSE COALESCE(a.visibility->>'type','public') END,
      CASE WHEN a.visibility->>'type' IN ('role','group') THEN COALESCE(split_part(destination,':',2),'admin') END,
      CASE WHEN a.visibility->>'type'<>'public' THEN $2::uuid END
    FROM ${withIssue('comment','author text,body text,created_at timestamptz,edited_at timestamptz,visibility jsonb')}
    LEFT JOIN transfer_principals principal ON principal.token=(a.visibility->>'type')||':'||(a.visibility->>'id')
    `,[actorId,projectId]);
  if (available.has('worklog')) await client.query(`
    INSERT INTO worklog_entries(issue_id,project_id,author_id,seconds,started_at,comment,restriction,created_at,updated_at)
    SELECT i.id,$2,${author},a.seconds,a.started_at,a.comment,pg_temp.transfer_principal(a.restriction),a.created_at,a.updated_at
    FROM ${withIssue('worklog','author text,seconds int,started_at timestamptz,comment text,restriction text,created_at timestamptz,updated_at timestamptz')}
    WHERE a.restriction IS NULL OR pg_temp.transfer_principal(a.restriction) IS NOT NULL`,[actorId,projectId]);
  if (available.has('estimate')) await client.query(`
    INSERT INTO worklog_estimates(issue_id,original_seconds,remaining_seconds)
    SELECT i.id,a.original_seconds,a.remaining_seconds FROM ${withIssue('estimate','original_seconds int,remaining_seconds int')}`);
  if (available.has('componentLink')) await restoreIssueComponentsFrom(tx,`
    SELECT $1,i.id,r.destination FROM ${withIssue('componentLink','component uuid')}
    JOIN transfer_refs r ON r.kind='component' AND r.source=a.component`,[projectId]);
  if (available.has('versionLink')) await restoreIssueVersionsFrom(tx,`
    SELECT $1,i.id,a.field,r.destination FROM ${withIssue('versionLink','field text,version uuid')}
    JOIN transfer_refs r ON r.kind='version' AND r.source=a.version`,[projectId]);
  if (available.has('link')) await client.query(`
    INSERT INTO issue_links(source_id,target_id,kind)
    SELECT CASE WHEN k.is_symmetric THEN least(i.id,target.id) ELSE i.id END,
      CASE WHEN k.is_symmetric THEN greatest(i.id,target.id) ELSE target.id END,k.outward_key
    FROM ${withIssue('link','target int,name text,is_symmetric bool,"externalKey" text')}
    JOIN transfer_issue_ids target ON target.number=a.target
    JOIN issue_link_types k ON lower(k.name)=lower(a.name) AND k.is_symmetric=a.is_symmetric
    WHERE a."externalKey" IS NULL
    ON CONFLICT DO NOTHING`);
  for (const [kind,table] of [['watcher','issue_watchers'],['vote','issue_votes']] as const) {
    if (available.has(kind)) await client.query(`
      INSERT INTO ${table}(issue_id,user_id)
      SELECT i.id,pg_temp.transfer_user(a."user"::text) FROM ${withIssue(kind,'"user" uuid')}
      WHERE pg_temp.transfer_user(a."user"::text) IS NOT NULL ON CONFLICT DO NOTHING`);
  }
  if (available.has('fieldValue') || available.has('history')) await installReferenceValueFunctions(tx);
  if (available.has('fieldValue')) {
    const fields = data('fieldValue','field uuid,name text,kind text');
    const closed = await closedFields(client,projectId);
    if (closed.size && (await client.query(`SELECT FROM ${fields} a LEFT JOIN transfer_refs field ON field.kind='field' AND field.source=a.field
      ${valueTarget} WHERE f.id=ANY($2::uuid[]) LIMIT 1`,[projectId,[...closed.keys()]])).rowCount)
      throw new ApiError(409,'SITE_PROJECT_IMPORT_FIELD_CLOSED','Resolve the import conflicts and try again');
    await client.query(`
      INSERT INTO customfield_definitions(owner_project_id,name,kind)
      SELECT DISTINCT $1::uuid,a.name,a.kind FROM ${fields} a WHERE NOT EXISTS (
        SELECT FROM customfield_definitions f WHERE f.name=a.name AND f.kind=a.kind AND customfield_applies(f,$1,NULL)
      ) AND NOT EXISTS (SELECT FROM transfer_refs r WHERE r.kind='field' AND r.source=a.field)`,[projectId]);
    await restoreCustomFieldValuesFrom(tx,`
      SELECT i.id,f.id,portable.value,
        CASE WHEN a.kind IN ('version','project','group','select','radio') THEN portable.value#>>'{}' ELSE a.text_value END,
        a.number_value,a.date_value,a.time_value,
        CASE WHEN a.kind='user' THEN (portable.value#>>'{}')::uuid ELSE NULL END,
        CASE WHEN a.kind IN ('versions','users','groups','multiselect','checkboxes','cascade')
          THEN ARRAY(SELECT jsonb_array_elements_text(portable.value)) ELSE a.list_value END
      FROM ${withIssue('fieldValue','field uuid,name text,kind text,value jsonb,text_value text,number_value float8,date_value date,time_value timestamptz,user_email text,list_value text[]')}
      LEFT JOIN transfer_refs field ON field.kind='field' AND field.source=a.field
      ${valueTarget}
      CROSS JOIN LATERAL (SELECT pg_temp.transfer_field_value(a.kind,a.field::text,
        CASE WHEN a.kind='user' AND a.user_email IS NOT NULL THEN to_jsonb(a.user_email) ELSE a.value END) AS value) portable
      WHERE portable.value IS NOT NULL AND portable.value<>'null'::jsonb`,[projectId]);
  }
  if (available.has('history')) await recordImportedIssueHistory(tx,`
    SELECT i.id,${author},
      CASE WHEN a.field LIKE 'customFields.%' THEN coalesce('customFields.'||field.destination,a.field) ELSE a.field END,
      pg_temp.transfer_history_value(a.field,a.before),pg_temp.transfer_history_value(a.field,a.after),
      a.created_at,pg_temp.transfer_principal(a.restriction)
    FROM ${withIssue('history','author text,field text,before jsonb,after jsonb,created_at timestamptz,restriction text')}
    LEFT JOIN transfer_refs field ON field.kind='field' AND field.source::text=substr(a.field,14)
    WHERE a.restriction IS NULL OR pg_temp.transfer_principal(a.restriction) IS NOT NULL`,[actorId]);
}

async function installReferenceValueFunctions({client}:Transaction) {
  await client.query(`
    CREATE OR REPLACE FUNCTION pg_temp.transfer_field_value(kind text,field text,input jsonb) RETURNS jsonb
    LANGUAGE sql STABLE AS $$
      WITH wanted AS (
        SELECT CASE $1 WHEN 'user' THEN 'user' WHEN 'users' THEN 'user'
          WHEN 'group' THEN 'group' WHEN 'groups' THEN 'group'
          WHEN 'version' THEN 'version' WHEN 'versions' THEN 'version'
          WHEN 'project' THEN 'project'
          WHEN 'select' THEN 'option:'||$2 WHEN 'radio' THEN 'option:'||$2
          WHEN 'multiselect' THEN 'option:'||$2 WHEN 'checkboxes' THEN 'option:'||$2
          WHEN 'cascade' THEN 'option:'||$2 END AS catalogue
      ), parts AS (
        SELECT part#>>'{}' AS part,pos FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof($3)='array' THEN $3 ELSE jsonb_build_array($3) END
        ) WITH ORDINALITY AS p(part,pos)
      ), mapped AS (
        SELECT pos,COALESCE(
          CASE wanted.catalogue WHEN 'user' THEN pg_temp.transfer_user(parts.part)::text
            WHEN 'group' THEN (SELECT split_part(destination,':',2)
              FROM transfer_principals WHERE token='group:'||parts.part) END,
          r.destination::text) AS value
        FROM parts CROSS JOIN wanted LEFT JOIN transfer_refs r ON r.kind=wanted.catalogue
          AND r.source=CASE WHEN pg_input_is_valid(parts.part,'uuid') THEN parts.part::uuid END
      )
      SELECT CASE WHEN (SELECT catalogue FROM wanted) IS NULL THEN $3
        WHEN jsonb_typeof($3)='array' THEN
          coalesce((SELECT jsonb_agg(value ORDER BY pos) FROM mapped WHERE value IS NOT NULL
            AND ($1<>'cascade' OR EXISTS(SELECT FROM mapped WHERE pos=1 AND value IS NOT NULL))),'[]'::jsonb)
        ELSE (SELECT to_jsonb(value) FROM mapped WHERE pos=1) END
    $$;
    CREATE OR REPLACE FUNCTION pg_temp.transfer_history_value(field text,input jsonb) RETURNS jsonb
    LANGUAGE sql STABLE AS $$
      SELECT coalesce(CASE
        WHEN $1='assigneeId' THEN to_jsonb(pg_temp.transfer_user($2#>>'{}'))
        WHEN $1 IN ('typeId','statusId','priorityId','securityLevelId','resolutionId') THEN (
          SELECT to_jsonb(destination) FROM transfer_refs WHERE kind=$1 AND source::text=$2#>>'{}')
        WHEN $1 LIKE 'customFields.%' AND jsonb_typeof($2)='string' AND pg_input_is_valid($2#>>'{}','jsonb')
          AND jsonb_typeof(($2#>>'{}')::jsonb)='array' THEN (
          SELECT to_jsonb(coalesce(jsonb_agg(CASE WHEN jsonb_typeof(entry)='object' THEN entry||jsonb_build_object(
            'id',coalesce(f.destination::text,entry->>'id'),
            'value',pg_temp.transfer_field_value(entry->>'kind',entry->>'id',entry->'value')
          ) ELSE entry END ORDER BY pos),'[]'::jsonb)::text)
          FROM jsonb_array_elements(($2#>>'{}')::jsonb) WITH ORDINALITY AS h(entry,pos)
          LEFT JOIN transfer_refs f ON f.kind='field' AND f.source::text=entry->>'id')
        ELSE $2 END,'null'::jsonb)
    $$`);
}

async function installExternalLinks({client}:Transaction,access:AccessService,actor:Actor,projectId:string) {
  const hasLinks = await client.query(
    "SELECT FROM transfer_records WHERE kind='link' AND payload->>'externalKey' IS NOT NULL LIMIT 1");
  if (!hasLinks.rowCount) return;
  await access.requireProject(actor,'link.manage',projectId,client,undefined,'write');
  await requireSiteFeature(client,'links');
  const visible = access.visibleIssues(actor);
  const local = '$'+(visible.values.length+1);
  const records = data('link','issue int,target int,name text,is_symmetric bool,"externalKey" text,incoming bool');
  await client.query(`
    WITH endpoints AS (
      SELECT i.id AS imported,peer.id AS existing,k.outward_key,k.is_symmetric,
        coalesce(a.incoming,false) AS incoming
      FROM ${records} a JOIN transfer_issue_ids i ON i.number=a.issue
      JOIN projects p ON p.key=upper(split_part(a."externalKey",'-',1)) AND p.id<>${local} AND NOT p.archived
      JOIN LATERAL (SELECT id FROM (${visible.sql}) allowed WHERE project_id=p.id AND number=a.target LIMIT 1) peer ON true
      JOIN issue_link_types k ON lower(k.name)=lower(a.name) AND k.is_symmetric=a.is_symmetric AND k.retired_at IS NULL
    )
    INSERT INTO issue_links(source_id,target_id,kind)
    SELECT CASE WHEN is_symmetric THEN least(imported,existing) WHEN incoming THEN existing ELSE imported END,
      CASE WHEN is_symmetric THEN greatest(imported,existing) WHEN incoming THEN imported ELSE existing END,outward_key
    FROM endpoints
    ON CONFLICT DO NOTHING`,[...visible.values,projectId]);
}

async function installSchemes({client}:Transaction,projectId:string,available:Set<string>) {
  if (available.has('permissionScheme')) {
    const {rows:[scheme]} = await client.query<{id:string}>(`
      INSERT INTO permission_schemes(name)
      SELECT left(s.name,100)||' · '||p.key||' · '||left(gen_random_uuid()::text,8)
      FROM projects p CROSS JOIN ${data('permissionScheme','name text')} s WHERE p.id=$1 RETURNING id`,[projectId]);
    if (!scheme) throw invalidBatch();
    const {rows:configured} = await client.query<{action:string;principals:(string|null)[]}>(`
      SELECT a.key AS action,ARRAY(SELECT pg_temp.transfer_principal(p) FROM jsonb_array_elements_text(a.value) p) AS principals
      FROM ${data('permissionScheme','rules jsonb')} s CROSS JOIN LATERAL jsonb_each(s.rules) a
    `);
    if (configured.some(rule=>rule.principals.includes(null))) throw invalidBatch();
    await validatePrincipals(client,configured.flatMap(rule=>rule.principals as string[]));
    for (const table of ['permission_rules','permission_extension_rules'] as const) {
      const entries = configured.filter(({action}) => Boolean(actionRules[action as Action]?.extensionRule) ===
        (table==='permission_extension_rules') && actionRules[action as Action]?.scope==='project');
      await client.query(`
        INSERT INTO ${table}(scheme_id,action,principals)
        SELECT $1,action,principals FROM jsonb_to_recordset($2::jsonb) AS r(action text,principals text[])
        ON CONFLICT(scheme_id,action) DO UPDATE SET principals=excluded.principals`,
      [scheme.id,JSON.stringify(entries)]);
    }
    await client.query('UPDATE projects SET permission_scheme_id=$2 WHERE id=$1',[projectId,scheme.id]);
  }
  if (available.has('notificationScheme')) {
    const {rows:[source]} = await client.query<{name:string;rules:Record<string,string[]|null>;overrides:Record<string,string[]|null>}>(
      `SELECT * FROM ${data('notificationScheme','name text,rules jsonb,overrides jsonb')} s`);
    if (!source) throw invalidBatch();
    const {rows:principals} = await client.query<{token:string;destination:string|null}>('SELECT * FROM transfer_principals');
    const mapped = new Map(principals.map(row=>[row.token,row.destination]));
    const remap = (rules:Record<string,string[]|null>)=>Object.fromEntries(Object.entries(rules).map(([kind,items])=>
      [kind,items?.map(item=>mapped.has(item) ? mapped.get(item) : item).filter(item=>typeof item==='string') ?? null]));
    const {rows:[scheme]} = await client.query<{id:string}>(`
      INSERT INTO notification_schemes(name,rules)
      SELECT left($2,100)||' · '||p.key||' · '||left(gen_random_uuid()::text,8),$3 FROM projects p WHERE p.id=$1 RETURNING id`,
    [projectId,source.name,remap(source.rules)]);
    await client.query('UPDATE projects SET notification_scheme_id=$2,notification_rules=$3 WHERE id=$1',
      [projectId,scheme!.id,remap(source.overrides)]);
  }
}

async function installAttachments(tx:Transaction,attachments:IssueAttachments,projectId:string,actorId:string,uploadId:string,jobId:string) {
  const {client} = tx;
  const {rows:entries} = await client.query<{id:string;destination:string;issue_id:string;name:string;size:number;author_id:string;created_at:Date}>(`
    SELECT a.id,r.destination,i.id AS issue_id,a.name,a.size,
      coalesce(pg_temp.transfer_user(a.author),(SELECT id FROM users WHERE anonymous_author),$1) AS author_id,a.created_at
    FROM ${data('attachment','id uuid,issue int,name text,size int,author text,created_at timestamptz')} a
    JOIN transfer_issue_ids i ON i.number=a.issue JOIN site_export_project_import_files r ON r.job_id=$2 AND r.source=a.id`,
  [actorId,jobId]);
  const installed:string[] = [];
  try {
    for (const entry of entries) {
      installed.push(await attachments.restoreProjectAttachment(tx,projectId,{
        issueId:entry.issue_id,authorId:entry.author_id,name:entry.name,createdAt:entry.created_at,attachmentId:entry.destination,
      },{
        size:entry.size,
        async read(offset,length) {
          const block = 48*1024;
          const first = Math.floor(offset/block)*block;
          const {rows:[result]} = await client.query<{content:Buffer|null}>(projectAttachmentRangeSql,
          [uploadId,entry.id,first,offset+length,Math.ceil((offset+length-first)/block),block,entry.size]);
          const bytes = result?.content?.subarray(offset-first,offset-first+length);
          if (bytes?.length!==length) throw invalidBatch();
          return bytes;
        },
        close:()=>Promise.resolve(),
      }));
    }
  } catch (error) {
    for (const id of installed) await attachments.discardRestoredProjectAttachment(id);
    throw error;
  }
}
