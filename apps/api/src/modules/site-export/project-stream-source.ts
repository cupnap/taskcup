import {commentAudienceSql, commentSubjectKeys, missingCommentGroup} from '../../core/comment-audience';
import { documentToMarkdown, idSchema, type Actor, type RichDocument, type SiteProjectStreamHeader, type SiteProjectStreamRecord } from '@taskcup/shared';
import { AccessService, Database } from '../../core';
import { projectDirectoryPeople } from '../../core/guest-access';
import { currentQueuedActor, queueCredential } from '../../core/queued-actor';
import { registeredPerson } from '../../core/selectable-people';
import { customFieldHistorySnapshot, IssueAttachments } from '../issues';
import { readableFilterSharing } from '../query';
import { projectFieldCatalogue } from './project-stream-fields';
import { ProjectExportChanged, ProjectStreamIntegrity } from './project-stream-integrity';
import { projectExportPageSize as pageSize, projectIssuePage, type ProjectIssueRow } from './project-stream-page';

type RecordKind = SiteProjectStreamRecord['kind'];
type Payload = SiteProjectStreamRecord['data'];
type ArchiveRecord = (kind:RecordKind,data:Payload)=>string;
const chunkSize = 48 * 1024;
// Allow 16,000 late issues in broad batches and up to 256k records (including
// relations and attachment chunks). A writer can only extend a narrow chain 32 times.
const lateIssuePages = 32;
const lateRecordLimit = 256 * 1024;
const line = (value:unknown) => JSON.stringify(value)+'\n';
const historyValue = (column:'h.old_value'|'h.new_value') =>
  `CASE WHEN h.field LIKE 'customFields.%' THEN ${customFieldHistorySnapshot('h.field',column)} ELSE ${column} END`;

