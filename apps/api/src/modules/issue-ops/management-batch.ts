import {Inject, Injectable} from '@nestjs/common';
import type {Actor, IssueStatus, IssueType} from '@taskcup/shared';
import {AccessService, ApiError, type Transaction} from '../../core';
import {assertHierarchyTypesIdle, lockHierarchyTypes, readHierarchyLevels} from '../../core/issue-hierarchy-configuration';
import {requireLiveMutationToken} from '../../core/token-admission';
import {
  IssueReader, Issues, IssueStatusChanges, IssueTransitionPolicy, recordIssueChangesFrom,
  type IssueChange, type IssueConnection, type ProjectStatusPlacement,
} from '../issues';
import {IssueMoves} from './move';

type BatchProject = {
  projectId: string; targetProjectId: string; lastNumber: number; snapshotLastNumber: number;
  typeMappings: Record<string,string>; securityMappings: Record<string,string|null>;
};

type Item = {
  id: string; projectId: string; key: string; number: number; cursor: number; typeId: string; catalogueId: string;
  level: number; subtask: boolean; invalidHierarchy: boolean; inactive: boolean;
  parentId: string | null; parentProjectId: string | null; parentLevel: number | null;
  externalParentType?: string;
  statusId: string; status: Pick<IssueStatus,'name'|'category'>; resolvedAt: string | null;
  priorityId: string; assigneeId: string | null; authorId: string;
  securityLevelId: string | null; effectiveSecurityLevelId: string | null;
};

const live = 'i.deleted_at IS NULL AND i.archived_at IS NULL';
const invalidHierarchy = () => new ApiError(409,'PROJECT_MIGRATION_INVALID_HIERARCHY','Repair the work item hierarchy before moving it');
const typeRequired = () => new ApiError(409,'PROJECT_MIGRATION_TYPE_REQUIRED','Map source work types to compatible destination work types');
const securityRequired = () => new ApiError(409,'PROJECT_MIGRATION_SECURITY_REQUIRED','Map all occupied security levels from the source project');

const liveProjectItems = `WITH RECURSIVE roots AS MATERIALIZED (
  SELECT i.id,i.parent_id,i.number FROM issues i JOIN issue_types t ON t.id=i.type_id
  WHERE i.project_id=$1 AND i.number>$2 AND i.number<=$3 AND ${live} AND NOT t.subtask
  ORDER BY i.number LIMIT $4
), ancestors(id,parent_id,depth) AS (
  SELECT id,parent_id,0 FROM roots
  UNION ALL
  SELECT i.id,i.parent_id,a.depth+1 FROM ancestors a JOIN issues i ON i.id=a.parent_id
  WHERE i.project_id=$1 AND a.depth<32
) CYCLE id SET cycle USING path,
family AS MATERIALIZED (
  SELECT id,bool_or(cycle OR depth=32) AS invalid FROM ancestors GROUP BY id
  UNION ALL
  SELECT child.id,false FROM (SELECT DISTINCT id FROM ancestors) parents
  CROSS JOIN LATERAL (
    SELECT i.id FROM issues i JOIN issue_types t ON t.id=i.type_id
    WHERE i.parent_id=parents.id AND i.project_id=$1 AND t.subtask AND i.deleted_at IS NULL OFFSET 0
  ) child
), cursor AS (SELECT max(number) AS number FROM roots)
SELECT i.id,i.project_id AS "projectId",p.key||'-'||i.number AS key,i.number,cursor.number AS cursor,
  i.type_id AS "typeId",t.catalogue_id AS "catalogueId",t.hierarchy_level AS level,t.subtask,
  family.invalid AS "invalidHierarchy",NOT (${live}) AS inactive,
  i.parent_id AS "parentId",parent.project_id AS "parentProjectId",pt.hierarchy_level AS "parentLevel",
  i.status_id AS "statusId",jsonb_build_object('name',s.name,'category',s.category) AS status,
  i.resolved_at AS "resolvedAt",i.priority_id AS "priorityId",i.assignee_id AS "assigneeId",
  i.author_id AS "authorId",i.security_level_id AS "securityLevelId",
  effective_issue_security_level(i.security_level_id) AS "effectiveSecurityLevelId"
FROM family JOIN issues i ON i.id=family.id JOIN projects p ON p.id=i.project_id
JOIN issue_types t ON t.id=i.type_id JOIN issue_statuses s ON s.id=i.status_id CROSS JOIN cursor
LEFT JOIN issues parent ON parent.id=i.parent_id LEFT JOIN issue_types pt ON pt.id=parent.type_id
ORDER BY t.hierarchy_level DESC,i.number FOR UPDATE OF i`;

