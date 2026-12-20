import {systemActorName} from '../../core/request-locale';
import {commentAudienceCte,commentProjectKeys} from '../../core/comment-audience';
import {captureWithdrawnComment,lockWithdrawnCommentAudience,recordWithdrawnComment} from './comment-withdrawals';
import {customFieldHistorySnapshot} from './customfield-snapshot';
import {Inject, Injectable} from '@nestjs/common';
import {systemActorId} from '../../core/system-actor';
import {
  checkDocument, documentToText, createIssueCommentSchema, issueCommentPageSchema, issueActivityPageSchema, pageSchema, updateIssueCommentSchema,
  type Action, type Actor, type BulkCollectionChange, type CommentVisibility, type ExternalAuthor, type IssueActivityItem, type IssueActivityKind, type IssueComment,
  type IssueHistory, type IssueHistoryDisplay, type IssuePerson, type IssueSummary, type IssueWatchState, type Page, type Worklog,
} from '@taskcup/shared';
import type { z } from 'zod';
import {
  AccessService, ApiError, Database, parse, type Transaction,
} from '../../core';
import {putActivityProperties, type activityPropertiesInput} from '../../core/activity-properties';
import { byName, queryPage } from '../../core/pagination';
import {constantText, localeSql} from '../../core/issue-constant-text';
import { lockEditorRenderer, readEditorRenderer } from '../editor';
import {commentAudienceColumns, commentAudienceSql, commentHistoryAudienceSql, commentHistoryField, readableCommentChangeSql, commentEventAccess, commentVisibilityOptions, missingComment, presentCommentVisibility,
  resolveCommentAudience, snapshotCommentActivity, type CommentAudience} from './comment-access';
import {addCommentReaction,commentReactions} from './comment-reactions';
import { addIssueWatchers, recordIssueChanges } from './changes';
import {invokeIssueCollaboration} from './collaboration';
import { historyText, prepareText, presentText, sameText, storedText } from './documents';
import { formatIssueExtensionHistory, issueExtensionHistoryFilter, registerIssueExtension } from './extensions';
import { issueMentionEvent, issueMentionNames, presentIssueMentions, issueMentionRecipients, type MentionNames, type MentionText } from './mention-people';
import { requireLiveMutationToken } from '../../core/token-admission';
import { IssueReader, missingIssue, visibleIssues, type IssueConnection } from './reader';

registerIssueExtension({
  key:'watchers',readAction:'issue-extras.watchers.view',history:{labelKey:'issues.watchers'},
});

type WatchTarget = string | {id:string;projectId:string};
type IssueSelector = string | {id:string;projectId?:string};
const issueSelector = (issue: IssueSelector) => typeof issue === 'string' ? {key:issue} : {id:issue.id};
type RestOptions = {properties?: z.infer<typeof activityPropertiesInput>};
const commentProjection = (internal = false) => `
  ${commentAudienceColumns('c')}, ${internal ? 'NULL::timestamptz' : 'c.pinned_at'} AS "pinnedAt",
  c.id, c.issue_id AS "issueId", c.created_at AS "createdAt",
  jsonb_build_object('id',u.id,'name',u.name,${internal ? "'internal',true" : "'externalAuthor',c.external_author"}) AS person, 'comment' AS kind,
  c.body, c.body_doc AS "bodyDoc", (SELECT p.key || '-' || n.number FROM issues n JOIN projects p ON p.id=n.project_id
    WHERE n.id=c.issue_id) AS "issueKey", c.edited_at AS "editedAt", c.body_version AS version, NULL::text AS field, NULL::jsonb AS before, NULL::jsonb AS after,
  (SELECT n.project_id FROM issues n WHERE n.id=c.issue_id) AS "projectId", ${internal ? 'false' : 'c.unchecked_mentions'} AS "uncheckedMentions", c.body_plain AS "bodyPlain", u.anonymous_author AS "anonymousAuthor",
  ${internal ? 'NULL::jsonb' : "(SELECT jsonb_build_object('id',editor.id,'name',editor.name) FROM users editor WHERE editor.id=c.editor_id)"} AS editor`;
const commentColumns = commentProjection();
const commentRows = (issue: string, keys: string, scope='visible', includeDeleted=false) => `
  SELECT ${commentColumns}
  FROM issue_comments c JOIN ${scope} i ON i.id=c.issue_id
  JOIN users u ON u.id=c.author_id
  WHERE c.issue_id=${issue}${includeDeleted?'':' AND i.deleted_at IS NULL'} AND ${commentAudienceSql('c',keys)}`;
const deleted = `'{"deleted":true}'::jsonb`;
const historyValue = (column: 'old_value' | 'new_value', attachmentNames: boolean, readableSnapshot: string, language?: string) => {
  const value = `h.${column}`;
  const id = `(${value} #>> '{}')::uuid`;
  const name = (table: string, scoped = false, translations?: string) => {
    const join = translations === 'tc' ? ' JOIN issue_type_catalogue tc ON tc.id=r.catalogue_id' : '';
    const label = constantText('r', translations && language, 'name', translations);
    return `coalesce((SELECT to_jsonb(${label}) FROM ${table} r${join} WHERE r.id=${id}
      ${scoped ? 'AND (r.project_id=i.project_id OR r.project_id IN (SELECT id FROM customfield_reference_projects))' : ''}), ${deleted})`;
  };
  return `CASE WHEN ${value}='null'::jsonb THEN ${value} ELSE CASE h.field
    WHEN 'key' THEN CASE WHEN EXISTS (
      SELECT FROM (SELECT (${value}->>'projectId')::uuid AS project_id,
        (${value}->>'authorId')::uuid AS author_id,(${value}->>'assigneeId')::uuid AS assignee_id,
        (${value}->>'securityLevelId')::uuid AS security_level_id) i
      WHERE ${readableSnapshot}
    ) THEN ${value}->'key' ELSE ${deleted} END
    WHEN 'projectId' THEN coalesce((SELECT to_jsonb(p.name) FROM projects p
      WHERE p.id=${id} AND (p.id=i.project_id OR p.id IN (SELECT id FROM customfield_reference_projects))), ${deleted})
    WHEN 'typeId' THEN ${name('issue_types',true,'tc')}
    WHEN 'statusId' THEN coalesce((SELECT to_jsonb(${constantText('s', language)}) FROM issue_status_history_names s
      WHERE s.id=${id}
        AND (s.project_id=i.project_id OR s.project_id IN (SELECT id FROM customfield_reference_projects))
        AND (s.retired_at IS NULL OR s.retired_at>=h.created_at)
      ORDER BY s.retired_at NULLS LAST LIMIT 1), ${deleted})
    WHEN 'securityLevelId' THEN ${name('permission_levels',true)}
    WHEN 'priorityId' THEN ${name('issue_priorities',false,'r')}
    WHEN 'assigneeId' THEN ${name('users')}
    WHEN 'authorId' THEN ${name('users')}
    WHEN 'attachment' THEN ${attachmentNames
      ? `CASE WHEN EXISTS(SELECT FROM issue_attachments a WHERE a.id=(${value}->>'id')::uuid AND a.held_issue_id=h.issue_id) THEN ${deleted} ELSE ${value}->'name' END`
      : `coalesce((SELECT to_jsonb(a.name) FROM issue_attachments a
          WHERE a.id=(${value}->>'id')::uuid AND a.issue_id=h.issue_id), ${deleted})`}
    WHEN 'parentId' THEN CASE WHEN parent_${column}.id IS NOT NULL AND parent_${column}.deleted_at IS NULL
      THEN to_jsonb(parent_project_${column}.key || '-' || parent_${column}.number) ELSE ${deleted} END
    WHEN 'link' THEN jsonb_strip_nulls(CASE WHEN related.deleted_at IS NULL
      THEN jsonb_build_object('kind',reference.kind,'key',related_project.key || '-' || related.number,'label',reference.label)
      ELSE jsonb_build_object('kind',reference.kind,'deleted',true,'label',reference.label) END)
    ELSE CASE WHEN h.field='customFields' OR h.field LIKE 'customFields.%' THEN
      ${customFieldHistorySnapshot('h.field',value)}
      ELSE ${value} END END END`;
};
const parentReference = (column: 'old_value' | 'new_value',visible='visible') => `
  LEFT JOIN ${visible} parent_${column} ON parent_${column}.id =
    CASE WHEN h.field='parentId' THEN (h.${column} #>> '{}')::uuid END
  LEFT JOIN projects parent_project_${column} ON parent_project_${column}.id=parent_${column}.project_id`;
