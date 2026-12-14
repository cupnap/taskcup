import {Inject, Injectable} from '@nestjs/common';
import {canonicalJson, documentToText, worklogSchema, type Actor, type CreateWorklog, type ExternalAuthor, type IssueSummary, type RichDocument, type UpdateWorklog, type Worklog, type WorklogAdjustment} from '@taskcup/shared';
import type {z} from 'zod';
import {AccessService, ApiError, Database, visibleIssues, type Transaction} from '../../core';
import {activityVisible, parseRestVisibility, type restVisibilityInput} from '../../core/activity-audience';
import {putActivityProperties, type activityPropertiesInput} from '../../core/activity-properties';
import {requireLiveMutationToken} from '../../core/token-admission';
import {queryPage} from '../../core/pagination';
import {IssueReader, type IssueConnection} from '../issues';
import {adjustEstimate} from './estimates';
import {enabledWorklogSettings, parseWorklogDuration} from './settings';
import {visibilityFromRestriction, worklogRestriction, worklogVisibilityChoices} from './visibility';

type Selector = {key: string} | {id: string};
type RestOptions = {
  visibility?: z.infer<typeof restVisibilityInput> | null;
  properties?: z.infer<typeof activityPropertiesInput>;
  document?: RichDocument | null;
};
type EntryRow = {
  id: string; issueId: string; seconds: number; startedAt: Date; comment: string;
  externalAuthor:ExternalAuthor|null; source?:string|null;
  author: Worklog['author']; editor: Worklog['editor'] | null; commentDocument: RichDocument | null; restriction: string | null; createdAt: Date; updatedAt: Date;
};

const columns = `w.id,w.issue_id AS "issueId",w.seconds,w.started_at AS "startedAt",w.comment,
  jsonb_build_object('id',u.id,'name',u.name) AS author,w.external_author AS "externalAuthor",w.restriction,
  w.created_at AS "createdAt",w.updated_at AS "updatedAt",w.comment_doc AS "commentDocument",
  (SELECT jsonb_build_object('id',e.id,'name',e.name) FROM users e WHERE e.id=w.editor_id) AS editor`;
const byStarted = {keys: [{column: 'startedAt', direction: 'desc'}], id: {column: 'id', direction: 'desc'}} as const;
const byCreated = {keys:[{column:'createdAt'}],id:{column:'id'}} as const;
const noMutationRights = () => ({canEdit:false,canDelete:false});
const missing = () => new ApiError(404, 'NOT_FOUND', 'Worklog not found');

function source(access: AccessService, issue: IssueSummary, actor: Actor, publicOrigin?:string) {
  const visible = visibleIssues(access, actor);
  const issueId = '$' + (visible.values.length + 1);
  const values: unknown[] = [...visible.values, issue.id, issue.projectId];
  const projectId = '$' + values.length;
  const audience = publicOrigin ? 'w.restriction IS NULL'
    : activityVisible('w.restriction', '(SELECT permission_subjects($' + values.push(actor.id) + ',' + projectId + ',false))');
  return {
    sql: `SELECT ${columns}${publicOrigin?`,(${publicOrigin}) AS source`:''} FROM worklog_entries w JOIN users u ON u.id=w.author_id
          JOIN (${visible.sql}) i ON i.id=w.issue_id
          WHERE w.issue_id=${issueId} AND i.project_id=${projectId}
            AND ${audience}`,
    values,
    cursorContext:'worklog-entries:' + issue.id + (publicOrigin ? ':public-peer' : ''),
  };
}

function present(row: EntryRow, rights: {canEdit: boolean; canDelete: boolean}): Worklog & {source?:string} {
  const {restriction, startedAt, createdAt, updatedAt, editor, commentDocument, externalAuthor, source, ...rest} = row;
  return {
    ...rest, ...rights, ...(externalAuthor && {externalAuthor}), ...(source && {source}), ...(editor && {editor}), ...(commentDocument && {commentDocument}), visibility: visibilityFromRestriction(restriction),
    startedAt: startedAt.toISOString(), createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(),
  };
}

@Injectable()
export class Worklogs {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(IssueReader) private readonly issues: IssueReader,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private async rights(actor: Actor, issue: IssueSummary, client: IssueConnection) {
    const scope = {issueId: issue.id, projectId: issue.projectId};
    const editAny = await this.access.can(actor, 'worklog.edit.any', scope, client, 'write');
    const deleteAny = await this.access.can(actor, 'worklog.delete.any', scope, client, 'write');
    const editOwn = editAny || await this.access.can(actor, 'worklog.edit.own', scope, client, 'write');
    const deleteOwn = deleteAny || await this.access.can(actor, 'worklog.delete.own', scope, client, 'write');
    return (row: EntryRow) => ({
      canEdit: row.author.id === actor.id ? editOwn : editAny,
      canDelete: row.author.id === actor.id ? deleteOwn : deleteAny,
    });
  }