@Injectable()
export class ProjectManagementBatch {
  constructor(@Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueTransitionPolicy) private readonly policy: IssueTransitionPolicy,
    @Inject(IssueStatusChanges) private readonly statuses: IssueStatusChanges,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueMoves) private readonly moves: IssueMoves) {}

  async move(tx: Transaction, actor: Actor, project: BatchProject, size: number) {
    const {client} = tx;
    const {projectId,targetProjectId,lastNumber,snapshotLastNumber} = project;
    for (const id of [projectId,targetProjectId].sort()) await this.policy.lockSchemeForUpdate(id,client);
    // Structural writes take FOR UPDATE on these rows. KEY SHARE excludes
    // them while allowing ordinary creations to advance last_number.
    await client.query('SELECT project_id FROM issue_counters WHERE project_id=ANY($1::uuid[]) ORDER BY project_id FOR KEY SHARE',
      [[projectId,targetProjectId]]);
    await requireLiveMutationToken(client,actor,projectId);
    await requireLiveMutationToken(client,actor,targetProjectId);
    const {rows} = await client.query<Omit<Item,'resolvedAt'> & {resolvedAt:Date|null}>(liveProjectItems,
      [projectId,lastNumber,snapshotLastNumber,size]);
    const items = rows.map(item=>({...item,resolvedAt:item.resolvedAt?.toISOString() ?? null}));
    if (!items.length) {
      const stranded = await client.query(`SELECT 1 FROM issues i JOIN issue_types t ON t.id=i.type_id
        WHERE i.project_id=$1 AND i.number<=$2 AND ${live} AND t.subtask LIMIT 1`,[projectId,snapshotLastNumber]);
      if (stranded.rowCount) throw new ApiError(409,'PROJECT_MIGRATION_INACTIVE_PARENT','Restore the parent before moving its subtask');
      return;
    }
    for (const item of items) {
      if (item.invalidHierarchy) throw invalidHierarchy();
      if (item.inactive)
        throw new ApiError(409,'PROJECT_MIGRATION_INACTIVE_PARENT','Restore the parent or child before moving its work items');
      if (!item.subtask && item.number>snapshotLastNumber)
        throw new ApiError(409,'PROJECT_MIGRATION_PARENT_OUTSIDE_SNAPSHOT','Start a new migration to include the new parent');
    }
    const ids = items.map(item=>item.id);
    await this.lockExternalParents(client,items);
    await this.checkVisibility(client,actor,items);
    const placements = await this.placements(client,actor,project,items);
    await this.moves.clearProjectFields(tx,actor,projectId,ids);
    await this.moves.detachTrashedMoveChildren(client,projectId,ids,true);
    await client.query(`INSERT INTO issue_ops_key_aliases(project_id,number,issue_id)
      SELECT project_id,number,id FROM issues WHERE id=ANY($1::uuid[])`,[ids]);
    // Reserved keys are never reused, even if a later write rolls back the
    // batch. Placement, aliases, history and the cursor still commit together.
    const reservedBefore = await this.statuses.reserveProjectNumbers(targetProjectId,placements.length);
    const placed = await this.statuses.placeInProject(tx,targetProjectId,placements,reservedBefore);
    await this.moves.retainProjectMoveParticipants(client,targetProjectId,ids);
    const changes: Array<IssueChange & {issueId: string}> = [];
    const summaries = await this.reader.projectMoveSummaries(actor,ids,client);
    if (summaries.length!==ids.length) throw new ApiError(404,'NOT_FOUND','Work item not found');
    const newFields = await this.issues.mapProjectFieldsInBatch(tx,actor,summaries);
    const after = new Map(summaries.map(item=>[item.id,item]));
    for (const {source,status:_status,...placement} of placements) {
      const item = after.get(source.id)!;
      const old = source;
      const history = [...placed.get(old.id)!,...(newFields.get(old.id) ?? [])];
      for (const field of ['projectId','typeId','parentId','priorityId','assigneeId'] as const)
        if (old[field]!==item[field]) history.push({field,before:old[field],after:item[field]});
      history.push({field:'key',before:{projectId,key:old.key,securityLevelId:old.effectiveSecurityLevelId,
        authorId:old.authorId,assigneeId:old.assigneeId},after:{projectId:targetProjectId,key:item.key,
        securityLevelId:placement.securityLevelId,authorId:item.authorId,assigneeId:item.assigneeId}});
      changes.push(...history.map(change=>({...change,issueId:item.id})));
    }
    await recordIssueChangesFrom(tx,actor.id,{
      sql:`SELECT h."issueId" AS issue_id,h.field,h.before,h.after FROM jsonb_to_recordset($1::jsonb)
        h("issueId" uuid,field text,before jsonb,after jsonb)`,values:[JSON.stringify(changes)],
    });
    return {count:items.length,cursor:items[0]!.cursor,includedNewChildren:items.filter(item=>item.number>snapshotLastNumber).length};
  }

  private async lockExternalParents(client: IssueConnection, items: Item[]) {
    const external = items.filter(item=>item.parentId && item.parentProjectId!==item.projectId);
    if (!external.length) return;
    const ids = [...new Set(external.map(item=>item.parentId!))];
    const {rows} = await client.query<{id:string;projectId:string;catalogueId:string}>(
      `SELECT i.id,i.project_id AS "projectId",t.catalogue_id AS "catalogueId" FROM issues i
       JOIN issue_types t ON t.id=i.type_id WHERE i.id=ANY($1::uuid[]) AND ${live} ORDER BY i.id FOR SHARE OF i`,[ids]);
    if (rows.length!==ids.length) throw new ApiError(404,'NOT_FOUND','Work item not found');
    const parents = new Map(rows.map(parent=>[parent.id,parent]));
    for (const item of external) {
      const parent = parents.get(item.parentId!)!;
      item.parentProjectId = parent.projectId;
      item.externalParentType = parent.catalogueId;
    }
  }

  private async checkVisibility(client: IssueConnection, actor: Actor, items: Item[]) {
    const ids = items.flatMap(item=>[
      ...(item.securityLevelId ? [item.id] : []),
      ...(item.parentId && item.parentProjectId!==item.projectId ? [item.parentId] : []),
    ]);
    if (!ids.length) return;
    const distinct = [...new Set(ids)];
    const visible = this.access.visibleIssues(actor);
    const {rowCount} = await client.query(`SELECT id FROM (${visible.sql}) readable
      WHERE id=ANY($${visible.values.length+1}::uuid[])`,[...visible.values,distinct]);
    if (rowCount!==distinct.length) throw new ApiError(404,'NOT_FOUND','Work item not found');
  }

  private async placements(client: IssueConnection, actor: Actor, job: BatchProject, items: Item[]) {
    const {projectId,targetProjectId,typeMappings,securityMappings} = job;
    const typeIds = [...new Set(items.map(item=>typeMappings[item.catalogueId]))];
    if (typeIds.includes(undefined)) throw typeRequired();
    const {rows: types} = await client.query<IssueType>(`SELECT id,name,position,epic,subtask,hierarchy_level AS "hierarchyLevel",
      catalogue_id AS "catalogueId",is_default AS "isDefault" FROM issue_types
      WHERE project_id=$1 AND available AND id=ANY($2::uuid[])`,[targetProjectId,typeIds]);
    if (types.length!==typeIds.length) throw typeRequired();
    const externalTypes = [...new Set(items.flatMap(item=>item.externalParentType ? [item.externalParentType] : []))];
    const catalogue = [...new Set([...items.map(item=>item.catalogueId),...types.map(type=>type.catalogueId!),...externalTypes])];
    await lockHierarchyTypes(client,catalogue);
    await assertHierarchyTypesIdle(client,catalogue);
    const externalLevels = await readHierarchyLevels(client,externalTypes);
    const typeById = new Map(types.map(type=>[type.id,type]));
    const templateById = new Map<string,Awaited<ReturnType<IssueTransitionPolicy['placementForType']>>>();
    for (const type of types) templateById.set(type.id,await this.policy.placementForType(targetProjectId,type,client));
    const {rows: priorities} = await client.query<{id: string; is_default: boolean}>(
      'SELECT id,is_default FROM project_issue_priorities WHERE project_id=$1',[targetProjectId]);
    const priorityIds = new Set(priorities.map(priority=>priority.id));
    const fallback = priorities.find(priority=>priority.is_default);
    if (!fallback) throw new ApiError(404,'NOT_FOUND','Issue priority not found');
    const users = [...new Set(items.flatMap(item=>item.assigneeId ? [item.assigneeId] : []))];
    const assignable = await this.access.can(users,'issue.assignable',{projectId:targetProjectId},client);
    const levels = new Set(items.flatMap(item=>item.securityLevelId ? [item.securityLevelId] : []));
    if (levels.size) {
      await this.access.requireProject(actor,'permissions.security',projectId,client);
      await this.access.requireProject(actor,'permissions.security',targetProjectId,client);
      if ([...levels].some(id=>!Object.hasOwn(securityMappings,id))) throw securityRequired();
      const mapped = [...new Set([...levels].flatMap(id=>securityMappings[id] ? [securityMappings[id]] : []))];
      const {rowCount} = await client.query(`SELECT id FROM permission_levels WHERE project_id=$1 AND id=ANY($2::uuid[])
        AND NOT retiring AND principals && permission_subjects($3,$1,$4)`,[targetProjectId,mapped,actor.id,actor.sysadmin]);
      if (rowCount!==mapped.length) throw securityRequired();
    }

    const results = new Map<string,ProjectStatusPlacement & {source: Item}>();
    for (const source of items) {
      const type = typeById.get(typeMappings[source.catalogueId]!)!;
      if (type.hierarchyLevel!==source.level || type.subtask!==source.subtask) throw typeRequired();
      const parentLevel = source.externalParentType ? externalLevels.get(source.externalParentType) : source.parentLevel;
      if ((source.parentId && parentLevel!==source.level+1) || (source.subtask && source.parentProjectId!==projectId))
        throw invalidHierarchy();
      if (source.parentProjectId===projectId && source.parentId && !results.has(source.parentId)) throw invalidHierarchy();
      const {statuses,initialStatusId} = templateById.get(type.id)!;
      const status = statuses.find(status=>status.name===source.status.name && status.category===source.status.category)
        ?? statuses.find(status=>status.category===source.status.category)
        ?? statuses.find(status=>status.id===initialStatusId);
      if (!status) throw new ApiError(404,'NOT_FOUND','Issue status not found');
      const securityLevelId = source.subtask && source.parentId ? results.get(source.parentId)!.securityLevelId
        : source.securityLevelId ? securityMappings[source.securityLevelId] ?? null : null;
      results.set(source.id,{source,status,typeId:type.id,parentId:source.parentId,securityLevelId,
        priorityId:priorityIds.has(source.priorityId) ? source.priorityId : fallback.id,
        assigneeId:source.assigneeId && assignable.has(source.assigneeId) ? source.assigneeId : null});
    }
    return [...results.values()];
  }
}