// A hard-deleted parent keeps its tombstone. An existing inaccessible parent hides the entire change.
const readableParentChange = (column: 'old_value' | 'new_value') => `
  (h.${column}='null'::jsonb OR parent_${column}.id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM issues existing WHERE existing.id=CASE WHEN h.field='parentId' THEN (h.${column} #>> '{}')::uuid END))`;
const historyColumns = (before:string,after:string) => `
  SELECT NULL::text AS "visibilityKind", NULL::text AS "visibilityTarget", NULL::uuid AS "visibilityProjectId",false AS "audienceGroupMissing",
    NULL::timestamptz AS "pinnedAt", h.id, h.issue_id AS "issueId", h.created_at AS "createdAt",
    CASE WHEN u.id IS NOT NULL THEN jsonb_build_object('id',u.id,'name',coalesce(h.external_author,u.name)) END AS person, 'history' AS kind,
    NULL::text AS body, NULL::jsonb AS "bodyDoc", NULL::text AS "issueKey", NULL::timestamptz AS "editedAt", NULL::integer AS version, h.field,
    ${before} AS before, ${after} AS after, i.project_id AS "projectId", NULL::boolean AS "uncheckedMentions", NULL::boolean AS "bodyPlain", false AS "anonymousAuthor", NULL::jsonb AS editor`;
const customHistoryValue = (column:'old_value'|'new_value') => `CASE WHEN h.${column}<>'null'::jsonb
  AND (h.field='customFields' OR h.field LIKE 'customFields.%')
  THEN ${customFieldHistorySnapshot('h.field','h.' + column)} ELSE h.${column} END`;
const historyRows = (issue: string, readableSnapshot: string, keys: string, attachmentNames = false, thread = false, language?: string) => {
  const referenceScope = thread ? 'visible_history_references' : 'visible';
  return `
  ${historyColumns(historyValue('old_value',attachmentNames,readableSnapshot,language),historyValue('new_value',attachmentNames,readableSnapshot,language))}
  FROM issue_history h JOIN ${thread ? 'target_issue' : 'visible'} i ON i.id=h.issue_id
  LEFT JOIN users u ON u.id=h.actor_id
  LEFT JOIN LATERAL (
    SELECT (payload->>'issueId')::uuid AS issue_id,payload->>'kind' AS kind,payload->>'label' AS label
    FROM (SELECT coalesce(nullif(h.new_value,'null'::jsonb),h.old_value) AS payload) change
    WHERE h.field='link'
  ) reference ON true
  ${parentReference('old_value',referenceScope)}
  ${parentReference('new_value',referenceScope)}
  LEFT JOIN ${referenceScope} related ON related.id=reference.issue_id
  LEFT JOIN projects related_project ON related_project.id=related.project_id
  WHERE h.issue_id=${issue} AND i.deleted_at IS NULL
    AND (h.reference_project_id IS NULL
      OR h.reference_project_id IN (SELECT id FROM customfield_reference_projects))
    AND (h.field NOT LIKE 'customFields.%' OR NOT EXISTS (
      SELECT FROM customfield_definitions d WHERE d.id=CASE WHEN pg_input_is_valid(substr(h.field,14),'uuid')
        THEN substr(h.field,14)::uuid END AND NOT customfield_visible(d,i.project_id,i.type_id)
    ) AND NOT customfield_closed(substr(h.field,14),i.project_id))
    AND (h.field NOT LIKE 'customFields%' OR
      ${customHistoryValue('old_value')} IS DISTINCT FROM to_jsonb('[]'::text) OR
      ${customHistoryValue('new_value')} IS DISTINCT FROM to_jsonb('[]'::text))
    AND (h.field<>'link' OR related.id IS NOT NULL)
    AND ${thread ? 'NOT '+commentHistoryField('h.field') : commentHistoryAudienceSql('h',keys)}
    AND (h.field<>'parentId' OR (${readableParentChange('old_value')} AND ${readableParentChange('new_value')}))`;
};
const commentHistoryRows = (issue:string,keys:string) => `
  ${historyColumns('h.old_value','h.new_value')}
  FROM issue_history h JOIN target_issue i ON i.id=h.issue_id JOIN users u ON u.id=h.actor_id
  WHERE h.issue_id=${issue} AND i.deleted_at IS NULL AND ${commentHistoryField('h.field')}
    AND (h.reference_project_id IS NULL OR h.reference_project_id IN (SELECT id FROM customfield_reference_projects))
    AND ${readableCommentChangeSql('h',keys,'readable_thread_comments')}`;
type ThreadIssue = Pick<IssueSummary,'id'|'projectId'>;

type WorklogActivity = {
  rows(issue: string, actor: string, scope: string): string;
  history(actor: string): string;
  present(rows: readonly WorklogActivityRow[], issue: ThreadIssue, actor: Actor, access: AccessService, client: IssueConnection): Promise<Worklog[]>;
};
let worklogActivity: WorklogActivity | undefined;
export function registerWorklogActivity(provider: WorklogActivity) {
  if (worklogActivity) throw new Error('Worklog activity provider is already registered');
  worklogActivity = provider;
}

// Private provider notes are projected only into the issue activity of their admitted audience.
// Public comments, comment events, exports and search continue to use their separate public store.
let internalCommentSource:{table:string;action:Action}|undefined;
export function registerInternalCommentSource(table:string,action:Action) {
  if (internalCommentSource || !/^[a-z_]+$/.test(table)) throw new Error('Invalid internal comment source');
  internalCommentSource={table,action};
}

type ActivityRow = {
  id: string;
  issueId: string;
  projectId: string;
  createdAt: Date;
  person: IssuePerson;
  pinnedAt: Date | null;
};
type WorklogActivityRow = ActivityRow & {kind: 'worklog'; before: Omit<Worklog, 'canEdit' | 'canDelete'>};

type CommentRow = ActivityRow & CommentAudience & {
  person: IssuePerson & {externalAuthor?:ExternalAuthor|null;internal?:true};
  source?: string | null;
  redactedAt?: string | null;
  withheld?: boolean;
  kind: 'comment'; editor: IssuePerson | null; anonymousAuthor: boolean; body: string; bodyDoc: unknown; editedAt: Date | null; issueKey: string; version: number; uncheckedMentions: boolean; bodyPlain: boolean;
};
type HistoryRow = Omit<ActivityRow,'person'> & { kind: 'history'; person: IssuePerson | null; field: string; before: unknown; after: unknown };
type CommentPageOptions = {
  legacyStartAt?:number; count?:boolean; orderWithoutPins?:boolean;connection?: IssueConnection; publicCommentOrigin?: string; includeInternal?: boolean};

function commentText(row: CommentRow) {
  return presentText(storedText(row.body, row.bodyDoc, row.uncheckedMentions, row.bodyPlain), row.issueKey);
}

function mentionText(row: CommentRow, document = commentText(row).document): MentionText {
  return {issueId: row.issueId, projectId: row.projectId, commentId: row.id, document};
}

function toComment(row: CommentRow, names: MentionNames, reactions:IssueComment['reactions'] = []): IssueComment {
  const {markdown, document} = commentText(row);
  const {externalAuthor,internal,...author}=row.person;
  return {
    id: row.id,
    issueId: row.issueId,
    authorId: row.person.id,
    author,
    ...(externalAuthor && {externalAuthor}),
    ...(internal && {internal}),
    ...(row.editor && {editor: row.editor}),
    body: markdown,
    bodyDocument: document,
    version: row.version,
    visibility:presentCommentVisibility(row), pinned:row.pinnedAt !== null, reactions,
    ...(!row.anonymousAuthor && presentIssueMentions(mentionText(row, document), names)),
    createdAt: row.createdAt.toISOString(),
    editedAt: row.editedAt?.toISOString() ?? null,
  };
}

