import {requireSiteFeature} from '../../core/site-settings';
import { ApiQuery, ApiResponse } from '../../core/api-schema';
import { chargeRead, ManualReadQuota } from '../../core/api-admission';
import { Controller, Get, Inject, Injectable, Param, Req, Res } from '@nestjs/common';
import { idSchema, issueHierarchyLevel, pageResultSchema, pageSchema, type Actor, type Issue, type IssuePatch, type IssueSearchResult } from '@taskcup/shared';
import { z } from 'zod';
import type { Response } from 'express';
import { AccessService, ApiError, Database, parse, Require, type ActorRequest, type Transaction } from '../../core';
import { queryPage } from '../../core/pagination';
import { lockHierarchyTypes, readHierarchyLevels } from '../../core/issue-hierarchy-configuration';
import { emptyIssueQuery, IssueScopeErrors } from './scope';
import { detachDeletedParent } from './parent-removal';
import { IssueReader, missingIssue, visibleIssues, type IssueConnection } from './reader';

const relatedColumns = `i.id,i.project_id AS "projectId",p.key || '-' || i.number AS key,i.title`;
const relativeSchema = z.object({id: idSchema, projectId: idSchema, key: z.string(), title: z.string()});
type Placement = Pick<Issue, 'id' | 'projectId' | 'parentId' | 'type'>;
type HierarchyType = Pick<Issue['type'], 'epic' | 'subtask' | 'hierarchyLevel' | 'catalogueId'>;
export type CreationPlacement = Omit<Placement,'type'> & {type:HierarchyType;securityLevelId:string|null};

export class ParentLevelMismatch extends ApiError {
  constructor() {
    super(400, 'INVALID_INPUT', 'A parent must be on the next hierarchy level');
  }
}