  async list(actor: Actor, selector: Selector, page: {limit: number; cursor?: string; count?: boolean}, order:'started'|'created' = 'started',
    range?: {after?:number; before?:number}, peer?: {connection:IssueConnection; publicOrigin:string},
  ) {
    const connection = peer?.connection ?? this.db.pool;
    const issue = await this.issues.find(actor, selector, connection);
    const select = source(this.access, issue, actor, peer?.publicOrigin);
    if (range?.after !== undefined) select.sql += ' AND w.started_at>=to_timestamp($' + select.values.push(range.after / 1000) + ')';
    if (range?.before !== undefined) select.sql += ' AND w.started_at<=to_timestamp($' + select.values.push(range.before / 1000) + ')';
    if (range) select.cursorContext += ':' + JSON.stringify(range);
    const {items, ...pageInfo} = await queryPage<EntryRow>(this.db, select, page, order === 'created' ? byCreated : byStarted,connection);
    const rights = order === 'created' ? noMutationRights : await this.rights(actor,issue,connection);
    return {...pageInfo,items:items.map(row => present(row,rights(row)))};
  }

  async entriesByIds(actor:Actor, ids:string[]) {
    const visible = visibleIssues(this.access,actor);
    const values:unknown[] = [...visible.values,ids,actor.id];
    const idsParam = '$' + (values.length-1);
    const actorParam = '$' + values.length;
    const {rows} = await this.db.pool.query<EntryRow>(
      `WITH requested AS MATERIALIZED (
          SELECT id,issue_id FROM worklog_entries WHERE id=ANY(${idsParam}::uuid[])
        ), matched AS MATERIALIZED (
          SELECT w.id,i.project_id FROM requested w JOIN (${visible.sql}) i ON i.id=w.issue_id
        ), audiences AS MATERIALIZED (
          SELECT project_id,permission_subjects(${actorParam},project_id,false) AS subjects
          FROM (SELECT DISTINCT project_id FROM matched) projects
        )
        SELECT ${columns} FROM matched m JOIN worklog_entries w ON w.id=m.id
        JOIN audiences a ON a.project_id=m.project_id JOIN users u ON u.id=w.author_id
        WHERE ${activityVisible('w.restriction','a.subjects')}
        ORDER BY w.created_at,w.id`,
      values,
    );
    return rows.map(row => present(row,noMutationRights()));
  }

  properties<T>(actor:Actor, selector:Selector, id:string, write:boolean, work:(client:Transaction['client']) => Promise<T>) {
    return this.db.transaction(async ({client}) => {
      if (!write) await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const issue = write ? await this.lockIssue(actor,selector,client) : await this.issues.find(actor,selector,client);
      const row = await this.findEntry(client,issue,actor,id);
      if (write) {
        await this.requireEditable(actor,issue,row,client);
        await requireLiveMutationToken(client,actor,issue.projectId);
      }
      return work(client);
    });
  }

  async detail(actor:Actor, selector:Selector, id:string, includeRights = true) {
    const issue = await this.issues.find(actor,selector);
    const row = await this.findEntry(this.db.pool,issue,actor,id);
    const rights = includeRights ? await this.rights(actor,issue,this.db.pool) : noMutationRights;
    return present(row,rights(row));
  }

  async visibilityChoices(actor: Actor, selector: Selector) {
    const issue = await this.issues.find(actor, selector);
    return worklogVisibilityChoices(this.db.pool, actor, issue.projectId);
  }

  private async findEntry(client: IssueConnection, issue: IssueSummary, actor: Actor, id: string) {
    const selection = source(this.access, issue, actor);
    const {rows: [row]} = await client.query<EntryRow>(selection.sql + ' AND w.id=$' + (selection.values.length + 1), [...selection.values, id]);
    if (!row) throw missing();
    return row;
  }