function descriptionDiff(before: string, after: string) {
  const old = Array.from(before);
  const next = Array.from(after);
  let start = 0;
  let end = 0;
  const common = Math.min(old.length, next.length);
  while (start < common && old[start] === next[start]) start++;
  while (end < common - start && old[old.length - end - 1] === next[next.length - end - 1]) end++;
  const context = 32;
  const limit = 160;
  return [old, next].map((text) => {
    const changed = text.slice(start, text.length - end);
    const excerpt = changed.length <= limit ? changed.join('')
      : changed.slice(0, limit / 2).join('') + '…' + changed.slice(-limit / 2).join('');
    return (start > context ? '…' : '') + text.slice(Math.max(0, start - context), start).join('') +
      excerpt + text.slice(text.length - end, text.length - Math.max(0, end - context)).join('') +
      (end > context ? '…' : '');
  });
}

function descriptionHistoryText(value: unknown) {
  if (!value || typeof value !== 'object') return value;
  const check = checkDocument(value, {unbounded: true});
  return check.ok ? documentToText(check.document) : value;
}

function toHistory(row: HistoryRow, display: IssueHistoryDisplay | undefined, language: Actor['language']): IssueHistory {
  if (row.field === 'description') {
    const before = descriptionHistoryText(row.before);
    const after = descriptionHistoryText(row.after);
    if (typeof before === 'string' && typeof after === 'string' && before !== after && Math.max(before.length, after.length) > 240) {
      const [beforeText, afterText] = descriptionDiff(before, after);
      display = {labelKey: 'issues.description', beforeText, afterText};
    }
  }
  const person = row.person ?? {id:systemActorId,name:systemActorName(language)};
  return {
    id: row.id,
    issueId: row.issueId,
    actorId: person.id,
    actor: person,
    field: row.field,
    before: row.before,
    after: row.after,
    ...(display && {display}),
    createdAt: row.createdAt.toISOString(),
  };
}

async function historyDisplays(rows: readonly HistoryRow[], issueId: string, actor: Actor, client: IssueConnection) {
  const displays = await formatIssueExtensionHistory(rows, {issueId, actor, client});
  return new Map(rows.map((row, index) => [row, displays[index]]));
}