@Injectable()
export class IssueHierarchy {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
  ) {}

  // Keep the project's hierarchy changes serialized before taking any issue row lock.
  // Issue creation acquires the same lock when incrementing its project counter.
  async lockProject(client: IssueConnection, projectId: string, parentId?: string | null) {
    if (!parentId) {
      await client.query('SELECT project_id FROM issue_counters WHERE project_id=$1 FOR UPDATE', [projectId]);
      return;
    }
    // Both ends serialize against retyping and deletion, even across projects.
    await client.query(`SELECT project_id FROM issue_counters
      WHERE project_id IN ($1,(SELECT project_id FROM issues WHERE id=$2))
      ORDER BY project_id FOR UPDATE`, [projectId,parentId]);
  }

  // A concurrent move or deletion of the parent waits until the placement is written.
  async findParent(actor: Actor, parentId: string, client: IssueConnection) {
    await this.reader.find(actor, {id: parentId}, client);
    await client.query('SELECT id FROM issues WHERE id=$1 FOR SHARE', [parentId]);
    return this.reader.find(actor, {id: parentId}, client);
  }

  async creationBatchParents(client:IssueConnection,actor:Actor,projectId:string,ids:string[]) {
    if (!ids.length) return new Map<string,CreationPlacement>();
    const visible = visibleIssues(this.access,actor);
    const destination = '$'+(visible.values.length+1);
    const parents = '$'+(visible.values.length+2);
    const values = [...visible.values,projectId,ids];
    const {rows:projects} = await client.query<{project_id:string}>(
      `SELECT project_id FROM issue_counters WHERE project_id=${destination} OR project_id IN (
         SELECT i.project_id FROM (${visible.sql}) i WHERE i.id=ANY(${parents}::uuid[])
       ) ORDER BY project_id FOR UPDATE`,values,
    );
    const matches = destination;
    const locked = parents;
    const {rows} = await client.query<CreationPlacement>(
      `SELECT p.id,p.project_id AS "projectId",p.parent_id AS "parentId",
         effective_issue_security_level(p.security_level_id) AS "securityLevelId",
         jsonb_build_object('epic',t.epic,'subtask',t.subtask,'hierarchyLevel',t.hierarchy_level,'catalogueId',t.catalogue_id) AS type
       FROM (${visible.sql}) p JOIN issues i ON i.id=p.id JOIN issue_types t ON t.id=p.type_id
       WHERE p.id=ANY(${matches}::uuid[]) AND p.project_id=ANY(${locked}::uuid[])
       ORDER BY p.id FOR SHARE OF i`,[...visible.values,ids,projects.map(row => row.project_id)],
    );
    if (rows.length !== ids.length) throw missingIssue();
    return new Map(rows.map(parent => [parent.id,parent]));
  }

  assertPlacement(projectId: string, type: HierarchyType, parent: Pick<Placement,'projectId'> & {type:HierarchyType} | null) {
    const level = issueHierarchyLevel(type);
    if (level === -1 && parent && parent.projectId !== projectId) throw missingIssue();
    if ((!parent && level === -1) || (parent && issueHierarchyLevel(parent.type) !== level + 1))
      throw new ParentLevelMismatch();
  }

  async currentPlacement(client: IssueConnection, type: HierarchyType, parent: Placement | null, previous?: Placement) {
    const ids = [type.catalogueId, parent?.type.catalogueId, previous?.type.catalogueId]
      .filter((id): id is string => id !== undefined);
    await lockHierarchyTypes(client, ids);
    const requireIdle = !previous || type.catalogueId !== previous.type.catalogueId || !!(parent && parent.id !== previous.parentId);
    const levels = await readHierarchyLevels(client, ids, requireIdle);
    const current = (value: HierarchyType) => ({...value, hierarchyLevel: levels.get(value.catalogueId!)});
    return {type: current(type), parent: parent && {...parent, type: {...parent.type, ...current(parent.type)}},
      previous: previous && current(previous.type)};
  }

  async checkMove(tx: Transaction, actor: Actor, issue: Placement, patch: IssuePatch, {preview=false}={}) {
    const {client} = tx;
    const parentId = patch.parentId === undefined ? issue.parentId : patch.parentId;
    const type = patch.typeId === undefined ? issue.type : (await client.query<HierarchyType>(
      `SELECT subtask,epic,hierarchy_level AS "hierarchyLevel",catalogue_id AS "catalogueId"
       FROM issue_types WHERE project_id=$1 AND id=$2 AND available`, [issue.projectId, patch.typeId],
    )).rows[0];
    if (!type) throw new ApiError(404, 'NOT_FOUND', 'Issue type not found');

    if (parentId === issue.id) throw new ApiError(400, 'INVALID_INPUT', 'Issue cannot be its own parent');
    const parent = parentId === null ? null : await this.findParent(actor, parentId, client);
    const placement = await this.currentPlacement(client, type, parent, issue);
    const level = issueHierarchyLevel(placement.type);
    if (level !== issueHierarchyLevel(placement.previous!)) {
      const incompatible = await client.query(
        `SELECT 1 FROM issues i JOIN issue_types t ON t.id=i.type_id
         WHERE i.parent_id=$1 AND i.deleted_at IS NULL
           AND t.hierarchy_level<>$2::integer-1 LIMIT 1`, [issue.id, level],
      );
      if (incompatible.rowCount)
        throw new ApiError(409, 'ISSUE_HAS_INCOMPATIBLE_CHILDREN', 'Move the child issues before changing the issue type');
    }
    this.assertPlacement(issue.projectId, placement.type, placement.parent);
    if (type.subtask && !issue.type.subtask) await requireSiteFeature(client, 'subtasks');
    if (!preview && type.subtask && parent && (parent.id !== issue.parentId || !issue.type.subtask)) {
      const {rows: [source]} = await client.query<{security_level_id: string | null;managed:boolean}>(
        `SELECT effective_issue_security_level(p.security_level_id) AS security_level_id,
          EXISTS(SELECT FROM permission_levels WHERE system_managed AND id IN (p.security_level_id,c.security_level_id)) AS managed
          FROM issues p,issues c WHERE p.id=$1 AND c.id=$2`, [parent.id,issue.id]);
      if (source!.managed) return; // Placement writes the inherited hold together with the new parent and type.
      await this.setSecurityLevel(tx, actor, issue, source!.security_level_id);
    }
  }

  async validateSecurityLevel(
    client: IssueConnection, actor: Actor, issue: Pick<Placement, 'projectId' | 'type'>, levelId: string | null,
  ) {
    if (issue.type.subtask)
      throw new ApiError(409, 'SUBTASK_INHERITS_SECURITY', 'A subtask inherits its parent security level');
    if (!levelId) return;
    const {rows: [level]} = await client.query<{included: boolean}>(
      `SELECT principals && permission_subjects($3,project_id,$4) AS included
       FROM permission_levels WHERE id=$1 AND project_id=$2 AND NOT retiring AND NOT system_managed`,
      [levelId, issue.projectId, actor.id, actor.sysadmin],
    );
    if (!level) throw new ApiError(404, 'NOT_FOUND', 'Security level not found');
    if (!level.included)
      throw new ApiError(409, 'SECURITY_LEVEL_EXCLUDES_ACTOR', 'Choose a security level that includes you');
  }

  // The project hierarchy lock serializes this update with creation, moves and deletion.
  async setSecurityLevel(tx: Transaction, actor: Actor, issue: Pick<Placement,'id'|'projectId'>, levelId: string | null) {
    if ((await tx.client.query(`SELECT FROM issues i JOIN permission_levels l ON l.id=i.security_level_id
      WHERE i.id=$1 AND l.system_managed AND i.security_level_id IS DISTINCT FROM $2::uuid`,[issue.id,levelId])).rowCount)
      throw new ApiError(409,'CONFLICT','Source access controls this issue security level');

    const changes = await tx.client.query(
      `WITH previous AS MATERIALIZED (
         SELECT i.id,i.security_level_id FROM issues i JOIN issue_types t ON t.id=i.type_id
         WHERE i.deleted_at IS NULL AND (i.id=$1 OR (i.parent_id=$1 AND t.subtask))
           AND i.security_level_id IS DISTINCT FROM $2::uuid
           AND (i.id=$1 OR NOT EXISTS(SELECT FROM permission_levels l WHERE l.id=i.security_level_id AND l.system_managed))
       ), updated AS (
         UPDATE issues i SET security_level_id=$2,updated_at=clock_timestamp()
         FROM previous WHERE i.id=previous.id RETURNING i.id,previous.security_level_id
       )
       INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
       SELECT id,$3,'securityLevelId',coalesce(to_jsonb(security_level_id),'null'::jsonb),
         coalesce(to_jsonb($2::uuid),'null'::jsonb) FROM updated`, [issue.id,levelId,actor.id]);
    if (changes.rowCount) tx.publish({type:'permissions.changed',payload:{projectId:issue.projectId}});
  }

  async remove(tx: Transaction, actor: Actor, issue: Pick<Placement,'id'|'projectId'>,
    {eventCaptured = false, deleteSubtasks = true, notify = true} = {}) {
    const {client} = tx;
    if (!deleteSubtasks && (await client.query(`
      SELECT FROM issues i JOIN issue_types t ON t.id=i.type_id
      WHERE i.parent_id=$1 AND i.project_id=$2 AND t.subtask AND i.deleted_at IS NULL AND i.archived_at IS NULL
      LIMIT 1`,[issue.id,issue.projectId])).rowCount)
      throw new ApiError(400,'ISSUE_HAS_SUBTASKS','Set deleteSubtasks=true to delete this issue and its subtasks');
    const {rows: deleted} = await client.query<{id: string}>(
      `WITH trashed AS (
         UPDATE issues i SET deleted_at=statement_timestamp(),trash_root=$1
         WHERE i.id=ANY(ARRAY(
           SELECT $1::uuid
           UNION ALL
           SELECT c.id FROM issues c
           WHERE c.parent_id=$1 AND c.project_id=$2 AND c.deleted_at IS NULL AND c.archived_at IS NULL
             AND c.type_id IN (SELECT id FROM issue_types WHERE project_id=$2 AND subtask)
         ))
           -- Keep the primary-key probes independent of the live page indexes.
           AND CASE WHEN i.deleted_at IS NULL AND i.archived_at IS NULL
             THEN i.project_id=$2 AND (i.id=$1 OR i.parent_id=$1) ELSE false END
         RETURNING i.id,i.deleted_at
       ), history AS (
         INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
         SELECT id,$3,'deletedAt','null'::jsonb,to_jsonb(deleted_at) FROM trashed
       )
       SELECT id FROM trashed`,
      [issue.id, issue.projectId, actor.id],
    );
    const deletedIds = deleted.map(({id}) => id);
    const payload = {projectId:issue.projectId,actorId:actor.id,...(!notify && {notify:false as const})};
    await detachDeletedParent(tx,{type:'issue.deleted',payload:{...payload,issueId:issue.id}},eventCaptured);
    for (const id of deletedIds) {
      if (id !== issue.id)
        tx.publish({type:'issue.deleted',payload:{...payload,issueId:id}});
    }
    return deletedIds;
  }

  async children(actor: Actor, key: string, query: unknown, subtasksOnly: boolean) {
    const page = parse(pageSchema, query);
    const issue = await this.reader.findReadable(actor, {key});
    const visible = visibleIssues(this.access, actor, !!issue.archivedAt);
    const result = await queryPage<IssueSearchResult & {number: number}>(this.db, {
      sql: `WITH visible AS NOT MATERIALIZED (${visible.sql})
        SELECT ${relatedColumns},i.number FROM visible i
        JOIN visible parent ON parent.id=i.parent_id
        JOIN projects p ON p.id=i.project_id
        ${subtasksOnly ? 'JOIN issue_types t ON t.id=i.type_id AND t.subtask' : ''}
        WHERE i.parent_id=$${visible.values.length + 1} AND i.deleted_at IS NULL AND parent.deleted_at IS NULL`,
      values: [...visible.values, issue.id],
    }, page, {keys: [{column: 'number'}, {column: 'projectId'}], id: {column: 'id'}});
    return {...result, items: result.items.map(({number: _, ...item}) => item)};
  }

  async parent(actor: Actor, key: string) {
    const issue = await this.reader.findReadable(actor, {key});
    const visible = visibleIssues(this.access, actor, !!issue.archivedAt);
    const {rows: [parent]} = await this.db.pool.query<IssueSearchResult>(
      `WITH visible AS NOT MATERIALIZED (${visible.sql})
       SELECT ${relatedColumns} FROM visible i
       JOIN visible child ON child.parent_id=i.id
       JOIN projects p ON p.id=i.project_id
       WHERE child.id=$${visible.values.length + 1} AND i.deleted_at IS NULL AND child.deleted_at IS NULL`,
      [...visible.values, issue.id],
    );
    return parent ?? null;
  }
}

