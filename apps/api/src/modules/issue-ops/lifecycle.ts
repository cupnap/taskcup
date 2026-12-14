import {requireLiveMutationToken} from '../../core/token-admission';
import {Inject, Injectable} from '@nestjs/common';
import {issueHierarchyLevel, type Actor, type Issue} from '@taskcup/shared';
import {AccessService, ApiError, Database, visibleIssues, type Transaction} from '../../core';
import {lockIssueConfiguration} from '../../core/issue-configuration';
import {csvCell} from '../../core/csv';
import {appendAudit, auditActor} from '../../core/audit';
import {regionalCsv} from '../../core/regional-csv';
import {queryPage} from '../../core/pagination';
import {IssueHierarchy, IssueReader, recordIssueChanges, recordIssueChangesFrom} from '../issues';

type Lifecycle = 'archive' | 'trash';
type WorkItem = Omit<Issue, 'actions' | 'descriptionDocument'>;
const missing = () => new ApiError(404, 'NOT_FOUND', 'Issue not found');
const individualSubtask = () => new ApiError(409, 'ISSUE_OPS_SUBTASK', 'Archive or restore the parent work item');

@Injectable()
export class IssueLifecycle {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueHierarchy) private readonly hierarchy: IssueHierarchy,
  ) {}

  private selection(actor: Actor, projectId: string, state: Lifecycle, q?: string) {
    const visible = visibleIssues(this.access, actor, true);
    const values: unknown[] = [...visible.values, projectId];
    const time = state === 'archive' ? 'i.archived_at' : 'i.deleted_at';
    const search = q ? `AND (strpos(lower(i.title),lower($${values.push(q)}))>0
      OR strpos(lower(p.key || '-' || i.number),lower($${values.length}))>0)` : '';
    return {
      sql: `SELECT i.id,i.project_id AS "projectId",p.key || '-' || i.number AS key,i.title,${time} AS since,i.number
        FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id
        WHERE i.project_id=$${visible.values.length + 1} AND ${time} IS NOT NULL
          ${state === 'archive' ? 'AND i.deleted_at IS NULL' : ''} ${search}`,
      values,
    };
  }

  async list(actor: Actor, projectId: string, state: Lifecycle, page: {limit: number; cursor?: string; q?: string}) {
    const result = await queryPage<{id: string; projectId: string; key: string; title: string; since: Date; number: number}>(
      this.db,this.selection(actor,projectId,state,page.q),page,
      {keys:[{column:'number',direction:'desc'}],id:{column:'id',direction:'desc'}},
    );
    return {...result, items:result.items.map(({number: _number, since, ...row}) => ({...row,since:since.toISOString()}))};
  }

  exportArchive(actor: Actor, projectId: string, q?: string) {
    return this.db.transaction(async ({client}) => {
      await this.access.requireProject(actor,'issue.view',projectId,client,undefined,'read');
      const allowed = await client.query("SELECT FROM policy_blocked_projects('export') p WHERE p=$1", [projectId]);
      if (allowed.rowCount) throw new ApiError(403,'POLICIES_EXPORT_DENIED','Data policy prohibits exporting these issues');
      const {sql,values} = this.selection(actor,projectId,'archive',q);
      const {rows} = await client.query<{key:string;title:string;since:Date}>(
        `SELECT key,title,since FROM (${sql}) records ORDER BY number DESC,id DESC LIMIT 50001`, values,
      );
      if (rows.length>50_000) throw new ApiError(422,'TQL_EXPORT_LIMIT','Refine your search to export up to 50000 work items');
      const {date, label} = await regionalCsv(client, actor);
      const headers = [label('fields.key'), label('fields.title'), label('fields.archivedAt')].map(csvCell).join(',');
      const data = rows.map(({key,title,since}) => [key,title,date(since)].map(csvCell).join(','));
      return {data:Buffer.from('\uFEFF' + [headers,...data].join('\r\n') + '\r\n'),rows:rows.length};
    });
  }

  recordArchiveExport(actor:Actor,projectId:string,rows:number,q:string|undefined,download:{ip:string|null;userAgent:string}) {
    return this.db.transaction(async ({client,publish}) => {
      await appendAudit(client,null,{...auditActor(actor),action:'issue-ops.archive.export',projectId,objectId:null,...download,
        details:{method:'GET',route:'/projects/:projectId/issue-ops/archive/export',rows,filter:q ?? ''}});
      if (rows) publish({type:'security-detect.activity',payload:{id:actor.id,kind:'massExport',count:rows}});
    });
  }


  archive(actor: Actor, key: string | {id: string; projectId: string}, {includeDescendants = false} = {}) {
    const selector = typeof key === 'string' ? {key} : key;
    return this.db.transaction(async tx => {
      await lockIssueConfiguration(tx.client);
      await this.access.lockPermissionChanges(tx.client,'shared');
      const scope = await this.reader.find(actor, selector, tx.client);
      if ('projectId' in selector && scope.projectId !== selector.projectId) throw missing();
      await this.access.requireProject(actor, 'issue-ops.archive', scope.projectId, tx.client, scope.id);
      const issue = await this.reader.find(actor, {id:scope.id}, tx.client, true);
      if (issue.projectId !== scope.projectId) throw missing();
      await this.access.requireProject(actor, 'issue-ops.archive', issue.projectId, tx.client, issue.id);
      if (issue.type.subtask) throw individualSubtask();
      await requireLiveMutationToken(tx.client,actor,issue.projectId);
      const archived = await this.archiveTrees(tx, actor.id, issue.projectId, [issue.id], undefined, includeDescendants);
      for (const issueId of includeDescendants ? (archived?.rows ?? []).map(row => row.issue_id) : [issue.id])
        tx.publish({type:'issue.updated',payload:{
          actorId:actor.id,projectId:issue.projectId,issueId,fields:['archivedAt'],archived:true,
        }});
      tx.publish({type:'issue-ops.archived',payload:{actorId:actor.id,projectId:issue.projectId,issueId:issue.id}});
      tx.publish({type:'permissions.changed',payload:{projectId:issue.projectId}});
    });
  }

  async archiveBatch(tx: Transaction, actor: Actor, projectId: string, candidates: string[], archiveJobId: string) {
    // Placements share-lock their parent, so a root cannot gain a subtask
    // between resolving the visible selection and updating the tree.
    await tx.client.query(
      'SELECT id FROM issues WHERE id=ANY($1::uuid[]) AND project_id=$2 ORDER BY id FOR UPDATE',[candidates,projectId],
    );
    const visible = visibleIssues(this.access,actor);
    const project = '$'+(visible.values.length+1);
    const ids = '$'+(visible.values.length+2);
    const {rows} = await tx.client.query<{id:string}>(
      `SELECT i.id FROM (${visible.sql}) i
       WHERE CASE WHEN i.project_id=${project} THEN true ELSE false END AND i.id=ANY(${ids}::uuid[])
         AND i.type_id IN (SELECT id FROM issue_types WHERE project_id=${project} AND NOT subtask)`,
      [...visible.values,projectId,candidates],
    );
    const allowed = await this.access.workflowAllowedIssues(
      actor,'issue-ops.archive',projectId,rows.map(({id}) => id),tx.client,
    );
    await this.archiveTrees(tx,actor.id,projectId,[...allowed],archiveJobId);
    return allowed.size;
  }

  private archiveTrees(tx: Transaction, actorId: string, projectId: string, ids: string[], archiveJobId?: string, returnIssueIds = false) {
    if (!ids.length) return;
    return recordIssueChangesFrom(tx, actorId, {
      // Resolve the roots and subtasks through their individual indexes.
      // Joining issue types before the OR predicate scans the entire project.
      cte: `changed AS (
        UPDATE issues i SET archived_at=statement_timestamp(),updated_at=statement_timestamp()
        WHERE i.id=ANY(ARRAY(
          SELECT unnest($1::uuid[])
          UNION ALL
          SELECT c.id FROM issues c WHERE c.parent_id=ANY($1::uuid[]) AND c.project_id=$2
            AND c.deleted_at IS NULL AND c.archived_at IS NULL
            AND c.type_id IN (SELECT id FROM issue_types WHERE project_id=$2 AND subtask)
        ))
          AND CASE WHEN i.project_id=$2 THEN true ELSE false END
          AND i.deleted_at IS NULL AND i.archived_at IS NULL
          AND (i.id=ANY($1::uuid[]) OR i.parent_id=ANY($1::uuid[]))
        RETURNING i.id,i.archived_at
      )`,
      sql: `SELECT id AS issue_id,'archivedAt' AS field,NULL::jsonb AS before,to_jsonb(archived_at) AS after FROM changed`,
      values:[ids,projectId], archiveJobId, returnIssueIds,
    });
  }

  restore(actor: Actor, projectId: string, key: string, from: Lifecycle) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      await this.hierarchy.lockProject(client, projectId);
      let issue = await this.reader.find(actor, {key}, client, true, true);
      const selectedId = issue.id;
      await requireLiveMutationToken(client,actor,projectId);
      if (issue.projectId !== projectId) throw missing();
      const permission = from === 'trash' ? 'issue.delete' : 'issue-ops.restore';
      const fields = [];
      await this.access.requireProject(actor,permission,projectId,client,issue.id,'write',true);
      const {rows:[state]} = await client.query<{deleted: boolean; trashRoot: string | null}>(
        'SELECT deleted_at IS NOT NULL AS deleted,trash_root AS "trashRoot" FROM issues WHERE id=$1', [issue.id],
      );
      if (from === 'archive') {
        if (state?.deleted || !issue.archivedAt) throw missing();
        if (issue.type.subtask) {
          if (!issue.parentId) throw individualSubtask();
          issue = await this.reader.find(actor, {id:issue.parentId}, client, true, false, true);
          if (!issue.archivedAt) throw individualSubtask();
        }
        if (issue.id !== selectedId) await this.access.requireProject(actor,permission,projectId,client,issue.id,'write',true);
        await this.restoreArchive(tx, actor.id, issue);
        fields.push('archivedAt');
      } else {
        if (!state?.deleted) throw missing();
        if (state.trashRoot && state.trashRoot !== issue.id) {
          const root = await this.reader.find(actor, {id:state.trashRoot}, client, true, true);
          if (root.projectId !== projectId) throw missing();
          issue = root;
        }
        if (issue.id !== selectedId) await this.access.requireProject(actor,permission,projectId,client,issue.id,'write',true);
        fields.push(...await this.restoreTrash(tx, actor, issue));
      }
      tx.publish({type:'issue.updated',payload:{actorId:actor.id,projectId,issueId:issue.id,fields}});
      tx.publish({type:'issue-ops.restored',payload:{actorId:actor.id,projectId,issueId:issue.id,from}});
      tx.publish({type:'permissions.changed',payload:{projectId}});
    });
  }

  private restoreArchive(tx: Transaction, actorId: string, issue: WorkItem) {
    return recordIssueChangesFrom(tx, actorId, {
      cte: `previous AS MATERIALIZED (
        SELECT i.id,i.archived_at FROM issues i JOIN issue_types t ON t.id=i.type_id
        WHERE i.project_id=$2 AND i.deleted_at IS NULL AND i.archived_at IS NOT NULL
          AND (i.id=$1 OR (i.parent_id=$1 AND t.subtask))
      ), changed AS (
        UPDATE issues i SET archived_at=NULL,updated_at=statement_timestamp() FROM previous p
        WHERE i.id=p.id RETURNING i.id,p.archived_at
      )`,
      sql: `SELECT id AS issue_id,'archivedAt' AS field,to_jsonb(archived_at) AS before,NULL::jsonb AS after FROM changed`,
      values:[issue.id,issue.projectId],
    });
  }

  private async restoreTrash(tx: Transaction, actor: Actor, issue: WorkItem) {
    const {client} = tx;
    const {rows:[saved]} = await client.query<{parentId: string | null}>(
      'SELECT coalesce(parent_id,trash_parent_id) AS "parentId" FROM issues WHERE id=$1', [issue.id],
    );
    const parent = saved?.parentId ? await this.hierarchy.findParent(actor,saved.parentId,client)
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.getStatus() === 404) return null;
        throw error;
      }) : null;
    const level = issueHierarchyLevel(issue.type);
    const compatible = parent && issueHierarchyLevel(parent.type) === level + 1 && (level !== -1 || parent.projectId === issue.projectId);
    const parentId = compatible ? parent.id : null;
    await client.query('UPDATE issues SET parent_id=$2,trash_parent_id=NULL WHERE id=$1',[issue.id,parentId]);
    if (parentId !== issue.parentId)
      await recordIssueChanges(tx,issue,actor.id,[{field:'parentId',before:issue.parentId,after:parentId}]);
    await recordIssueChangesFrom(tx, actor.id, {
      cte: `previous AS MATERIALIZED (
        SELECT id,deleted_at FROM issues WHERE project_id=$2 AND deleted_at IS NOT NULL AND (id=$1 OR trash_root=$1)
      ), changed AS (
        UPDATE issues i SET deleted_at=NULL,trash_root=NULL,updated_at=statement_timestamp() FROM previous p
        WHERE i.id=p.id RETURNING i.id,p.deleted_at
      )`,
      sql: `SELECT id AS issue_id,'deletedAt' AS field,to_jsonb(deleted_at) AS before,NULL::jsonb AS after FROM changed`,
      values:[issue.id,issue.projectId],
    });
    if (parentId && issue.type.subtask) {
      const {rows:[level]} = await client.query<{id: string | null}>(
        'SELECT effective_issue_security_level(security_level_id) AS id FROM issues WHERE id=$1',[parentId],
      );
      await this.hierarchy.setSecurityLevel(tx,actor,issue,level!.id);
    }
    return parentId !== issue.parentId ? ['deletedAt','parentId'] : ['deletedAt'];
  }
}