@Injectable()
export class IssueActivity {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly issues: IssueReader,
  ) {}

  private async pageFor<Row extends CommentRow | HistoryRow | WorklogActivityRow>(
    actor: Actor,
    targetIssue: string | ThreadIssue,
    kind: IssueActivityKind,
    page: {limit:number;cursor?:string;order?:'newest'|'oldest';count?:boolean},
    client: IssueConnection = this.db.pool,
    options: CommentPageOptions = {},
  ) {
    const issue = typeof targetIssue==='string' ? await this.issues.findReadable(actor,{key:targetIssue},client) : targetIssue;
    const visible = visibleIssues(this.access, actor, true);
    const projects = this.access.accessibleProjects(actor, 'project.view', 'read');
    const references = projects.sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (visible.values.length + Number(index)));
    const values: unknown[] = [...visible.values, ...projects.values, issue.id];
    const issueParam = '$' + values.length;
    const person = '$' + values.push(actor.id);
    const target = `target_issue AS MATERIALIZED (SELECT * FROM visible WHERE id=${issueParam})`;
    const audience = commentAudienceCte(person,'SELECT project_id FROM target_issue');
    const keys = '(SELECT keys FROM comment_audience)';
    const queries: string[] = [];
    if (kind === 'all' || kind === 'comments') {
      if (options.publicCommentOrigin) {
        queries.push(`SELECT ${commentColumns},(${options.publicCommentOrigin}) AS source,
          to_char(coalesce(c.redacted_source_at,c.redacted_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "redactedAt",
          c.redaction_withheld AS withheld FROM issue_comments c JOIN target_issue i ON i.id=c.issue_id
          JOIN users u ON u.id=c.author_id WHERE c.issue_id=${issueParam} AND i.deleted_at IS NULL AND c.visibility_kind='public'`);
      } else {
        queries.push(commentRows(issueParam, keys,'target_issue'));
        if (internalCommentSource && options.includeInternal) {
          const {table,action} = internalCommentSource;
          const access = this.internalCommentAccess(actor,action,'(SELECT project_id FROM target_issue)',values);
          queries.push(`SELECT ${commentProjection(true)} FROM ${table} c JOIN target_issue i ON i.id=c.issue_id
            JOIN users u ON u.id=c.author_id WHERE c.issue_id=${issueParam} AND i.deleted_at IS NULL
            AND ${access} AND ${commentAudienceSql('c',keys)}`);
        }
      }
    }
    if (kind === 'all' || kind === 'history') {
      const worklogFilter = worklogActivity?.history('$' + values.push(actor.id)) ?? '';
      const readableSnapshot = this.access.issueSnapshotVisibility(actor, value => '$' + values.push(value));
      const filters = issueExtensionHistoryFilter(this.access,actor,values) + worklogFilter;
      queries.push(
        historyRows(issueParam,readableSnapshot,keys,false,true,localeSql(actor.language)) + filters,
        commentHistoryRows(issueParam,keys) + filters,
      );
    }
    if (worklogActivity && (kind === 'all' || kind === 'worklog'))
      queries.push(`SELECT NULL::text,NULL::text,NULL::uuid,false,NULL::timestamptz,w.id,w."issueId",w."createdAt",w.person,w.kind,w.body,NULL::jsonb AS "bodyDoc",
        NULL::text AS "issueKey",w."editedAt",NULL::int AS version,w.field,w.before,w.after,
        NULL::uuid AS "projectId",NULL::boolean AS "uncheckedMentions",NULL::boolean AS "bodyPlain",false AS "anonymousAuthor",NULL::jsonb AS editor
        FROM (${worklogActivity.rows(issueParam,person,'target_issue')}) w`);
    const direction = page.order === 'oldest' ? 'asc' : 'desc';
    const chronology = [{column:'createdAt',direction}] as const;
    const pinnedFirst = [{column:'pinnedAt',direction:'desc',nulls:'last'},...chronology] as const;
    const order = {keys:kind === 'comments' && !options.orderWithoutPins ? pinnedFirst : chronology,id:{column:'id',direction}} as const;
    const result = queries.length ? await queryPage<Row>(
      this.db,
      {
        with: `WITH visible AS NOT MATERIALIZED (${visible.sql}),
          customfield_reference_projects AS MATERIALIZED (${references}), ${target}, ${audience},
          visible_history_references AS MATERIALIZED (
            SELECT i.id,i.project_id,i.number,i.deleted_at FROM visible i WHERE i.id IN (
              SELECT CASE WHEN h.field='parentId' THEN (v.value #>> '{}')::uuid ELSE (v.value->>'issueId')::uuid END
              FROM issue_history h CROSS JOIN LATERAL (VALUES(h.old_value),(h.new_value)) v(value)
              WHERE h.issue_id=${issueParam} AND h.field IN ('parentId','link')
            )
          ),
          readable_thread_comments AS MATERIALIZED (
            SELECT c.issue_id,c.id::text AS comment_id FROM issue_comments c JOIN target_issue i ON i.id=c.issue_id
            WHERE c.issue_id=${issueParam} AND ${commentAudienceSql('c',keys)}
          ) `,
        sql: queries.length===1 ? queries[0]! : queries,
        values,legacySkip:options.legacyStartAt,
      },
      page,
      order,
      client,
    ) : {items: [], nextCursor: null};
    return {issue, issueId: issue.id, result};
  }

  async comment(actor: Actor, key: IssueSelector, id: string, includeInternal = false) {
    const issue = await this.issues.findReadable(actor, issueSelector(key));
    const row = await this.readComment(this.db.pool,actor,issue,id,false,includeInternal);
    return this.presentComment(row,this.db.pool,actor);
  }

  private internalCommentAccess(actor:Actor,action:Action,project:string,values:unknown[]) {
    const allowed=this.access.accessibleProjects(actor,action,'read');
    const offset=values.length;
    values.push(...allowed.values);
    const sql=allowed.sql.replace(/\$(\d+)/g,(_,parameter:string)=>'$'+(offset+Number(parameter)));
    return `EXISTS(SELECT FROM (${sql}) note_project WHERE note_project.id=${project})`;
  }

  private async presentComment(row: CommentRow, client: IssueConnection, actor: Actor) {
    const names = await issueMentionNames(client, this.access, actor, [mentionText(row)]);
    const reactions = await commentReactions(client,[row.id],actor.id);
    return toComment(row,names,reactions.get(row.id));
  }

  private async readComment(client: IssueConnection, actor: Actor, issue: ThreadIssue, commentId: string, lock = false, includeInternal = false) {
    const {rows:[row]} = await client.query<CommentRow>(
      `WITH ${commentAudienceCte('$3','SELECT $4::uuid AS project_id')}
       SELECT ${commentColumns} FROM issue_comments c JOIN users u ON u.id=c.author_id
       WHERE c.id=$1 AND c.issue_id=$2 AND ${commentAudienceSql('c','(SELECT keys FROM comment_audience)')}
       ${lock ? 'FOR UPDATE OF c' : ''}`,
      [commentId,issue.id,actor.id,issue.projectId],
    );
    if (row) return row;
    const source = includeInternal && internalCommentSource;
    if (source && await this.access.can(actor,source.action,{projectId:issue.projectId,issueId:issue.id},client,'read')) {
      const {rows:[note]} = await client.query<CommentRow>(`
        WITH ${commentAudienceCte('$3','SELECT $4::uuid AS project_id')}
        SELECT ${commentProjection(true)}
        FROM ${source.table} c JOIN users u ON u.id=c.author_id WHERE c.issue_id=$1 AND c.id=$2
        AND ${commentAudienceSql('c','(SELECT keys FROM comment_audience)')}
        ${lock ? 'FOR UPDATE OF c' : ''}`,[issue.id,commentId,actor.id,issue.projectId]);
      if (note) return note;
    }
    throw missingComment();
  }

  commentProperties<T>(actor: Actor, id: string, write: boolean, work: (client: Transaction['client']) => Promise<T>) {
    return this.db.transaction(async tx => {
      if (!write) await tx.client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {rows:[parent]} = await tx.client.query<{issue_id:string}>('SELECT issue_id FROM issue_comments WHERE id=$1',[id]);
      if (!parent) throw missingComment();
      const selector = {id:parent.issue_id};
      if (write) await this.lockComment(tx,actor,selector,id,undefined,true);
      else await this.readComment(tx.client,actor,await this.issues.findReadable(actor,selector,tx.client),id);
      return work(tx.client);
    }).catch((error:unknown) => {
      if (error instanceof ApiError && error.getStatus() === 404) throw missingComment();
      throw error;
    });
  }

  async commentsByIds(actor: Actor, ids: string[], client: IssueConnection = this.db.pool) {
    if (!ids.length) return [];
    const visible = visibleIssues(this.access, actor, true);
    const requested = '$' + (visible.values.length + 1);
    const person = '$' + (visible.values.length + 2);
    const {rows} = await client.query<CommentRow>(
      `WITH visible AS NOT MATERIALIZED (${visible.sql}),
        matched AS MATERIALIZED (
          SELECT c.id,i.project_id FROM issue_comments c JOIN visible i ON i.id=c.issue_id
          WHERE c.id=ANY(${requested}::uuid[]) AND i.deleted_at IS NULL
        ),
        ${commentAudienceCte(person,'SELECT DISTINCT project_id FROM matched')}
       SELECT ${commentColumns} FROM matched m JOIN issue_comments c ON c.id=m.id JOIN users u ON u.id=c.author_id
       WHERE ${commentAudienceSql('c',commentProjectKeys('m.project_id'))}
       ORDER BY c.created_at,c.id`,
      [...visible.values, ids, actor.id],
    );
    const names = await issueMentionNames(client, this.access, actor, rows.map(row => mentionText(row)));
    const reactions = await commentReactions(client, rows.map(row => row.id), actor.id);
    return rows.map(row => toComment(row, names, reactions.get(row.id)));
  }

  async notificationComments(actor: Actor, comments: {id:string; issueId:string}[], client:IssueConnection = this.db.pool,includeDeleted=false) {
    if (!comments.length) return [];
    const visible = visibleIssues(this.access, actor,includeDeleted);
    const requested = '$' + (visible.values.length + 1);
    const person = '$' + (visible.values.length + 2);
    const {rows} = await client.query<CommentRow>(
      `WITH visible AS NOT MATERIALIZED (${visible.sql}),
        requested AS MATERIALIZED (SELECT * FROM jsonb_to_recordset(${requested}::jsonb) r(id uuid,"issueId" uuid)),
        ${commentAudienceCte(person,'SELECT DISTINCT i.project_id FROM visible i JOIN requested r ON r."issueId"=i.id')}
      ${commentRows('ANY(ARRAY(SELECT DISTINCT "issueId" FROM requested))',commentProjectKeys('i.project_id'),'visible',includeDeleted)}
      AND EXISTS (SELECT 1 FROM requested r WHERE r.id=c.id AND r."issueId"=c.issue_id)`,
      [...visible.values, JSON.stringify(comments),actor.id]);
    const names = await issueMentionNames(client, this.access, actor, rows.map((row) => mentionText(row)));
    return rows.map(row => toComment(row,names));
  }

  async notificationHistory(actor: Actor, changes: {issueId:string; writerXid:string; actorId:string; fields:string[]}[],
    client: IssueConnection = this.db.pool) {
    if (!changes.length) return [];
    const visible = visibleIssues(this.access, actor, true);
    const projects = this.access.accessibleProjects(actor, 'project.view', 'read');
    const references = projects.sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (visible.values.length + Number(index)));
    const values: unknown[] = [...visible.values, ...projects.values, JSON.stringify(changes)];
    const requested = '$' + values.length;
    const readableSnapshot = this.access.issueSnapshotVisibility(actor, value => '$' + values.push(value));
    const person = '$' + values.push(actor.id);
    const filter = issueExtensionHistoryFilter(this.access, actor, values) + (worklogActivity?.history('$' + values.push(actor.id)) ?? '');
    const {rows} = await client.query<HistoryRow & {writerXid:string; fieldKind:string|null}>(
      `WITH visible AS NOT MATERIALIZED (${visible.sql}), customfield_reference_projects AS MATERIALIZED (${references}),
      requested AS MATERIALIZED (
        SELECT DISTINCT r."issueId",r."writerXid"::xid8 AS xid,r."actorId",field
        FROM jsonb_to_recordset(${requested}::jsonb) r("issueId" uuid,"writerXid" text,"actorId" uuid,fields text[])
        CROSS JOIN LATERAL unnest(r.fields) field
      ), ${commentAudienceCte(person,'SELECT DISTINCT i.project_id FROM visible i JOIN requested r ON r."issueId"=i.id')}, rendered AS (
        ${historyRows('ANY(ARRAY(SELECT DISTINCT "issueId" FROM requested))', readableSnapshot,commentProjectKeys('i.project_id'),true,false,localeSql(actor.language))}${filter}
        AND EXISTS (SELECT 1 FROM requested r WHERE r."issueId"=h.issue_id AND r.xid=h.writer_xid
          AND r.field=h.field AND r."actorId"=h.actor_id)
      )
      SELECT rendered.*,h.writer_xid::text AS "writerXid",d.kind AS "fieldKind" FROM rendered
      JOIN issue_history h ON h.id=rendered.id JOIN issues i ON i.id=h.issue_id
      LEFT JOIN customfield_definitions d ON d.id=CASE WHEN h.field ~
        '^customFields[.][0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN substr(h.field,14)::uuid END
        AND customfield_visible(d,i.project_id,i.type_id)
      WHERE h.field NOT LIKE 'customFields.%' OR d.id IS NOT NULL
      ORDER BY h.created_at,h.id`, values);
    const byIssue = new Map<string, typeof rows>();
    for (const row of rows) {
      const group = byIssue.get(row.issueId) ?? [];
      group.push(row);
      byIssue.set(row.issueId,group);
    }
    const result = [];
    for (const [issueId, group] of byIssue) {
      const displays = await historyDisplays(group,issueId,actor,client);
      for (const row of group) result.push({
        ...toHistory(row,displays.get(row),actor.language),
        before:row.field === 'description' ? descriptionHistoryText(row.before) : row.before,
        after:row.field === 'description' ? descriptionHistoryText(row.after) : row.after,
        writerXid:row.writerXid, fieldKind:row.fieldKind,
      });
    }
    return result;
  }

  visibilityOptions(actor:Actor,projectId:string) {
    return commentVisibilityOptions(this.db.pool,actor,projectId);
  }

  async commentDocuments(actor: Actor, key: string, limit: number, client: IssueConnection) {
    const {result} = await this.pageFor<CommentRow>(actor, key, 'comments', {limit}, client);
    return {...result, items: result.items.map(row => ({id:row.id,document:commentText(row).document}))};
  }

  async canReadCommentDocuments(actor: Actor, issueId: string, ids: string[], client: IssueConnection) {
    const scope=visibleIssues(this.access,actor,true);
    const values=[...scope.values,issueId,ids,actor.id];
    const id='$'+(scope.values.length+1);
    const comments='$'+(scope.values.length+2);
    const person='$'+values.length;
    const {rows:[row]}=await client.query<{count:number}>(`
      WITH target_issue AS MATERIALIZED (
        SELECT i.id,i.project_id FROM (${scope.sql}) i WHERE i.id=${id} AND i.deleted_at IS NULL
      ), ${commentAudienceCte(person,'SELECT project_id FROM target_issue')}
      SELECT count(*)::int AS count FROM issue_comments c JOIN target_issue i ON i.id=c.issue_id
      WHERE c.id=ANY(${comments}::uuid[]) AND ${commentAudienceSql('c','(SELECT keys FROM comment_audience)')}`,values);
    return row?.count===ids.length;
  }

  async comments(actor: Actor, key: string | ThreadIssue, query: unknown,
    includeTotalOrOptions: boolean | CommentPageOptions = false, client?: IssueConnection):
    Promise<Page<IssueComment & {source?:string;redactedAt?:string;withheld?:boolean}> & {total?: number}> {
    const options = typeof includeTotalOrOptions === 'boolean' ? {connection:client} : includeTotalOrOptions;
    client = options.connection;
    const includeTotal = includeTotalOrOptions === true || options.count === true;
    const page = {...parse(issueCommentPageSchema, query), ...(includeTotal && {count: true})};
    const {result} = await this.pageFor<CommentRow>(actor, key, 'comments', page, client, options);
    const mentions = result.items.map(row => mentionText(row));
    const ids = result.items.map(row => row.id);
    const [names,reactions] = client
      ? [await issueMentionNames(client,this.access,actor,mentions), await commentReactions(client,ids,actor.id)]
      : await Promise.all([issueMentionNames(this.db.pool,this.access,actor,mentions), commentReactions(this.db.pool,ids,actor.id)]);
    return {...result,items:result.items.map(row => ({...toComment(row,names,reactions.get(row.id)),
      ...(row.source && {source:row.source}), ...(row.redactedAt && {redactedAt:row.redactedAt,...row.withheld && {withheld:true}}),
    }))};
  }

  async exportComments(actor: Actor, ids: string[], client: IssueConnection) {
    const visible = visibleIssues(this.access, actor, true);
    const issueIds = '$' + (visible.values.length + 1);
    const person = '$' + (visible.values.length + 2);
    const {rows} = await client.query<CommentRow>(
      `WITH visible AS NOT MATERIALIZED (${visible.sql}),
        ${commentAudienceCte(person, `SELECT DISTINCT i.project_id FROM visible i WHERE i.id=ANY(${issueIds}::uuid[])`)}
       ${commentRows('ANY(' + issueIds + '::uuid[])', commentProjectKeys('i.project_id'))} ORDER BY "issueId","createdAt",id`,
      [...visible.values, ids, actor.id],
    );
    const names = await issueMentionNames(client, this.access, actor, rows.map(row => mentionText(row)));
    return rows.map(row => toComment(row, names));
  }

  async history(actor: Actor, key: string | ThreadIssue, query: unknown, ascending = false): Promise<Page<IssueHistory>> {
    const {issueId, result: page} = await this.pageFor<HistoryRow>(actor, key, 'history',
      {...parse(pageSchema, query), order: ascending ? 'oldest' : 'newest'});
    const displays = await historyDisplays(page.items, issueId, actor, this.db.pool);
    return { ...page, items: page.items.map((row) => toHistory(row, displays.get(row),actor.language)) };
  }

  async activity(actor: Actor, key: string | ThreadIssue, query: unknown): Promise<Page<IssueActivityItem>> {
    const { kind, ...options } = parse(issueActivityPageSchema, query);
    const {issue, issueId, result: page} = await this.pageFor<CommentRow | HistoryRow | WorklogActivityRow>(
      actor, key, kind, options, undefined, {includeInternal:true});
    const entries = page.items.filter((row): row is WorklogActivityRow => row.kind === 'worklog');
    const [names, displays, worklogs, reactions] = await Promise.all([
      issueMentionNames(this.db.pool, this.access, actor, page.items.flatMap((row) => row.kind === 'comment' ? [mentionText(row)] : [])),
      historyDisplays(page.items.filter((row): row is HistoryRow => row.kind === 'history'), issueId, actor, this.db.pool),
      entries.length ? worklogActivity?.present(entries, issue, actor, this.access, this.db.pool) : undefined,
      commentReactions(this.db.pool,page.items.flatMap(row => row.kind === 'comment' ? [row.id] : []),actor.id),
    ]);
    const byId = new Map(worklogs?.map(entry => [entry.id, entry]));
    return {
      ...page,
      items: page.items.map((row): IssueActivityItem => {
        const base = { id: row.id, createdAt: row.createdAt.toISOString() };
        if (row.kind === 'comment') return {...base, kind: 'comment', comment: toComment(row,names,reactions.get(row.id))};
        if (row.kind === 'worklog') return {...base, kind: 'worklog', worklog: byId.get(row.id)!};
        return {...base, kind: 'history', history: toHistory(row, displays.get(row),actor.language)};
      }),
    };
  }

  async addComment(actor: Actor, issue: IssueSelector, input: unknown, transaction?: Transaction, options?: RestOptions) {
    const {body,visibility} = parse(createIssueCommentSchema, input);
    const add = async (tx: Transaction) => {
      if (visibility && visibility.type !== 'public') await this.access.lockPermissionChanges(tx.client,'shared');
      const current = options ? await this.lockRestIssue(tx.client, actor, issue)
        : await this.issues.find(actor, issueSelector(issue), tx.client, true);
      return this.addCommentToIssue(tx, actor, {issueId: current.id, projectId: current.projectId}, body, visibility, options);
    };
    return transaction ? add(transaction) : this.db.transaction(add);
  }

  async addCommentToIssue(tx: Transaction, actor: Actor, {issueId, projectId}: {issueId: string; projectId: string}, body: IssueComment['body'] | IssueComment['bodyDocument'], visibility?:CommentVisibility, options?: RestOptions,
    peer?: {author?:ExternalAuthor;redactedAt?:string;withheld?:boolean;imported?:{authorId:string;empty:boolean}}, original?:{authorId?:string;createdAt?:string}) {
    const {client} = tx;
    await this.access.requireProject(actor, 'issue.comment', projectId, client, issueId, 'write');
    await requireLiveMutationToken(client,actor,projectId);
    const audience = await resolveCommentAudience(client,actor,projectId,visibility);
    if (original?.authorId && !await this.access.can(actor,'admin.users.manage',{},client,'write'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    await lockEditorRenderer(client, projectId, 'comment');
    const prepared = await prepareText(client, body, {
      renderer: await readEditorRenderer(client, projectId, 'comment'), issueId, requireText: !peer?.imported?.empty,
      people: ids => issueMentionRecipients(this.access,client,actor,{issueId,projectId},ids),
    });
    const {rows: [row]} = await client.query<CommentRow>(
      `WITH c AS (
        INSERT INTO issue_comments(issue_id,author_id,body,body_doc,body_plain,visibility_kind,visibility_target,visibility_project_id,
          external_author,redacted_at,redacted_source_at,redacted_body_version,redaction_withheld,created_at,source_empty)
        VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9::jsonb,
          CASE WHEN $10::timestamptz IS NOT NULL THEN clock_timestamp() END,$10,
          CASE WHEN $10::timestamptz IS NOT NULL THEN 1 END,$11,coalesce($12,clock_timestamp()),$13) RETURNING *
      ) SELECT ${commentColumns} FROM c JOIN users u ON u.id=c.author_id`,
      [issueId,peer?.imported?.authorId ?? original?.authorId ?? actor.id,prepared.text,prepared.doc && JSON.stringify(prepared.doc),Boolean(prepared.plain),
        audience.visibilityKind,audience.visibilityTarget,audience.visibilityProjectId,
        peer?.author ? JSON.stringify(peer.author) : null,peer?.redactedAt ?? null,peer?.withheld ?? false,original?.createdAt,peer?.imported?.empty ?? false],
    );
    const comment = await this.presentComment(row!, client, actor);
    if (options?.properties) await putActivityProperties(client, 'issue_comments', comment.id, options.properties);
    await snapshotCommentActivity(client,issueId,comment.id,'created',audience);
    if (audience.visibilityKind === 'public') await addIssueWatchers(client, issueId, [actor.id]);
    const mentions=await issueMentionEvent(prepared.doc ?? prepared.text, '', {actor, client, access: this.access}, prepared.mentionIds);
    tx.publish({type: 'issue.commented', payload: {
      projectId, issueId, actorId: actor.id, commentId: comment.id, ...commentEventAccess(audience),
      ...mentions,
    }});
    if (mentions.mentionIds.length)
      await invokeIssueCollaboration(this.db,tx,actor,{projectId,issueId},{
        kind:'mention',accountIds:mentions.mentionIds,commentId:comment.id,
        text:prepared.doc ? documentToText(prepared.doc) : prepared.text,public:audience.visibilityKind==='public',
      });
    return comment;
  }

  private async lockRestIssue(client: Transaction['client'], actor: Actor, selector: IssueSelector) {
    await this.access.lockPermissionChanges(client,'shared');
    const before = await this.issues.find(actor,issueSelector(selector),client);
    if (typeof selector !== 'string' && selector.projectId !== undefined && before.projectId !== selector.projectId)
      throw missingIssue();
    await this.access.lockProjectArchive(client,before.projectId);
    const issue = await this.issues.find(actor,{id:before.id},client,true);
    if (issue.projectId !== before.projectId)
      throw new ApiError(409,'ISSUE_CHANGED','The work item changed while updating the comment');
    return issue;
  }

  async addCommentsForImport(tx:Transaction,actor:Actor,projectId:string,
    comments:readonly {issueId:string;body:string;authorId?:string;createdAt?:string}[]) {
    if (!comments.length) return;
    const {client} = tx;
    const issueIds = [...new Set(comments.map(comment => comment.issueId))];
    if ((await this.access.can(actor,'issue.comment',{projectId,issueIds},client)).size !== issueIds.length)
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    if (comments.some(comment => comment.authorId) && !await this.access.can(actor,'admin.users.manage',{},client,'write'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    await lockEditorRenderer(client,projectId,'comment');
    const renderer = await readEditorRenderer(client,projectId,'comment');
    const values = [];
    for (const {issueId,body,authorId,createdAt} of comments) {
      const prepared = await prepareText(client,body,{
        renderer,issueId,requireText:true,
        people:ids => issueMentionRecipients(this.access,client,actor,{issueId,projectId},ids),
      });
      values.push({issueId,authorId:authorId ?? actor.id,createdAt,body:prepared.text,plain:Boolean(prepared.plain),document:prepared.doc});
    }
    // Imported issues already watch their reporter. The job publishes its completion event once.
    await client.query(
      `INSERT INTO issue_comments(issue_id,author_id,body,body_doc,body_plain,created_at)
       SELECT "issueId","authorId",body,document,plain,coalesce("createdAt",clock_timestamp())
       FROM jsonb_to_recordset($1::jsonb) AS item("issueId" uuid,"authorId" uuid,body text,
         document jsonb,plain boolean,"createdAt" timestamptz)`,[JSON.stringify(values)],
    );
  }

  private async lockComment(tx:Transaction,actor:Actor,key:IssueSelector,commentId:string,action?:'comment.pin'|'comment.react',rest = false, includeInternal = !rest && !action) {
    const { client } = tx;
    const issue = rest ? await this.lockRestIssue(client,actor,key) : await this.issues.find(actor, issueSelector(key), client, true);
    const { id: issueId, projectId } = issue;
    const row = await this.readComment(client, actor, issue, commentId, true, includeInternal);
    await this.access.requireProject(
      actor, action ?? (row.person.id === actor.id ? 'comment.edit.own' : 'comment.edit.any'), projectId, client, issueId,
      action ? 'action' : 'write',
    );
    await requireLiveMutationToken(client,actor,projectId);
    return {issueId,projectId,row:row.visibilityKind === 'public' ? row : {...row,visibilityProjectId:projectId}};
  }

  editComment(actor: Actor, key: IssueSelector, commentId: string, input: unknown) {
    const {body,version,visibility} = parse(updateIssueCommentSchema, input);
    return this.changeComment(actor, key, commentId, body, version, visibility);
  }

  // Jira REST omits the version and replaces the visibility only when the request names it.
  editRestComment(actor: Actor, key: IssueSelector, commentId: string, body: IssueComment['body'] | IssueComment['bodyDocument'],
    visibility: CommentVisibility | undefined, options: RestOptions, version?: number) {
    return this.changeComment(actor, key, commentId, body, version, visibility, options);
  }

  private changeComment(actor: Actor, key: IssueSelector, commentId: string, body: IssueComment['body'] | IssueComment['bodyDocument'],
    version?: number, visibility?: CommentVisibility, options?: RestOptions) {
    return this.db.transaction(async (tx) => {
      await this.access.lockPermissionChanges(tx.client,'shared');
      const { issueId, projectId, row } = await this.lockComment(tx, actor, key, commentId, undefined, Boolean(options));
      if (version !== undefined && row.version !== version)
        throw new ApiError(409, 'CONFLICT', 'The comment has changed since you started editing. Reload it and review both versions before saving.');
      const previous = storedText(row.body, row.bodyDoc, row.uncheckedMentions, row.bodyPlain);
      await lockEditorRenderer(tx.client, projectId, 'comment');
      const prepared = await prepareText(tx.client, body, {
        renderer: await readEditorRenderer(tx.client, projectId, 'comment'), issueId, requireText: true, previous,
        people: ids => issueMentionRecipients(this.access,tx.client,actor,{issueId,projectId},ids),
      });
      if (row.person.internal && internalCommentSource) {
        if (sameText(prepared,previous)) return this.presentComment(row,tx.client,actor);
        const {rows:[edited]} = await tx.client.query<{editedAt:Date;version:number}>(`UPDATE ${internalCommentSource.table}
          SET body=$2,body_doc=$3::jsonb,body_plain=$4,edited_at=clock_timestamp(),body_version=body_version+1
          WHERE id=$1 RETURNING edited_at AS "editedAt",body_version AS version`,
        [commentId,prepared.text,prepared.doc && JSON.stringify(prepared.doc),Boolean(prepared.plain)]);
        return this.presentComment({...row,body:prepared.text,bodyDoc:prepared.doc,bodyPlain:Boolean(prepared.plain),...edited!},
          tx.client,actor);
      }
      const oldVisibility = presentCommentVisibility(row);
      const changesVisibility = visibility !== undefined && (oldVisibility.type !== visibility.type ||
        ('id' in oldVisibility ? oldVisibility.id : undefined) !== ('id' in visibility ? visibility.id.toLowerCase() : undefined));
      const audience = changesVisibility ? await resolveCommentAudience(tx.client,actor,projectId,visibility) : row;
      const changesText = !sameText(prepared, previous);
      if (options?.properties) await putActivityProperties(tx.client, 'issue_comments', commentId, options.properties);
      if (!changesText && !changesVisibility) return this.presentComment(row, tx.client, actor);
      await recordIssueChanges(tx,{id:issueId,projectId},actor.id,[
        ...(changesText ? [{field:'commentBody.' + commentId,...historyText(previous,prepared)}] : []),
        ...(changesVisibility ? [{field:'commentVisibility.' + commentId,before:oldVisibility,after:presentCommentVisibility(audience)}] : []),
      ],undefined,changesVisibility ? audience : undefined);
      const { rows: [edited] } = await tx.client.query<{ editedAt: Date; version: number; editor: IssuePerson }>(
        `WITH changed AS (
          UPDATE issue_comments SET body=$2,body_doc=$3::jsonb,body_plain=$4,editor_id=$5,edited_at=clock_timestamp(),body_version=body_version+1,
            visibility_kind=$6,visibility_target=$7,visibility_project_id=$8 WHERE id=$1
          RETURNING id,issue_id,edited_at,body_version
        ), activity AS (
          INSERT INTO query_comment_activity(comment_id,kind,issue_id,actor_id,created_at)
            SELECT id,'edited',issue_id,$5,edited_at FROM changed
          ON CONFLICT (comment_id,kind) DO UPDATE SET actor_id=excluded.actor_id,created_at=excluded.created_at
        ) SELECT edited_at AS "editedAt",body_version AS version,
          (SELECT jsonb_build_object('id',u.id,'name',u.name) FROM users u WHERE u.id=$5) AS editor FROM changed`,
        [commentId, prepared.text, prepared.doc && JSON.stringify(prepared.doc), Boolean(prepared.plain), actor.id,
          audience.visibilityKind,audience.visibilityTarget,audience.visibilityProjectId],
      );
      await snapshotCommentActivity(tx.client,issueId,commentId,'edited',row,changesVisibility ? audience : undefined);
      const mentions=await issueMentionEvent(prepared.doc ?? prepared.text, row.bodyDoc ?? row.body,
        {actor, client: tx.client, access: this.access}, prepared.mentionIds);
      tx.publish({ type: 'issue.comment.edited', payload: {
        projectId, issueId, actorId: actor.id, commentId, ...commentEventAccess(row),
        ...(changesVisibility && {visibilityChanged:true,commentNextAccess:commentEventAccess(audience).commentAccess}),
        ...mentions,
      } });
      if (mentions.mentionIds.length)
        await invokeIssueCollaboration(this.db,tx,actor,{projectId,issueId},{
          kind:'mention',accountIds:mentions.mentionIds,commentId,
          text:prepared.doc ? documentToText(prepared.doc) : prepared.text,public:audience.visibilityKind==='public',
        });
      const comment = await this.presentComment({ ...row, audienceGroupMissing:false, ...audience, body: prepared.text, bodyDoc: prepared.doc, bodyPlain: Boolean(prepared.plain), ...edited! }, tx.client, actor);
      return prepared.lostNodes ? {...comment, lostNodes: prepared.lostNodes} : comment;
    });
  }

  async removeComment(actor: Actor, key: IssueSelector, commentId: string, rest = false, version?: number) {
    return this.db.transaction(async (tx) => {
      await this.access.lockPermissionChanges(tx.client,'shared');
      const { issueId, projectId,row } = await this.lockComment(tx, actor, key, commentId, undefined, rest);
      if (version !== undefined && row.version !== version)
        throw new ApiError(409,'CONFLICT','The comment changed since it was read');
      if (row.person.internal && internalCommentSource) {
        await tx.client.query(`DELETE FROM ${internalCommentSource.table} WHERE id=$1`,[commentId]);
        return;
      }
      await this.deletePublicComment(tx,actor,issueId,projectId,commentId,row);
    });
  }

  async setCommentPin(actor:Actor,key:string,commentId:string,pinned:boolean) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'shared');
      const {issueId,projectId,row} = await this.lockComment(tx,actor,key,commentId,'comment.pin');
      await this.access.requireProject(actor,'issue.edit',projectId,client,issueId,'write');
      const wasPinned = row.pinnedAt !== null;
      if (wasPinned === pinned) return this.presentComment(row,client,actor);
      const {rows:[change]} = await client.query<{pinnedAt:Date|null}>(`UPDATE issue_comments
        SET pinned_at=CASE WHEN $2 THEN clock_timestamp() END WHERE id=$1 RETURNING pinned_at AS "pinnedAt"`,[commentId,pinned]);
      await recordIssueChanges(tx,{id:issueId,projectId},actor.id,[{field:'commentPin.'+commentId,before:wasPinned,after:pinned}]);
      tx.publish({type:'comment.pin.changed',payload:{projectId,issueId,commentId,actorId:actor.id,pinned,...commentEventAccess(row)}});
      return this.presentComment({...row,pinnedAt:change!.pinnedAt},client,actor);
    });
  }

  async setCommentReaction(actor:Actor,key:string,commentId:string,reaction:IssueComment['reactions'][number]['reaction'],reacted:boolean) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'shared');
      const {issueId,projectId,row} = await this.lockComment(tx,actor,key,commentId,'comment.react');
      const changed = reacted ? await addCommentReaction(client,commentId,actor.id,reaction)
        : (await client.query('DELETE FROM issue_comment_reactions WHERE comment_id=$1 AND user_id=$2 AND reaction=$3',
            [commentId,actor.id,reaction])).rowCount;
      if (changed)
        tx.publish({type:'comment.reaction.changed',payload:{projectId,issueId,commentId,actorId:actor.id,reaction,reacted,...commentEventAccess(row)}});
      return this.presentComment(row,client,actor);
    });
  }

  private async lockPeerComment(tx:Transaction,actor:Actor,key:string,commentId:string) {
    await this.access.lockPermissionChanges(tx.client,'shared');
    const target = await this.lockComment(tx,actor,key,commentId,undefined,false,false);
    if (target.row.visibilityKind !== 'public') throw missingComment();
    return target;
  }

  async withdrawImportedComment(tx:Transaction,actor:Actor,projectId:string,issueId:string,id:string) {
    await this.access.requireProject(actor,'peer-sync.manage',projectId,tx.client);
    const row=await lockWithdrawnCommentAudience(tx,projectId,issueId,id);
    if (row) await this.deletePublicComment(tx,actor,issueId,projectId,id,row,true);
    return Boolean(row);
  }

  async removePeerComment(tx:Transaction,actor:Actor,key:string,commentId:string,version:number) {
    const {issueId,projectId,row}=await this.lockPeerComment(tx,actor,key,commentId);
    if (row.version!==version) throw new ApiError(409,'CONFLICT','The comment changed before the withdrawal was applied');
    await this.deletePublicComment(tx,actor,issueId,projectId,commentId,row,true);
  }

  private async deletePublicComment(tx:Transaction,actor:Actor,issueId:string,projectId:string,commentId:string,row:CommentAudience,moderated=false) {
    if (moderated) {
      await this.rememberWithdrawnComment(tx,issueId,commentId);
      await this.purgeCommentBodyHistory(tx,issueId,commentId);
    }
    await snapshotCommentActivity(tx.client,issueId,commentId,'deleted',row);
    // Preserve the original contributor even if the worker has yet to reach this row.
    await tx.client.query(`WITH removed AS (DELETE FROM issue_comments WHERE id=$1 RETURNING id,issue_id,author_id,created_at)
      INSERT INTO query_comment_activity(comment_id,kind,issue_id,actor_id,created_at,moderated_public_withdrawal)
        SELECT id,'created',issue_id,author_id,created_at,false FROM removed
        UNION ALL SELECT id,'deleted',issue_id,$2::uuid,clock_timestamp(),$3::boolean FROM removed
        ON CONFLICT (comment_id,kind) DO NOTHING`, [commentId, actor.id,moderated]);
    tx.publish({ type: 'issue.comment.deleted', payload: { projectId, issueId, commentId, actorId: actor.id,...commentEventAccess(row) } });
  }

  async rememberWithdrawnComment(tx:Transaction,issueId:string,commentId:string) {
    await recordWithdrawnComment(tx,issueId,await captureWithdrawnComment(this.db,tx,issueId,commentId));
  }

  purgeCommentBodyHistory(tx:Transaction,issueId:string,commentId:string) {
    return tx.client.query('DELETE FROM issue_history WHERE issue_id=$1 AND field=$2',[issueId,'commentBody.'+commentId]);
  }

  async redactCommentFromPeer(tx:Transaction,actor:Actor,key:string,commentId:string,data:{body:string;version:number;redactedAt:string;withheld?:boolean}) {
    const {issueId,projectId,row}=await this.lockPeerComment(tx,actor,key,commentId);
    if (row.version!==data.version)
      throw new ApiError(409,'CONFLICT','The comment changed before the redaction was applied');
    await this.redactPublicComment(tx,{id:issueId,projectId},commentId,actor.id,data.body,data.redactedAt,data.withheld);
  }

  async redactPublicComment(tx:Transaction,issue:{id:string;projectId:string},commentId:string,actorId:string|null,
    body:string,redactedAt?:string,withheld=false) {
    const withdrawn=await captureWithdrawnComment(this.db,tx,issue.id,commentId);
    const {rows:[edited]}=await tx.client.query<{actor_id:string}>(`
      WITH changed AS (
        UPDATE issue_comments SET body=$3,body_doc=NULL,body_plain=true,edited_at=clock_timestamp(),
          redacted_at=clock_timestamp(),redacted_source_at=$5,body_version=body_version+1,redacted_body_version=body_version+1,redaction_withheld=$6
        WHERE issue_id=$1 AND id=$2 AND ($5::timestamptz IS NULL
          OR coalesce(redacted_source_at,redacted_at) IS NULL OR coalesce(redacted_source_at,redacted_at)<$5
          OR (coalesce(redacted_source_at,redacted_at)=$5 AND redaction_withheld AND NOT $6))
        RETURNING edited_at,coalesce($4::uuid,author_id) AS actor_id
      )
      INSERT INTO query_comment_activity(comment_id,kind,issue_id,actor_id,created_at)
      SELECT $2,'edited',$1,actor_id,edited_at FROM changed
      ON CONFLICT(comment_id,kind) DO UPDATE SET actor_id=excluded.actor_id,created_at=excluded.created_at
      RETURNING actor_id`,[issue.id,commentId,body,actorId,redactedAt??null,withheld]);
    if (!edited) return false;
    await recordWithdrawnComment(tx,issue.id,withdrawn);
    await this.purgeCommentBodyHistory(tx,issue.id,commentId);
    tx.publish({type:'issue.comment.edited',payload:{projectId:issue.projectId,issueId:issue.id,commentId,actorId:edited.actor_id}});
    return true;
  }

  private async watchState(actor: Actor, issueId: string, client: IssueConnection) {
    const visible = visibleIssues(this.access, actor);
    const { rows: [state] } = await client.query<IssueWatchState>(
      `SELECT coalesce(i.watchers_count, (SELECT count(*)::int FROM issue_watchers w WHERE w.issue_id=i.id)) - (
         SELECT count(*)::int FROM sso_signup_pending pending
         JOIN issue_watchers w ON w.user_id=pending.user_id AND w.issue_id=i.id
       ) AS count, EXISTS (
         SELECT 1 FROM issue_watchers w WHERE w.issue_id=i.id AND w.user_id=$${visible.values.length + 2}
       ) AS watching
       FROM (${visible.sql}) i WHERE i.id=$${visible.values.length + 1}`,
      [...visible.values, issueId, actor.id],
    );
    if (!state) throw missingIssue();
    return state;
  }

  async watchers(actor: Actor, key: IssueSelector) {
    const issue = await this.issues.find(actor, issueSelector(key));
    return this.watchState(actor, issue.id, this.db.pool);
  }

  async watcherMembers(actor: Actor, key: IssueSelector, query: unknown) {
    const page = parse(pageSchema, query);
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const issue = await this.issues.find(actor, issueSelector(key), client);
      const scope = {issueId: issue.id, projectId: issue.projectId};
      await this.access.requireProject(actor, 'issue-extras.watchers.view', issue.projectId, client, issue.id, 'read');
      const people = await this.access.issuePeople(scope, client);
      return queryPage<IssuePerson>(this.db, {
        sql: `SELECT p.id,p.name FROM (${people.sql}) p
          JOIN issue_watchers w ON w.user_id=p.id AND w.issue_id=$${people.values.length + 1}`,
        values: [...people.values, issue.id],
      }, page, byName, client);
    });
  }

  setWatching(actor: Actor, key: WatchTarget, watching: boolean, watcher?: string, expectedProjectId?: string) {
    return this.db.transaction(async tx => {
      const issue = await this.lockWatchTarget(tx,actor,key,watcher !== undefined);
      if (expectedProjectId && expectedProjectId !== issue.projectId) throw missingIssue();
      if (expectedProjectId && watcher === undefined) await requireLiveMutationToken(tx.client,actor,issue.projectId);
      const target = watcher ?? actor.id;
      if (watching && watcher !== undefined) await this.requireWatcherRecipients(tx,issue,[target]);
      await this.writeWatchers(tx,issue,watching ? [target] : [],watching ? [] : [target]);
      return this.watchState(actor,issue.id,tx.client);
    });
  }

  async managedWatchers(tx: Transaction, actor: Actor, target: WatchTarget) {
    const {id} = await this.lockWatchTarget(tx,actor,target,true);
    const {rows} = await tx.client.query<{user_id:string}>(
      'SELECT user_id FROM issue_watchers WHERE issue_id=$1 ORDER BY user_id',[id]);
    return rows.map(row => row.user_id);
  }

  async changeWatchers(tx: Transaction, actor: Actor, target: WatchTarget, change: BulkCollectionChange) {
    const issue = await this.lockWatchTarget(tx,actor,target,true);
    const {rows} = await tx.client.query<{user_id:string}>('SELECT user_id FROM issue_watchers WHERE issue_id=$1',[issue.id]);
    const before = rows.map(row => row.user_id);
    const requested = new Set(change.mode === 'clear' ? [] : change.values);
    const removed = change.mode === 'add' ? [] : before.filter(id =>
      change.mode === 'remove' ? requested.has(id) : !requested.has(id),
    );
    const added = change.mode === 'add' || change.mode === 'replace' ? change.values.filter(id => !before.includes(id)) : [];
    await this.requireWatcherRecipients(tx,issue,added);
    if (await this.writeWatchers(tx,issue,added,removed)) {
      const {rows:[count]} = await tx.client.query<{n:number}>(
        'SELECT count(*)::int AS n FROM issue_watchers WHERE issue_id=$1',[issue.id],
      );
      await recordIssueChanges(tx,issue,actor.id,[{field:'watchers',before:before.length,after:count!.n}]);
    }
  }

  private async lockWatchTarget(tx: Transaction, actor: Actor, key: WatchTarget, managed: boolean) {
    const {client} = tx;
    const selector = typeof key === 'string' ? {key} : key;
    if (managed) await this.access.lockPermissionChanges(client,'shared');
    const {id,projectId} = await this.issues.find(actor,selector,client,true);
    if ('projectId' in selector && projectId !== selector.projectId) throw missingIssue();
    const action = managed ? 'issue-extras.watchers.manage' : 'issue.view';
    await this.access.requireProject(actor,action,projectId,client,id,'write');
    if (managed) await requireLiveMutationToken(client,actor,projectId);
    return {id,projectId};
  }

  private async requireWatcherRecipients(
    tx: Transaction, {id:issueId,projectId}: Pick<IssueSummary,'id'|'projectId'>, recipients: readonly string[],
  ) {
    const allowed = await this.access.readersOfIssue({issueId,projectId},recipients,tx.client);
    if (allowed.length !== recipients.length) throw new ApiError(404,'NOT_FOUND','Watcher not found');
  }

  private async writeWatchers(
    tx: Transaction, {id:issueId,projectId}: Pick<IssueSummary,'id'|'projectId'>,
    added: readonly string[], removed: readonly string[],
  ) {
    const inserted = await addIssueWatchers(tx.client,issueId,added,true);
    const deleted = removed.length && (await tx.client.query(
      'DELETE FROM issue_watchers WHERE issue_id=$1 AND user_id=ANY($2::uuid[])',[issueId,removed],
    )).rowCount;
    if (inserted || deleted) tx.publish({type:'issue.watch.changed',payload:{projectId,issueId}});
    return inserted || Boolean(deleted);
  }
}
