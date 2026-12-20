import {Controller, Get, HttpCode, Inject, Injectable, Post, Req} from '@nestjs/common';
import {
  issueHierarchyLevel, issueKeySchema, issueOpsMoveSchema, issueOpsPlacementQuerySchema, issueOpsPlacementSchema,
  type Actor, type Issue, type IssueOpsMove, type IssueOpsChildMapping, type IssueStatus, type IssueType,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, type ActorRequest, type Transaction} from '../../core';
import {ApiAdditionalResponse, ApiDocumentBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {assertIssueConfigNotMigrating, lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {selectablePerson} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {leaveWithdrawnFields} from '../customfields';
import {
  issueResponseSchema, IssueHierarchy, IssueReader, Issues, IssueScopeErrors, IssueStatusChanges, IssueTransitionPolicy,
  recordIssueChanges, recordIssueChangesFrom, registerIssueExtension, retainIssueHistoryProject, type IssueChange, type IssueConnection,
} from '../issues';

type Current = Omit<Issue,'actions'|'descriptionDocument'>;
type MoveFields = Pick<IssueOpsChildMapping,'assigneeId'|'priorityId'|'statusId'|'extensions'>;
type Target = {
  source: Current;
  typeId: string;
  status: IssueStatus;
  parentId: string | null;
  priorityId: string;
  assigneeId: string | null;
  explicitAssignee: boolean;
  securityLevelId: string | null;
  extensions: Record<string,unknown> | undefined;
};
const empty = z.object({}).strict();
const issueMissing = () => new ApiError(404,'NOT_FOUND','Issue not found');
const stale = () => new ApiError(409,'ISSUE_MOVE_STALE','Work item location changed. Reopen it before moving.');
const missingType = () => new ApiError(404,'NOT_FOUND','Issue type not found');
const missingStatus = () => new ApiError(404,'NOT_FOUND','Issue status not found');
const noLevel = () => new ApiError(404,'NOT_FOUND','Security level not found');

registerIssueExtension({key:'projectId',history:{labelKey:'issue-ops.history.projectId'}});

async function destinationType(client: IssueConnection, projectId: string, typeId: string) {
  const {rows:[type]} = await client.query<IssueType>(
    `SELECT id,name,position,epic,subtask,hierarchy_level AS "hierarchyLevel",catalogue_id AS "catalogueId",is_default AS "isDefault" FROM issue_types
     WHERE project_id=$1 AND available AND (id=$2 OR catalogue_id=$2)`,[projectId,typeId],
  );
  if (!type) {
    await assertIssueConfigNotMigrating(client,projectId,'typeId',typeId);
    throw missingType();
  }
  return type;
}

async function destinationPriority(client: IssueConnection, projectId: string, sourceId: string, requested?: string) {
  const choice = requested ?? sourceId;
  const {rows:[priority]} = await client.query<{id:string}>(
    `SELECT id FROM project_issue_priorities WHERE project_id=$1 AND (id=$2 OR ($3 AND is_default))
     ORDER BY (id=$2) DESC LIMIT 1`,[projectId,choice,requested===undefined],
  );
  if (!priority) {
    await assertIssueConfigNotMigrating(client,projectId,'priorityId',choice);
    throw new ApiError(404,'NOT_FOUND','Issue priority not found');
  }
  return priority.id;
}

async function securityLevel(client: IssueConnection, issueId: string) {
  const {rows:[row]} = await client.query<{id:string|null}>(
    'SELECT security_level_id AS id FROM issues WHERE id=$1',[issueId],
  );
  return row!.id;
}

async function selectedSecurityLevel(
  client: IssueConnection, actor: Actor, projectId: string, levelId: string,
) {
  const {rows:[level]} = await client.query<{included:boolean}>(
    `SELECT principals && permission_subjects($3,project_id,$4) AS included
     FROM permission_levels WHERE id=$1 AND project_id=$2 AND NOT system_managed`,[levelId,projectId,actor.id,actor.sysadmin],
  );
  if (!level) throw noLevel();
  if (!level.included)
    throw new ApiError(409,'SECURITY_LEVEL_EXCLUDES_ACTOR','Choose a security level that includes you');
}

@Injectable()
export class IssueMoves {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueHierarchy) private readonly hierarchy: IssueHierarchy,
    @Inject(IssueTransitionPolicy) private readonly transitionPolicy: IssueTransitionPolicy,
    @Inject(IssueStatusChanges) private readonly statuses: IssueStatusChanges,
    @Inject(Issues) private readonly issues: Issues,
  ) {}

  placement(actor: Actor, projectId: string, typeId: string) {
    return this.db.transaction(async ({client}) => {
      // A shared scheme lock provides a consistent snapshot for the type and statuses.
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,projectId);
      await this.access.requireProject(actor,'issue.view',projectId,client,undefined,'read');
      const type = await destinationType(client,projectId,typeId);
      const placement = await this.transitionPolicy.placementForType(projectId,type,client);
      const showLevels = await this.access.can(actor,'permissions.security',{projectId},client);
      const securityLevels = !showLevels || type.subtask ? [] : (await client.query<{id:string;name:string}>(
        `SELECT id,name FROM permission_levels
         WHERE project_id=$1 AND principals && permission_subjects($2,project_id,$3) ORDER BY name,id`,
        [projectId,actor.id,actor.sysadmin],
      )).rows;
      return {...placement,securityLevels};
    });
  }

  move(actor: Actor, key: string | {id: string}, expectedProjectId: string, input: IssueOpsMove) {
    return this.db.transaction(async tx => {
      const {id} = await this.moveWithin(tx,actor,key,expectedProjectId,input);
      return this.reader.detail(actor,{id},tx.client);
    }).catch((error:unknown)=>{
      if (error && typeof error==='object' && 'constraint' in error && error.constraint==='peer_project_held_level_guard')
        throw new ApiError(409,'CONFLICT','Source access controls this issue security level');
      throw error;
    });
  }

  private async moveWithin(tx:Transaction, actor:Actor, key:string | {id:string}, expectedProjectId:string, input:IssueOpsMove) {
    const {client} = tx;
    const targetProject = input.projectId;
    await lockIssueConfiguration(client);
    const scope = await this.reader.find(actor,typeof key === 'string' ? {key} : key,client);
    if (scope.projectId !== expectedProjectId || targetProject === scope.projectId) throw stale();
    const projectIds = [scope.projectId,targetProject].sort();
    for (const project of projectIds) await lockProjectIssueConfiguration(client,project);
    await this.access.lockPermissionChanges(client,'shared');
    await this.access.requireProject(actor,'issue-ops.move',scope.projectId,client,scope.id);
    await this.access.requireProject(actor,'issue.create',targetProject,client);
    for (const project of projectIds) {
      await this.transitionPolicy.lockSchemeForUpdate(project,client);
      await this.hierarchy.lockProject(client,project);
    }
    const source = await this.reader.find(actor,{id:scope.id},client,true);
    if (source.projectId!==scope.projectId) throw stale();
    await requireLiveMutationToken(client,actor,source.projectId);
    await requireLiveMutationToken(client,actor,targetProject);
    await this.authorizeSource(actor,source,client);

    const type = await destinationType(client,targetProject,input.typeId);
    const requestedParent = input.parentId ? await this.hierarchy.findParent(actor,input.parentId,client) : null;
    const placement = await this.hierarchy.currentPlacement(client,type,requestedParent);
    this.hierarchy.assertPlacement(targetProject,placement.type,placement.parent);
    const parent = placement.parent;
    const level = await this.destinationSecurity(tx,actor,source,targetProject,type,parent,input.securityLevelId);
    const children = await this.children(tx,actor,source,input.subtasks);
    if (children.length && issueHierarchyLevel(placement.type) !== 0)
      throw new ApiError(409,'ISSUE_HAS_INCOMPATIBLE_CHILDREN','Move the subtasks before changing the issue type');
    const main = await this.buildPlacement(tx,actor,source,targetProject,type,input,parent?.id ?? null,level);
    const targets = [main];
    for (const child of children) {
      const mapping = input.subtasks?.[child.id] ?? {};
      const catalogueId = child.type.catalogueId ?? child.typeId;
      const childType = await destinationType(client,targetProject,mapping.typeId ?? catalogueId);
      if (!childType.subtask)
        throw new ApiError(400,'INVALID_INPUT','Choose a subtask type for each subtask');
      targets.push(await this.buildPlacement(tx,actor,child,targetProject,childType,mapping,source.id,level));
    }

    const ids = targets.map(({source})=>source.id);
    for (const {source: current} of targets)
      await recordIssueChanges(tx,current,actor.id,await this.transitionPolicy.beforeProjectDeparture(tx,current,actor));
    await this.clearProjectFields(tx,actor,source.projectId,ids);
    const {rows: sourceSecurity} = await client.query<{id:string;securityLevelId:string | null}>(
      'SELECT id,effective_issue_security_level(security_level_id) AS "securityLevelId" FROM issues WHERE id=ANY($1::uuid[])',
      [ids],
    );
    const levels = new Map(sourceSecurity.map(row => [row.id,row.securityLevelId]));
    await client.query(
      `INSERT INTO issue_ops_key_aliases(project_id,number,issue_id)
       SELECT project_id,number,id FROM issues WHERE id=ANY($1::uuid[])`,[ids],
    );
    const statusChanges = await this.statuses.placeInProject(tx,targetProject,targets);
    for (const target of targets)
      await this.finalizeIssue(tx,actor,targetProject,target,statusChanges.get(target.source.id)!,levels.get(target.source.id) ?? null);
    tx.publish({type:'issue-ops.moved',payload:{actorId:actor.id,projectId:targetProject,issueId:source.id}});
    tx.publish({type:'permissions.changed',payload:{projectId:source.projectId}});
    return {id:source.id};
  }

  async clearProjectFields(tx: Transaction, actor: Actor, projectId: string, ids: readonly string[]) {
    await recordIssueChangesFrom(tx,actor.id,{
      cte:`categories AS (
        DELETE FROM issue_categories m USING project_issue_categories c
        WHERE m.issue_id=ANY($1::uuid[]) AND c.id=m.category_id RETURNING m.issue_id,c.name
      ), components AS (
        DELETE FROM issue_components m USING project_components c
        WHERE m.issue_id=ANY($1::uuid[]) AND c.id=m.component_id RETURNING m.issue_id,c.name
      ), versions AS (
        DELETE FROM release_issue_versions m USING release_versions v
        WHERE m.issue_id=ANY($1::uuid[]) AND v.id=m.version_id RETURNING m.issue_id,m.field,v.id,v.name
      )`,
      sql:`SELECT issue_id,'category' AS field,to_jsonb(name) AS before,'null'::jsonb AS after FROM categories
        UNION ALL
        SELECT issue_id,'components' AS field,to_jsonb(array_agg(name ORDER BY name)) AS before,'[]'::jsonb AS after
          FROM components GROUP BY issue_id
        UNION ALL
        SELECT issue_id,field,to_jsonb(json_agg(json_build_object('id',id,'name',name) ORDER BY id)::text),to_jsonb('[]'::text)
          FROM versions GROUP BY issue_id,field`,values:[ids],
    });
    await leaveWithdrawnFields(tx,projectId,ids);
    await retainIssueHistoryProject(tx,ids,projectId);
  }

  detachTrashedMoveChildren(client: IssueConnection, projectId: string, ids: readonly string[], subtasksOnly: boolean) {
    return client.query(`UPDATE issues i SET trash_parent_id=i.parent_id,parent_id=NULL
      FROM issue_types t WHERE i.parent_id=ANY($1::uuid[]) AND i.project_id=$2
        AND i.deleted_at IS NOT NULL AND i.type_id=t.id AND (NOT $3::boolean OR t.subtask)`,[ids,projectId,subtasksOnly]);
  }

  async retainProjectMoveParticipants(client: IssueConnection, projectId: string, ids: readonly string[]) {
    const {rows} = await this.access.projectMoveParticipants(projectId,ids,client);
    const assignees = rows.filter(row=>row.assignee && !row.readable).map(row=>row.issueId);
    if (assignees.length) await client.query('UPDATE issues SET assignee_id=NULL WHERE id=ANY($1::uuid[])',[assignees]);
    const watchers = rows.filter(row=>row.watcher && !row.readable);
    if (watchers.length) await client.query(`DELETE FROM issue_watchers w USING
      jsonb_to_recordset($1::jsonb) x("issueId" uuid,"userId" uuid)
      WHERE w.issue_id=x."issueId" AND w.user_id=x."userId"`,[JSON.stringify(watchers)]);
  }

  private async authorizeSource(actor: Actor, issue: Current, client: IssueConnection) {
    await this.access.requireProject(actor,'issue-ops.move',issue.projectId,client,issue.id);
    await this.access.requireProject(actor,'issue.edit',issue.projectId,client,issue.id);
  }

  private async children(tx: Transaction, actor: Actor, source: Current, mappings: IssueOpsMove['subtasks']) {
    const {client} = tx;
    const {rows} = await client.query<{id:string;inactive:boolean}>(
      `SELECT i.id,i.archived_at IS NOT NULL AS inactive FROM issues i
       WHERE i.project_id=$1 AND i.parent_id=$2 AND i.deleted_at IS NULL
       ORDER BY i.number,i.id FOR UPDATE OF i`,[source.projectId,source.id],
    );
    await this.detachTrashedMoveChildren(client,source.projectId,[source.id],false);
    const subtasks: Current[] = [];
    for (const {id,inactive} of rows) {
      const child = await this.reader.find(actor,{id},client,false,inactive);
      if (inactive)
        throw new ApiError(409,'ISSUE_MOVE_INACTIVE_CHILDREN','Restore inactive child work items before moving the parent');
      if (child.type.subtask) {
        await this.authorizeSource(actor,child,client);
        subtasks.push(child);
      } else {
        await this.access.requireProject(actor,'issue.edit',source.projectId,client,id);
        await client.query('UPDATE issues SET parent_id=NULL,updated_at=statement_timestamp() WHERE id=$1',[id]);
        await recordIssueChanges(tx,child,actor.id,[{field:'parentId',before:source.id,after:null}]);
      }
    }
    const ids = new Set(subtasks.map(({id})=>id));
    if (Object.keys(mappings ?? {}).some(id=>!ids.has(id))) throw issueMissing();
    return subtasks;
  }

  private async destinationSecurity(
    tx: Transaction, actor: Actor, issue: Current, projectId: string, type: IssueType, parent: Pick<Current,'id'> | null,
    requested: string | null | undefined,
  ) {
    const source = await securityLevel(tx.client,issue.id);
    if (source !== null) await this.access.requireProject(actor,'permissions.security',issue.projectId,tx.client,issue.id);
    if (requested || source) await this.access.requireProject(actor,'permissions.security',projectId,tx.client);
    const inherited = type.subtask ? await securityLevel(tx.client,parent!.id) : null;
    const inheritedHold=source && type.subtask && issue.type.subtask && (await tx.client.query(
      'SELECT FROM permission_levels WHERE id=$1 AND system_managed',[source])).rowCount;
    if (source!==null && requested===undefined && inherited===null && !inheritedHold)
      throw new ApiError(409,'ISSUE_MOVE_SECURITY_REQUIRED','Choose the security level for the destination project');
    if (!type.subtask && requested) await selectedSecurityLevel(tx.client,actor,projectId,requested);
    if (type.subtask && requested!==undefined && requested!==inherited)
      throw new ApiError(409,'SUBTASK_INHERITS_SECURITY','A subtask inherits its parent security level');
    return type.subtask ? inherited : requested ?? null;
  }

  private async buildPlacement(
    tx: Transaction, actor: Actor, source: Current, projectId: string, type: IssueType,
    input: MoveFields, parentId: string | null, securityLevelId: string | null,
  ): Promise<Target> {
    const {client} = tx;
    const {statuses,initialStatusId} = await this.transitionPolicy.placementForType(projectId,type,client);
    const status = input.statusId ? statuses.find(({id})=>id===input.statusId)
      : statuses.find(({name,category})=>name===source.status.name && category===source.status.category)
        ?? statuses.find(({id})=>id===initialStatusId);
    if (!status) throw missingStatus();
    if (input.assigneeId!==undefined) await this.access.requireProject(actor,'issue.assign',projectId,client);
    const choice = input.assigneeId===undefined ? source.assigneeId : input.assigneeId;
    const assigneeId = choice && (await this.access.can([choice],'issue.assignable',{projectId},client)).has(choice) ? choice : null;
    if (input.assigneeId && !assigneeId)
      throw new ApiError(404,'NOT_FOUND','Active assignee not found in project');
    return {
      source,typeId:type.id,status,parentId,securityLevelId,assigneeId,explicitAssignee:input.assigneeId!==undefined,
      priorityId:await destinationPriority(client,projectId,source.priorityId,input.priorityId),
      extensions:input.extensions,
    };
  }

  private async finalizeIssue(
    tx: Transaction, actor: Actor, projectId: string, target: Target, statusChanges: IssueChange[], oldLevel: string | null,
  ) {
    const {client} = tx;
    const {source,extensions} = target;
    const {rows:[recipient]} = target.assigneeId ? await client.query<{id:string;sysadmin:boolean}>(
      `SELECT id,sysadmin FROM users WHERE id=$1 AND ${selectablePerson('users')}`,[target.assigneeId],
    ) : {rows:[]};
    if (target.assigneeId && (!recipient || !(await this.access.can({...recipient,sessionId:''},
      'issue.view',{projectId,issueId:source.id},client)))) {
      if (target.explicitAssignee) throw new ApiError(404,'NOT_FOUND','Active assignee not found in project');
      await client.query('UPDATE issues SET assignee_id=NULL WHERE id=$1',[source.id]);
    }
    const current = await this.reader.find(actor,{id:source.id},client);
    const {rows:watchers} = await client.query<{id:string}>('SELECT user_id AS id FROM issue_watchers WHERE issue_id=$1',[source.id]);
    const allowed = await this.access.readersOfIssue({projectId,issueId:source.id},watchers.map(({id})=>id),client);
    if (allowed.length!==watchers.length)
      await client.query('DELETE FROM issue_watchers WHERE issue_id=$1 AND NOT (user_id=ANY($2::uuid[]))',
        [source.id,allowed]);
    if (current.assigneeId && current.assigneeId!==source.assigneeId)
      await client.query('INSERT INTO issue_watchers(issue_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [current.id,current.assigneeId]);
    const changes = [ ...statusChanges,
      ...await this.issues.mapProjectFields(tx,actor,current,extensions),
      ...await this.transitionPolicy.afterStatusEntry(tx,current,actor,true),
    ];
    for (const field of ['projectId','typeId','parentId','priorityId','assigneeId'] as const)
      if (source[field]!==current[field]) changes.push({field,before:source[field],after:current[field]});
    const movedFrom = {projectId:source.projectId,key:source.key,securityLevelId:oldLevel,authorId:source.authorId,assigneeId:source.assigneeId};
    changes.push({field:'key',before:movedFrom,after:{
      projectId,key:current.key,securityLevelId:target.securityLevelId,authorId:current.authorId,assigneeId:current.assigneeId,
    }});
    await recordIssueChanges(tx,current,actor.id,changes);
    tx.publish({type:'issue.updated',payload:{
      projectId,issueId:current.id,actorId:actor.id,fields:[...new Set(changes.map(change => change.field))],movedFrom,
    }});
  }
}

@Controller('issues')
@IssueScopeErrors()
export class IssueMoveController {
  constructor(@Inject(IssueMoves) private readonly moves: IssueMoves) {}

  @Post(':issueKey/move')
  @Require('issue-ops.move','issueKey')
  @HttpCode(200)
  @ApiResponse(issueResponseSchema)
  @ApiAdditionalResponse(409,422)
  move(@Req() req: ActorRequest, @ApiParam('issueKey',issueKeySchema) key: string,
    @ApiDocumentBody(issueOpsMoveSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.moves.move(req.actor,key,req.scope!.projectId!,parse(issueOpsMoveSchema,body));
  }
}

@Controller('projects/:projectId/issue-ops')
export class IssuePlacementController {
  constructor(@Inject(IssueMoves) private readonly moves: IssueMoves) {}

  @Get('placement')
  @Require('issue.view','projectId')
  @ApiResponse(issueOpsPlacementSchema)
  placement(@Req() req: ActorRequest, @ApiQuery(issueOpsPlacementQuerySchema) query: unknown) {
    return this.moves.placement(req.actor,req.scope!.projectId!,parse(issueOpsPlacementQuerySchema,query).typeId);
  }
}