export function portableDescription(description:string, document:RichDocument|null) {
  const text = document ? documentToMarkdown(document) : description;
  return text.replace(/@\[(?:team:)?[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\]/gi,'@…');
}

const referenceCatalogues = {
  component:{action:'components.view',column:'c.id',order:'c.id',sql:`
    SELECT c.id,c.name,lower(c.name) AS "nameKey",c.description,c.archived,c.default_assignee,CASE WHEN NOT lead.anonymous_author THEN lead.id END AS lead
    FROM project_components c LEFT JOIN users lead ON lead.id=c.lead_id WHERE c.project_id=$1`},
  version:{action:'releases.manage',column:'id',order:'position',sql:`
    SELECT id,name,lower(name) AS "nameKey",description,start_date,release_date,released,archived,position
    FROM release_versions WHERE project_id=$1`},
} as const;
const referenceKinds = ['component','version'] as const;
type CatalogueRow = Payload & {nameKey:string};

const catalogueQueries: readonly [RecordKind,string][] = [
  ['permissionScheme',`SELECT s.name,jsonb_object_agg(r.action,r.principals) AS rules FROM projects p
    JOIN permission_schemes s ON s.id=p.permission_scheme_id JOIN project_permission_rules r ON r.scheme_id=s.id
    WHERE p.id=$1 GROUP BY s.id`],
  ['notificationScheme',`SELECT s.name,s.rules,p.notification_rules AS overrides FROM projects p
    JOIN notification_schemes s ON s.id=p.notification_scheme_id WHERE p.id=$1`],
];

const relations: readonly [RecordKind,string,string][] = [
  ['comment',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,c.id,CASE WHEN NOT author.anonymous_author THEN author.id END AS author,c.body,c.created_at,c.edited_at,
    CASE WHEN c.visibility_kind='public' THEN NULL
      WHEN ${missingCommentGroup('c.visibility_kind','c.visibility_target')} THEN jsonb_build_object('type','role','id','admin')
      ELSE jsonb_strip_nulls(jsonb_build_object('type',c.visibility_kind,'id',c.visibility_target)) END AS visibility
    FROM issue_comments c JOIN issues i ON i.id=c.issue_id JOIN users author ON author.id=c.author_id
    WHERE i.id=ANY($1::uuid[]) AND ${commentAudienceSql('c',`SELECT ${commentSubjectKeys('$2','$3')}`)}`,'id::text'],
  ['worklog',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,w.id,CASE WHEN NOT author.anonymous_author THEN author.id END AS author,
      w.seconds,w.started_at,w.comment,w.restriction,w.created_at,w.updated_at
    FROM worklog_entries w JOIN issues i ON i.id=w.issue_id JOIN users author ON author.id=w.author_id
    WHERE i.id=ANY($1::uuid[]) AND (w.restriction IS NULL OR w.restriction IN (
      SELECT unnest(permission_subjects($2,$3,false))))`,'id::text'],
  ['estimate',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,w.original_seconds,w.remaining_seconds
    FROM worklog_estimates w JOIN issues i ON i.id=w.issue_id WHERE i.id=ANY($1::uuid[])`,"''::text"],
  ['fieldValue',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,f.id AS field,f.name,f.kind,v.value,v.text_value,v.number_value,
      v.date_value,v.time_value,u.id AS user_email,v.list_value
    FROM customfield_values v JOIN issues i ON i.id=v.issue_id JOIN customfield_definitions f ON f.id=v.field_id
    LEFT JOIN users u ON u.id=v.user_value AND NOT u.anonymous_author
    WHERE i.id=ANY($1::uuid[]) AND customfield_visible(f,i.project_id,i.type_id)`,'field::text'],
  ['componentLink',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,c.component_id AS component FROM issue_components c JOIN issues i ON i.id=c.issue_id
    WHERE i.id=ANY($1::uuid[])`,'component::text'],
  ['versionLink',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,v.field,v.version_id AS version FROM release_issue_versions v JOIN issues i ON i.id=v.issue_id
    WHERE i.id=ANY($1::uuid[])`,"field||':'||version::text"],
  ['watcher',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,u.id AS "user"
    FROM issue_watchers w JOIN issues i ON i.id=w.issue_id JOIN users u ON u.id=w.user_id
    WHERE i.id=ANY($1::uuid[]) AND ${registeredPerson('u')}`,'"user"::text'],
  ['vote',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,u.id AS "user"
    FROM issue_votes v JOIN issues i ON i.id=v.issue_id JOIN users u ON u.id=v.user_id
    WHERE i.id=ANY($1::uuid[]) AND ${registeredPerson('u')}`,'"user"::text'],
  ['history',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,h.id,CASE WHEN NOT author.anonymous_author THEN author.id END AS author,
      h.field,${historyValue('h.old_value')} AS before,${historyValue('h.new_value')} AS after,
      h.created_at,h.worklog_restriction AS restriction,f.kind AS "customFieldKind"
    FROM issue_history h JOIN issues i ON i.id=h.issue_id JOIN users author ON author.id=h.actor_id
    LEFT JOIN customfield_definitions f ON f.id=CASE WHEN h.field LIKE 'customFields.%'
      AND pg_input_is_valid(substr(h.field,14),'uuid') THEN substr(h.field,14)::uuid END
    WHERE i.id=ANY($1::uuid[]) AND (h.worklog_restriction IS NULL OR h.worklog_restriction IN (
      SELECT unnest(permission_subjects($2,$3,false))))
      AND h.reference_project_id IS NULL
      AND (h.field IN ('title','description','descriptionVersion','labels','dueDate','storyPoints','statusId','typeId','priorityId',
        'securityLevelId','resolvedAt','worklog.original','worklog.remaining','assigneeId','components','resolutionId')
        OR f.id IS NOT NULL AND customfield_visible(f,i.project_id,i.type_id))
    `,'id::text'],
  ['attachment',`SELECT i.id AS "sourceIssue",i.project_id AS "sourceProject",i.number AS issue,a.id,CASE WHEN NOT author.anonymous_author THEN author.id END AS author,a.name,a.size,a.created_at
    FROM issue_attachments a JOIN issues i ON i.id=a.issue_id JOIN users author ON author.id=a.author_id
    WHERE i.id=ANY($1::uuid[]) AND i.project_id NOT IN (SELECT policy_blocked_projects('attachments'))`,'id::text'],
];

type ReferenceKind = 'user' | 'principal' | 'projectReference' | 'resolution';
type ReferenceRow = {kind:ReferenceKind;data:Payload};

class ProjectReferences {
  private readonly pending = new Map<ReferenceKind,Set<string>>();
  private readonly emitted = new Map<ReferenceKind,Set<string>>();

  add(kind:ReferenceKind, value:unknown) {
    if (typeof value!=='string' || (kind!=='principal' && !idSchema.safeParse(value).success) ||
        this.emitted.get(kind)?.has(value)) return;
    const queued = this.pending.get(kind) ?? new Set<string>();
    queued.add(value);
    this.pending.set(kind,queued);
  }

  personPrincipal(value:unknown) {
    if (typeof value!=='string' || !/^(group|role|user):/.test(value)) return;
    this.add('principal',value);
    if (value.startsWith('user:')) this.add('user',value.slice(5));
  }

  field(kind:unknown, value:unknown) {
    for (const reference of Array.isArray(value) ? value : [value]) {
      if (kind==='user' || kind==='users') this.add('user',reference);
      if ((kind==='group' || kind==='groups') && typeof reference==='string' && idSchema.safeParse(reference).success)
        this.personPrincipal('group:'+reference);
      if (kind==='project') this.add('projectReference',reference);
    }
  }

  async *drain(db:Database,access:AccessService,actor:Actor,projectId:string):AsyncGenerator<ReferenceRow> {
    for (const [kind,references] of this.pending) {
      const ids = [...references];
      this.pending.delete(kind);
      let output;
      if (kind==='user') {
        const roster = projectDirectoryPeople('$3');
        output = await db.pool.query<Payload>(`
          WITH roster AS MATERIALIZED (
            SELECT person.user_id FROM (${roster}) person
            WHERE person.user_id=ANY(array_append($1::uuid[],$2::uuid))
          )
          SELECT u.id,u.name,CASE WHEN NOT u.service_account AND ${registeredPerson('u')}
            AND (u.id=$2 OR (u.id IN (SELECT user_id FROM roster) AND $2 IN (SELECT user_id FROM roster)))
            AND directory_visible_email(u,p,$2)=u.email THEN u.email END AS email
          FROM users u CROSS JOIN directory_policy p
          WHERE u.id=ANY($1::uuid[]) AND NOT u.anonymous_author
          ORDER BY u.id`,[ids,actor.id,projectId]);
      } else if (kind==='principal') {
        output = await db.pool.query<Payload>(`
          SELECT 'role:'||r.id AS token,r.name FROM permission_roles r WHERE 'role:'||r.id=ANY($1::text[])
          UNION ALL SELECT 'group:'||g.id,g.name FROM permission_groups g WHERE 'group:'||g.id=ANY($1)
          UNION ALL SELECT 'user:'||u.id,u.name FROM users u WHERE 'user:'||u.id=ANY($1) AND NOT u.anonymous_author
          ORDER BY token`,[ids]);
      } else if (kind==='projectReference') {
        const scope = access.accessibleProjects(actor,'project.view','read');
        output = await db.pool.query<Payload>(`
          SELECT p.id,p.key,p.name FROM (${scope.sql}) visible JOIN projects p USING(id)
          WHERE p.id=ANY($${scope.values.length+1}::uuid[]) ORDER BY p.id`,[...scope.values,ids]);
      } else {
        output = await db.pool.query<Payload>('SELECT id,name FROM issue_resolutions WHERE id=ANY($1::uuid[]) ORDER BY id',[ids]);
      }
      const emitted = this.emitted.get(kind) ?? new Set<string>();
      for (const id of ids) emitted.add(id);
      this.emitted.set(kind,emitted);
      for (const data of output.rows) yield {kind,data};
    }
  }
}

function collectHistoryReferences(value:unknown,fieldKind:unknown,references:ProjectReferences) {
  if (typeof value!=='string') return;
  let parsed:unknown;
  try { parsed=JSON.parse(value); } catch { return; }
  if (!Array.isArray(parsed)) return;
  for (const entry of parsed as unknown[]) {
    if (entry && typeof entry==='object' && 'value' in entry)
      references.field('kind' in entry ? entry.kind : fieldKind,entry.value);
  }
}

async function* relatedRows(db:Database,sql:string,key:string,values:readonly unknown[],signal:AbortSignal,
  projectId:string,owners:ReadonlyMap<string,number>) {
  const number = '$'+(values.length+1);
  const cursor = '$'+(values.length+2);
  let after = 0;
  let next = '';
  for (;;) {
    signal.throwIfAborted();
    const {rows} = await db.pool.query<Payload & {issue:number;cursor:string;sourceIssue:string;sourceProject:string}>(`
      SELECT q.*,${key} AS cursor FROM (${sql}) q
      WHERE (issue,${key})>(${number}::int,${cursor}::text)
      ORDER BY issue,cursor LIMIT ${pageSize}`,[...values,after,next]);
    for (const {cursor,sourceIssue,sourceProject,...data} of rows) {
      if (sourceProject!==projectId || owners.get(sourceIssue)!==data.issue) throw new ProjectExportChanged();
      after = data.issue;
      next = cursor;
      yield data;
    }
    if (rows.length<pageSize) break;
  }
}

export async function* projectLines(db:Database,access:AccessService,attachments:IssueAttachments,
  actor:Actor,projectId:string,header:SiteProjectStreamHeader,signal:AbortSignal) {
  try {
    yield* readProjectLines(db,access,attachments,actor,projectId,header,signal);
  } catch (error) {
    if (signal.aborted) return;
    const changed = error instanceof ProjectExportChanged;
    yield line({error:changed
      ? {code:'SITE_PROJECT_EXPORT_CHANGED',message:'Project data changed during export. Download a new archive.'}
      : {code:'SITE_PROJECT_EXPORT_INTERRUPTED',message:'Project export was interrupted. Download a new archive.'}});
  }
}

async function* readProjectLines(db:Database,access:AccessService,attachments:IssueAttachments,
  actor:Actor,projectId:string,header:SiteProjectStreamHeader,signal:AbortSignal) {
  let records = 0;
  const integrity = new ProjectStreamIntegrity(header);
  const record = (kind:RecordKind,data:Payload) => {
    integrity.record(kind,data);
    records++;
    return line({kind,data});
  };
  yield line(header);

  const credential = queueCredential(actor);
  const authorize = async () => {
    signal.throwIfAborted();
    const live = await currentQueuedActor(db.pool,actor.id,projectId,credential);
    if (!live) throw new ProjectExportChanged();
    await access.requireProject(live,'site-export.project.view',projectId,db.pool,undefined,'read');
    await access.requireProject(live,'workflow.manage',projectId,db.pool,undefined,'read');
    return live;
  };
  const initial = await authorize();
  const scope = {projectId};
  const refs = new ProjectReferences();
  const [{rows:[audience]}, components, versions, sprints, permissions, security, notifications, fields, participants] = await Promise.all([
    db.pool.query<{tokens:string[]}>('SELECT permission_subjects($1,$2,false) AS tokens',[initial.id,projectId]),
    access.can(initial,'components.view',scope),
    access.can(initial,'releases.manage',scope),
    access.can(initial,'board.view',scope),
    access.can(initial,'permissions.manage',scope),
    access.can(initial,'permissions.security',scope),
    access.can(initial,'notification.manage',scope),
    access.can(initial,'customfields.manage',scope),
    access.can(initial,'issue-extras.watchers.view',scope),
  ]);
  const allowed = new Map<RecordKind,boolean>([
    ['component',components],['componentLink',components],['version',versions],
    ['versionLink',versions],['permissionScheme',permissions],['notificationScheme',notifications],
    ['fieldValue',fields],['watcher',participants],['vote',participants],
  ]);
  const tokens = audience?.tokens ?? [];
  const {rows:levels} = await db.pool.query<Payload & {principals:string[]}>(`
    SELECT l.id,l.name,CASE WHEN $3 THEN l.principals ELSE ARRAY(SELECT t FROM unnest(l.principals) t WHERE t=ANY($2)) END AS principals
    FROM permission_levels l WHERE l.project_id=$1 AND ($3 OR l.principals && $2) ORDER BY l.id`,
  [projectId,tokens,security]);
  const sprintIds = new Set<string>();
  if (sprints) {
    const sharing = readableFilterSharing(access,initial,'f');
    const scope = sharing.predicate.replace(/\$(\d+)/g,(_,position:string)=>'$'+(1+Number(position)));
    const {rows} = await db.pool.query<Payload & {id:string}>(`
      SELECT s.id,s.name,s.goal,s.status,s.start_date,s.end_date,s.started_at,s.completed_at,s.created_at,b.name AS board
      FROM board_sprints s JOIN boards b ON b.id=s.board_id LEFT JOIN query_saved_filters f ON f.id=b.filter_id
      WHERE s.project_id=$1 AND s.deleted_at IS NULL
        AND (b.filter_id IS NULL AND b.project_id=$1 OR f.id IS NOT NULL AND (${scope}))
      ORDER BY s.id`,[projectId,...sharing.values]);
    for (const sprint of rows) {
      sprintIds.add(sprint.id);
      yield record('sprint',sprint);
    }
  }
  for (const level of levels) {
    for (const item of level.principals) refs.personPrincipal(item);
    yield record('securityLevel',level);
  }
  let lastVersionPosition = 0;
  for (const kind of referenceKinds) {
    if (!allowed.get(kind)) continue;
    const {sql,order} = referenceCatalogues[kind];
    const {rows} = await db.pool.query<CatalogueRow>(sql+' ORDER BY '+order,[projectId]);
    for (const {nameKey,...data} of rows) {
      integrity.catalogueName(kind,nameKey);
      if (kind==='component') refs.add('user',data.lead);
      else lastVersionPosition = Math.max(lastVersionPosition,Number(data.position));
      yield record(kind,data);
    }
  }
  for (const [kind,sql] of catalogueQueries) {
    if (!allowed.get(kind)) continue;
    for (const data of (await db.pool.query<Payload>(sql,[projectId])).rows) {
      if (kind==='permissionScheme' || kind==='notificationScheme') {
        const combined = [...Object.values(data.rules as Record<string,string[]>),
          ...Object.values((data.overrides ?? {}) as Record<string,string[]|null>)];
        for (const values of combined) for (const item of values ?? []) refs.personPrincipal(item);
      }
      yield record(kind,data);
    }
  }
  if (fields) {
    for (const {kind,data} of await projectFieldCatalogue(db.pool,projectId)) yield record(kind,data);
  }
  for await (const reference of refs.drain(db,access,initial,projectId)) yield record(reference.kind,reference.data);

  if (header.mode==='project') {
    const state = {db,access,attachments,projectId,signal,refs,record,allowed,sprintIds,versions};
    yield* readProjectIssues(state,authorize);
    let remaining = lateRecordLimit;
    const late = {...state,record:(kind:RecordKind,data:Payload)=>{
      if (remaining--<=0) throw new ProjectExportChanged();
      return record(kind,data);
    }};
    yield* readLateIssues(late,integrity,authorize);
    yield* readLateCatalogues(late,integrity,authorize,lastVersionPosition);
  }
  integrity.finish();
  await authorize();
  yield line({end:true,records});
}

type ProjectRead = {
  db:Database;access:AccessService;attachments:IssueAttachments;projectId:string;signal:AbortSignal;
  refs:ProjectReferences;record:ArchiveRecord;allowed:ReadonlyMap<RecordKind,boolean>;sprintIds:ReadonlySet<string>;versions:boolean;
};

async function* readProjectIssues(state:ProjectRead,authorize:()=>Promise<Actor>) {
  const {db,access,projectId} = state;
  const {rows:[upper]} = await db.pool.query<{number:number}>(
    'SELECT coalesce(max(number),0) AS number FROM issues WHERE project_id=$1',[projectId]);
  for (let after=0;;) {
    const live = await authorize();
    const visible = access.visibleIssues({...live,readProjectId:projectId});
    const {sql,values} = projectIssuePage(visible,projectId,{after,upper:upper?.number ?? 0});
    const {rows} = await db.pool.query<ProjectIssueRow>(sql,values);
    if (!rows.length) break;
    after = rows.at(-1)!.number;
    yield* writeIssuePage(state,live,rows);
  }
}

async function* readLateIssues(state:ProjectRead,integrity:ProjectStreamIntegrity,authorize:()=>Promise<Actor>) {
  const {db,access,projectId} = state;
  for (let page=0;;page++) {
    const numbers = takePage(integrity.missingIssues());
    if (!numbers.length) break;
    if (page>=lateIssuePages) throw new ProjectExportChanged();
    const live = await authorize();
    const visible = access.visibleIssues({...live,readProjectId:projectId});
    const {sql,values} = projectIssuePage(visible,projectId,{numbers});
    const {rows} = await db.pool.query<ProjectIssueRow>(sql,values);
    if (rows.length!==numbers.length || rows.some(row=>!row.exportable || !row.id)) throw new ProjectExportChanged();
    yield* writeIssuePage(state,live,rows);
  }
}

function takePage<T>(items:Iterable<T>) {
  const page:T[] = [];
  for (const item of items) {
    page.push(item);
    if (page.length===pageSize) break;
  }
  return page;
}

async function* writeIssuePage(state:ProjectRead,live:Actor,rows:readonly ProjectIssueRow[]) {
  const {db,access,projectId,refs,record,sprintIds} = state;
  const owners = new Map<string,number>();
  for (const {id,exportable,descriptionDocument,description,...data} of rows) {
    if (!exportable || !id) continue;
    owners.set(id,data.number);
    refs.add('user',data.author);
    refs.add('user',data.assignee);
    refs.add('resolution',data.resolution_id);
    yield record('issue',{...data,board_sprint_id:sprintIds.has(String(data.board_sprint_id)) ? data.board_sprint_id : null,
      description:portableDescription(description,descriptionDocument)});
  }
  if (!owners.size) return;
  yield* readProjectRelations(state,live,owners);
  for await (const reference of refs.drain(db,access,live,projectId)) yield record(reference.kind,reference.data);
}

async function* readLateCatalogues(state:ProjectRead,integrity:ProjectStreamIntegrity,authorize:()=>Promise<Actor>,
  lastVersionPosition:number) {
  const {db,access,projectId,refs,record} = state;
  for (const kind of referenceKinds) {
    const {action,column,order,sql} = referenceCatalogues[kind];
    const missing = () => takePage(integrity.missingCatalogue(kind));
    for (let ids = missing();ids.length;ids = missing()) {
      const live = await authorize();
      if (!await access.can(live,action,{projectId})) throw new ProjectExportChanged();
      const {rows} = await db.pool.query<CatalogueRow>(sql+' AND '+column+'=ANY($2::uuid[]) ORDER BY '+order,[projectId,ids]);
      if (rows.length!==ids.length) throw new ProjectExportChanged();
      for (const {nameKey,...data} of rows) {
        integrity.catalogueName(kind,nameKey);
        if (kind==='component') refs.add('user',data.lead);
        // Keep the relative order of late versions without reusing a position read before a reorder.
        else data.position = ++lastVersionPosition;
        yield record(kind,data);
      }
      for await (const reference of refs.drain(db,access,live,projectId)) yield record(reference.kind,reference.data);
    }
  }
}

async function* readProjectRelations(state:ProjectRead,live:Actor,owners:ReadonlyMap<string,number>) {
  const {db,access,attachments,projectId,signal,refs,record,allowed,versions} = state;
  const ids = [...owners.keys()];
  const peerScope = access.visibleIssues(live);
  const localProject = '$'+(peerScope.values.length+1);
  const localIssues = '$'+(peerScope.values.length+2);
  const links = relatedRows(db,`
    WITH endpoints AS MATERIALIZED (
      SELECT l.source_id AS local,l.target_id AS peer,l.kind,false AS incoming
      FROM issue_links l WHERE l.source_id=ANY(${localIssues}::uuid[])
      UNION ALL
      SELECT l.target_id,l.source_id,l.kind,true
      FROM issue_links l JOIN issues source ON source.id=l.source_id
      WHERE l.target_id=ANY(${localIssues}::uuid[]) AND source.project_id<>${localProject}
    )
    SELECT a.id AS "sourceIssue",a.project_id AS "sourceProject",a.number AS issue,b.number AS target,k.name,k.is_symmetric,e.incoming,
      CASE WHEN b.project_id<>${localProject} THEN p.key||'-'||b.number END AS "externalKey"
    FROM endpoints e JOIN issues a ON a.id=e.local
    JOIN LATERAL (SELECT id,project_id,number,type_id,parent_id FROM (${peerScope.sql}) allowed
      WHERE id=e.peer LIMIT 1) b ON true
    JOIN projects p ON p.id=b.project_id
    JOIN issue_link_types k ON k.outward_key=e.kind
    JOIN issue_types t ON t.id=b.type_id
    WHERE b.project_id<>${localProject} OR NOT t.subtask OR EXISTS (
      SELECT FROM (${peerScope.sql}) allowed_parent WHERE id=b.parent_id
    )`,
  "coalesce(\"externalKey\",target::text)||':'||name||':'||incoming",[...peerScope.values,projectId,ids],signal,projectId,owners);
  for await (const data of links) yield record('link',data);
  for (const [kind,sql,key] of relations) {
    if (allowed.get(kind)===false) continue;
    const values:unknown[] = kind==='comment' || kind==='worklog' || kind==='history' ? [ids,live.id,projectId] : [ids];
    let readable = sql;
    if (kind==='fieldValue' || kind==='history') {
      const projects = access.accessibleProjects(live,'project.view','read');
      const query = projects.sql.replace(/\$(\d+)/g,(_,position:string)=>'$'+(values.length+Number(position)));
      values.push(...projects.values);
      if (kind==='history') readable = `WITH customfield_reference_projects AS MATERIALIZED (${query}) ${readable}`;
      else readable += ` AND (f.kind<>'project' OR v.text_value IN (SELECT id::text FROM (${query}) projects))
        ${versions ? '' : "AND f.kind NOT IN ('version','versions')"}`;
    }
    for await (const data of relatedRows(db,readable,key,values,signal,projectId,owners)) {
      refs.add('user',data.author);
      refs.personPrincipal(data.restriction);
      if (kind==='comment') {
        const visibility = data.visibility as {type:string;id?:string}|null;
        if (visibility?.id) refs.personPrincipal(visibility.type+':'+visibility.id);
        if (!visibility) delete data.visibility;
      }
      if (kind==='fieldValue') {
        refs.field(data.kind,data.value);
        refs.add('user',data.user_email);
      }
      if (kind==='watcher' || kind==='vote') refs.add('user',data.user);
      if (kind==='history') {
        const fieldKind = data.customFieldKind;
        delete data.customFieldKind;
        if (data.field==='assigneeId' || data.field==='resolutionId') {
          const referenceKind = data.field==='assigneeId' ? 'user' : 'resolution';
          refs.add(referenceKind,data.before);
          refs.add(referenceKind,data.after);
        }
        if (typeof data.field==='string' && data.field.startsWith('customFields.')) {
          collectHistoryReferences(data.before,fieldKind,refs);
          collectHistoryReferences(data.after,fieldKind,refs);
        }
      }
      if (kind==='comment' || kind==='worklog')
        data[kind==='comment' ? 'body' : 'comment'] = portableDescription(String(data[kind==='comment' ? 'body' : 'comment']),null);
      yield record(kind,data);
      if (kind==='attachment') {
        const file = await attachments.openFile(String(data.id),signal,true);
        try {
          if (file.size!==data.size) throw Error('Attachment changed during export');
          for (let offset=0;offset<file.size;offset+=chunkSize) {
            signal.throwIfAborted();
            const length = Math.min(chunkSize,file.size-offset);
            const bytes = await file.read(offset,length);
            if (bytes.length!==length) throw new ProjectExportChanged();
            yield record('attachmentChunk',{id:data.id,offset,bytes:bytes.toString('base64')});
          }
        } finally {
          await file.close();
        }
      }
    }
  }
}