@Controller('issues/:issueKey')
@Require('issue.view', 'issueKey')
@IssueScopeErrors()
export class IssueHierarchyController {
  constructor(@Inject(IssueHierarchy) private readonly hierarchy: IssueHierarchy) {}

  @Get('subtasks')
  @ApiResponse(pageResultSchema(relativeSchema))
  subtasks(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(pageSchema) query: unknown) {
    return this.hierarchy.children(req.actor, key, query, true);
  }

  @Get('children')
  @ApiResponse(pageResultSchema(relativeSchema))
  children(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(pageSchema) query: unknown) {
    return this.hierarchy.children(req.actor, key, query, false);
  }

  @Get('parent')
  @ApiResponse(relativeSchema.nullable())
  @ManualReadQuota()
  async parent(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(emptyIssueQuery) query: unknown, @Res() res: Response) {
    parse(emptyIssueQuery, query);
    return res.json(await chargeRead(req,()=>this.hierarchy.parent(req.actor,key)));
  }
}

// Apply a verified transfer's level changes within its destination. On release the
// caller supplies the managed level, so an intervening local assignment is preserved.
export async function applyImportedSecurityLevels(tx:Transaction,projectId:string,levels:{id:string;level:string|null}[],previous?:string) {
  if (!levels.length) return;
  await tx.client.query(`UPDATE issues i SET security_level_id=x.level FROM jsonb_to_recordset($2::jsonb) x(id uuid,level uuid)
    WHERE i.id=x.id AND i.project_id=$1 AND i.security_level_id IS DISTINCT FROM x.level
      AND ($3::uuid IS NULL OR i.security_level_id=$3)`,[projectId,JSON.stringify(levels),previous??null]);
}