  private async lockIssue(actor: Actor, selector: Selector, client: Transaction['client']) {
    await this.access.lockPermissionChanges(client, 'shared');
    const before = await this.issues.find(actor, selector, client);
    await this.access.lockProjectArchive(client, before.projectId);
    const issue = await this.issues.find(actor, selector, client, true);
    if (before.projectId !== issue.projectId || before.id !== issue.id)
      throw new ApiError(409, 'ISSUE_CHANGED', 'The work item changed while recording time');
    return issue;
  }

  private async restriction(client: Transaction['client'], actor:Actor, issue:IssueSummary, native:Worklog['visibility'],
    rest:RestOptions['visibility'],
  ) {
    return worklogRestriction(client, actor, issue.projectId, await parseRestVisibility(client,rest) ?? native);
  }

  private comment(text: string, document: RichDocument | null | undefined) {
    if (!document) return text;
    const projection = documentToText(document);
    if (!worklogSchema.shape.comment.safeParse(projection).success)
      throw new ApiError(400,'INVALID_INPUT','Worklog comment exceeds the supported length');
    return projection;
  }

  private async requireEditable(actor:Actor, issue:IssueSummary, row:EntryRow, client:IssueConnection) {
    const rights = (await this.rights(actor,issue,client))(row);
    if (!rights.canEdit)
      await this.access.requireProject(actor,'worklog.edit.any',issue.projectId,client,issue.id,'write');
    return rights;
  }

  async add(actor: Actor, selector: Selector, fields: CreateWorklog, options?:RestOptions,
    peer?: {transaction:Transaction; author?:ExternalAuthor}, importedAuthorId?:string) {
    const add = async (tx:Transaction) => {
      const {client} = tx;
      const issue = await this.lockIssue(actor, selector, client);
      await this.access.requireProject(actor, 'worklog.add', issue.projectId, client, issue.id, 'write');
      if (options) await requireLiveMutationToken(client,actor,issue.projectId);
      if (importedAuthorId && !await this.access.can(actor,'admin.users.manage',{},client,'write'))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      const settings = await enabledWorklogSettings(client);
      const seconds = parseWorklogDuration(fields.seconds, settings, true);
      const restriction = await this.restriction(client,actor,issue,fields.visibility,options?.visibility);
      const document = options?.document ?? null;
      const comment = this.comment(fields.comment,document);
      const {rows: [row]} = await client.query<EntryRow>(
        `WITH w AS (
           INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment,restriction,comment_doc,external_author)
           VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb) RETURNING *
         ) SELECT ${columns} FROM w JOIN users u ON u.id=w.author_id`,
        [issue.id, importedAuthorId ?? actor.id, seconds, fields.startedAt, comment, restriction, document && JSON.stringify(document),peer?.author ? JSON.stringify(peer.author) : null],
      );
      const saved = row!;
      if (options?.properties) await putActivityProperties(client,'worklog_entries',saved.id,options.properties);
      const remainingChanged = await adjustEstimate(tx, issue, actor, settings, fields.adjustment, seconds, -1, restriction);
      await this.publish(tx, actor, issue, undefined, saved, seconds, remainingChanged);
      const rights = options ? noMutationRights : await this.rights(actor,issue,client);
      return present(saved,rights(saved));
    };
    return peer ? add(peer.transaction) : this.db.transaction(add);
  }

  async edit(actor: Actor, selector: Selector, id: string, fields: UpdateWorklog, options?: RestOptions) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const issue = await this.lockIssue(actor, selector, client);
      const before = await this.findEntry(client, issue, actor, id);
      const rights = await this.requireEditable(actor,issue,before,client);
      if (options) await requireLiveMutationToken(client,actor,issue.projectId);
      const settings = await enabledWorklogSettings(client);
      const seconds = fields.seconds === undefined ? before.seconds : parseWorklogDuration(fields.seconds, settings, true);
      const restriction = fields.visibility === undefined && options?.visibility === undefined ? before.restriction
        : await this.restriction(client,actor,issue,fields.visibility ?? null,options?.visibility);
      const startedAt = fields.startedAt === undefined ? before.startedAt : new Date(fields.startedAt);
      const commentDocument = options?.document !== undefined ? options.document
        : fields.comment !== undefined && fields.comment !== before.comment ? null : before.commentDocument;
      const comment = this.comment(fields.comment ?? before.comment,commentDocument);
      const after = {...before, seconds, restriction, startedAt, comment, commentDocument};
      const delta = seconds - before.seconds;
      const remainingChanged = await adjustEstimate(tx, issue, actor, settings, fields.adjustment, delta, -1, restriction ?? before.restriction);
      const properties = options?.properties;
      if (properties?.length) await putActivityProperties(client,'worklog_entries',id,properties);
      const changed = !!properties?.length || delta !== 0 || restriction !== before.restriction ||
        startedAt.valueOf() !== before.startedAt.valueOf() || comment !== before.comment ||
        canonicalJson(commentDocument) !== canonicalJson(before.commentDocument);
      if (changed) {
        const {rows:[saved]} = await client.query<{updatedAt:Date; editor:Worklog['editor']}>(
          `UPDATE worklog_entries SET seconds=$2,started_at=$3,comment=$4,restriction=$5,comment_doc=$6::jsonb,
            editor_id=$7,updated_at=clock_timestamp() WHERE id=$1
            RETURNING updated_at AS "updatedAt",
              (SELECT jsonb_build_object('id',u.id,'name',u.name) FROM users u WHERE u.id=$7) AS editor`,
          [id,seconds,startedAt,comment,restriction,commentDocument && JSON.stringify(commentDocument),actor.id],
        );
        after.updatedAt = saved!.updatedAt;
        after.editor = saved!.editor ?? null;
      }
      await this.publish(tx, actor, issue, before, changed ? after : before, delta, remainingChanged);
      return present(after, rights);
    });
  }

  async remove(actor: Actor, selector: Selector, id: string, adjustment?: WorklogAdjustment, rest = false) {
    await this.db.transaction(async tx => {
      const {client} = tx;
      const issue = await this.lockIssue(actor, selector, client);
      const before = await this.findEntry(client, issue, actor, id);
      if (!(await this.rights(actor, issue, client))(before).canDelete)
        await this.access.requireProject(actor, 'worklog.delete.any', issue.projectId, client, issue.id, 'write');
      if (rest) await requireLiveMutationToken(client,actor,issue.projectId);
      const settings = await enabledWorklogSettings(client);
      // Native deletion can still reach a legacy entry while REST IDs are being assigned.
      await client.query(`WITH removed AS (
        DELETE FROM worklog_entries WHERE id=$1 RETURNING rest_id,issue_id,restriction
      ) INSERT INTO worklog_tombstones(rest_id,issue_id,project_id,restriction)
        SELECT coalesce(rest_id,nextval('worklog_entries_rest_id_seq')),issue_id,$2,restriction FROM removed`,[id,issue.projectId]);
      const delta = -before.seconds;
      const remainingChanged = await adjustEstimate(tx, issue, actor, settings, adjustment, delta, 1, before.restriction);
      await this.publish(tx, actor, issue, before, undefined, delta, remainingChanged);
    });
  }

  private async publish(
    tx: Transaction, actor: Actor, issue: IssueSummary,
    before: EntryRow | undefined, after: EntryRow | undefined, delta: number, remainingChanged: boolean,
  ) {
    const payload = {projectId: issue.projectId, issueId: issue.id, actorId: actor.id};
    if (before !== after) {
      const visibleBefore = before?.restriction === null;
      const visibleAfter = after?.restriction === null;
      const restriction=after?.restriction??before?.restriction;
      const audienceChanged=before && after && visibleBefore!==visibleAfter;
      if (visibleBefore || visibleAfter) {
        const type = visibleBefore ? (visibleAfter ? 'worklog.updated' : 'worklog.deleted') : 'worklog.created';
        tx.publish({type, payload: {...payload, worklogId: (after ?? before)!.id,...(audienceChanged && {audienceChanged:true as const})}});
      }
      if (restriction) tx.publish({type:'worklog.restricted.changed',payload:{
        ...payload,worklogId:(after??before)!.id,operation:before?(after?'updated':'deleted'):'created',restriction,
      }});
    }
    const fields = [...(delta ? ['timeSpent'] : []), ...(remainingChanged ? ['remainingEstimate'] : [])];
    const recorded = before !== after;
    if (recorded) {
      const operation = before ? (after ? 'updated' : 'deleted') : 'created';
      tx.publish({type: 'worklog.recorded', payload: {...payload, worklogId: (after ?? before)!.id, operation,
        fields, ...(!after && {restriction:before!.restriction})}});
    }
    if (!fields.length) return;
    await tx.client.query('UPDATE issues SET updated_at=clock_timestamp() WHERE id=$1', [issue.id]);
    const privateChange = before?.restriction != null || after?.restriction != null;
    tx.publish({type: 'issue.updated', payload: privateChange
      ? {projectId: issue.projectId, issueId: issue.id, fields}
      : {...payload, fields, ...(recorded && {worklogRecorded: true as const})}});
  }
}
