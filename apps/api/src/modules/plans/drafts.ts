import {Controller, Get, HttpCode, Inject, Injectable, Post, Req} from '@nestjs/common';
import {
  idSchema, planDraftBatchSchema, planDraftCommitResultSchema, planDraftCommitSchema, planDraftCreateSchema, planDraftCreateResultSchema, planDraftReviewQuerySchema,
  planDraftReviewSchema, planScenarioSchema, planTargetDatesSchema, tokenAllows, type Actor, type Plan,
  type IssueType, type PlanDraftBatch, type PlanDraftCommit, type PlanDraftCreate, type PlanDraftPatch, type PlanDraftReview, type PlanDraftReviewItem,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError, Require, UnscopedParams, parse, visibleIssues, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiDocumentBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {queryPage} from '../../core/pagination';
import {registeredPerson} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {BoardSprints} from '../boards';
import {Issues} from '../issues';
import {validateVersionIds} from '../releases';
import {bumpScenario, requireScenario} from './scenarios';
import {PlanDraftCreations, type DraftCreation} from './draft-creations';
import {visibleDraftCreations} from './draft-preview';
import {Plans, planConflict, planNotFound, publishPlanChange} from './service';
import {PlanWorkItems} from './work-items';
import {rebind} from './work-sql';
import {resolvePlanDraftReviewReferences} from './draft-review-references';

const empty = z.object({}).strict();
const optionsQuery = z.object({scenarioId:idSchema.optional(),projectId:idSchema.optional(),itemId:idSchema.optional()}).strict();
const draftOptions = z.object({
  projects:z.array(z.object({id:idSchema,name:z.string(),key:z.string()})),
  sprints:z.array(z.object({id:idSchema,name:z.string()})),
});
const issueConflict = () => new ApiError(409,'PLAN_ISSUE_CONFLICT','A work item has changed. Review the changes and stage it again.');
const draftUnavailable = () => new ApiError(409,'PLAN_DRAFT_UNAVAILABLE',
  'A work item is outside the plan or a reference is no longer available. Review or discard the draft.');
type ReviewQuery = z.output<typeof planDraftReviewQuerySchema>;
type Snapshot = {id:string; projectId:string; revision:string; fields:PlanDraftPatch; type:IssueType};
type Draft = {issueId:string; base:{revision:string; fields:PlanDraftPatch}; patch:PlanDraftPatch};

function mergePatch(previous: PlanDraftPatch | undefined, next: PlanDraftPatch): PlanDraftPatch {
  if (!next.targetDates) return {...previous,...next};
  return {...previous,...next,targetDates:{...previous?.targetDates,...next.targetDates}};
}

function draftBefore(current: PlanDraftPatch, patch: PlanDraftPatch): PlanDraftPatch {
  const before: PlanDraftPatch = {};
  if ('targetDates' in patch) {
    before.targetDates = {};
    if (patch.targetDates?.start !== undefined) before.targetDates.start = current.targetDates?.start ?? null;
    if (patch.targetDates?.end !== undefined) before.targetDates.end = current.targetDates?.end ?? null;
  }
  for (const key of ['assigneeId','team','storyPoints','originalEstimate','fixVersions','parentId','sprintId'] as const) {
    if (key in patch) Object.assign(before, {[key]:current[key]});
  }
  return before;
}

async function storedDrafts(client: PoolClient, scenarioId: string, ids: readonly string[]) {
  const {rows} = await client.query<Draft>(
    'SELECT issue_id AS "issueId",base,patch FROM plan_drafts WHERE scenario_id=$1 AND issue_id=ANY($2::uuid[]) ORDER BY issue_id',
    [scenarioId,ids],
  );
  return new Map(rows.map(draft => [draft.issueId,draft]));
}

async function readableDraftItems(access:Plans['access'], client:PoolClient, actor:Actor, ids:readonly string[]) {
  if (!ids.length) return new Set<string>();
  const visible = visibleIssues(access,actor,true);
  const {rows} = await client.query<{id:string}>(`
    SELECT i.id FROM (${visible.sql}) i
    WHERE i.deleted_at IS NULL AND i.id=ANY($${visible.values.length+1}::uuid[])`,[...visible.values,ids]);
  return new Set(rows.map(({id}) => id));
}

@Injectable()
export class PlanDrafts {
  constructor(
    @Inject(Plans) private readonly plans: Plans,
    @Inject(PlanWorkItems) private readonly workItems: PlanWorkItems,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(PlanDraftCreations) private readonly creations:PlanDraftCreations,
    @Inject(BoardSprints) private readonly sprints:BoardSprints,
  ) {}

  async create(actor:Actor, planId:string, scenarioId:string, input:PlanDraftCreate) {
    return this.plans.db.transaction(async tx => {
      await lockIssueConfiguration(tx.client);
      const plan = await this.plans.lockForChange(tx,actor,planId);
      const scenario = await requireScenario(tx.client,planId,scenarioId);
      if (scenario.version !== input.version) throw planConflict();
      const id = await this.creations.stage(tx,actor,plan,scenarioId,input);
      const {version} = await bumpScenario(tx.client,scenarioId);
      publishPlanChange(tx,actor,planId,'draftChanged');
      return {id,version};
    });
  }

  async options(actor:Actor, planId:string, input:z.output<typeof optionsQuery>) {
    return this.plans.db.transaction(async ({client}) => {
      const plan = await this.plans.require(actor,planId,client,'edit');
      const scenario = await requireScenario(client,plan.id,input.scenarioId ?? plan.defaultScenarioId);
      const sourceProjects = await this.workItems.sourceProjects(client,actor,plan);
      const grant = this.plans.access.accessibleProjects(actor,'issue.create','action');
      const {rows:projects} = await client.query<{id:string;name:string;key:string}>(
        `SELECT p.id,p.name,p.key FROM projects p JOIN (${grant.sql}) allowed USING(id)
         WHERE p.id=ANY($${grant.values.length+1}::uuid[]) ORDER BY p.name,p.id`,[...grant.values,[...sourceProjects]],
      );
      let projectId = input.projectId?.toLowerCase();
      if (input.itemId) {
        const id = input.itemId.toLowerCase();
        const [creation] = (await this.creations.visible(client,actor,plan,scenario.id,[id])).values();
        if (creation) projectId = creation.projectId;
        else {
          const scope = await this.workItems.workItemScope(client,actor,plan,[id]);
          const {rows:[issue]} = await client.query<{project_id:string}>(`SELECT project_id FROM (${scope.sql}) i`,[...scope.values]);
          if (!issue) throw planNotFound();
          projectId = issue.project_id;
        }
      }
      if (projectId && !sourceProjects.has(projectId)) throw planNotFound();
      const sprints = projectId ? (await this.creations.allowedSprints(client,actor,plan,projectId)).map(({id,name}) => ({id,name})) : [];
      return {projects,sprints};
    });
  }

  async review(actor: Actor, planId: string, scenarioId: string, input: ReviewQuery): Promise<PlanDraftReview> {
    return this.plans.db.transaction(async ({client}) => {
      const plan = await this.plans.require(actor,planId,client);
      const scenario = await requireScenario(client,planId,scenarioId,true);
      const scope = await this.workItems.workItemScope(client,actor,plan);
      const values = [...scope.values];
      const bind = (value:unknown) => '$' + values.push(value);
      const scenarioParam = bind(scenarioId);
      const readable = rebind(visibleIssues(this.plans.access,actor,true),bind);
      const canEdit = plan.canEdit && await this.plans.access.can(actor,'plans.change',{},client,'write');
      const canReadTeams = await this.plans.access.can(actor,'teams.view',{},client,'read');
      const projectGrant = (action: 'issue.edit' | 'issue.assign', alias: string) => {
        if (!canEdit || !tokenAllows(actor,action,true)) return {join:'', allows:'FALSE'};
        const allowed = this.plans.access.issueReadGrantScope(actor,action);
        const offset = values.length;
        values.push(...allowed.values);
        const user = '$' + (offset + 1);
        const sql = allowed.sql.replace(/\$(\d+)/g,(_match,index:string) => '$' + (offset + Number(index)));
        return {
          join:`LEFT JOIN (${sql}) ${alias} ON ${alias}.id=i.project_id`,
          allows:`coalesce(${alias}.general OR ${alias}.author AND i.author_id=${user}
            OR ${alias}.assignee AND i.assignee_id=${user},false)`,
        };
      };
      const redaction = canReadTeams ? '' : " - 'team'";
      const hasVisibleChange = canReadTeams ? '' : "AND d.patch - 'team'<>'{}'::jsonb";
      const edit = projectGrant('issue.edit','editable');
      const assign = projectGrant('issue.assign','assignable');
      const hasCreates = canEdit && (await client.query(
        'SELECT 1 FROM plan_draft_creates WHERE scenario_id=$1 LIMIT 1',[scenarioId],
      )).rowCount;
      const projects = hasCreates ? await this.workItems.sourceProjects(client,actor,plan) : new Set<string>();
      const author = "CASE WHEN u.id IS NOT NULL THEN jsonb_build_object('id',u.id,'name',u.name) END";
      const authorJoin = (column:string) => `LEFT JOIN users u ON u.id=${column} AND ${registeredPerson('u')}`;
      const createGrants = projects.size ? rebind(this.plans.access.accessibleProjects(actor,'issue.create','action'),bind) : '';
      const creates = projects.size ? `UNION ALL
        SELECT c.id,p.key||' · '||c.position,c.issue->>'title','{}'::jsonb,
          ((coalesce(c.issue->'extensions','{}'::jsonb) ${redaction}) -
            ARRAY(SELECT key FROM jsonb_object_keys(coalesce(c.issue->'extensions','{}'::jsonb)) key
              WHERE key NOT IN ('targetDates','team','storyPoints','originalEstimate','fixVersions'))) ||
            jsonb_strip_nulls(jsonb_build_object('parentId',c.issue->'parentId','sprintId',c.sprint_id)),
          '2000-01-01 00:00:00',false,(c.project_id IN (SELECT id FROM (${createGrants}) creatable)),
          'create',false,${author}
        FROM (${visibleDraftCreations(this.plans.access,actor,projects,bind)}) c JOIN projects p ON p.id=c.project_id
        ${authorJoin('c.author_id')}
        WHERE c.scenario_id=${scenarioParam}` : '';
      const hiddenFields = "'{assigneeId,fixVersions}'::text[]";
      const page = await queryPage<PlanDraftReviewItem>(this.plans.db, {
        sql: `SELECT d.issue_id AS "issueId",p.key||'-'||i.number AS key,i.title,
            (CASE WHEN active.id IS NULL THEN (d.base->'fields')-${hiddenFields} ELSE d.base->'fields' END)${redaction} AS before,
            (CASE WHEN active.id IS NULL THEN d.patch-${hiddenFields} ELSE d.patch END)${redaction} AS patch,
            (i.updated_at AT TIME ZONE 'UTC')::text AS revision,
            (d.base->>'revision') IS DISTINCT FROM (i.updated_at AT TIME ZONE 'UTC')::text AS conflict,
            active.id IS NOT NULL AND (${canReadTeams} OR NOT (d.patch ? 'team')) AND
              (NOT (d.patch ? 'assigneeId') OR (${assign.allows})) AND
              (d.patch - 'assigneeId'='{}'::jsonb OR (${edit.allows})) AS "canEdit",
            'update'::text AS "draftKind",active.id IS NULL AS "outsidePlan",${author} AS author
          FROM plan_drafts d
          CROSS JOIN LATERAL (SELECT * FROM (${readable}) v
            WHERE v.id=d.issue_id AND v.deleted_at IS NULL OFFSET 0) i
          JOIN projects p ON p.id=i.project_id
          LEFT JOIN LATERAL (SELECT id FROM (${scope.sql}) v WHERE v.id=d.issue_id OFFSET 0) active ON true
          ${edit.join} ${assign.join} ${authorJoin('d.author_id')}
          WHERE d.scenario_id=${scenarioParam} ${hasVisibleChange}
            AND (active.id IS NOT NULL OR ${canEdit})
          ${creates}`,
        values, cursorContext:'plans/drafts/' + actor.id + '/' + planId + '/' + scenarioId + '/' + scenario.version,
      }, input, {keys:[{column:'key'}], id:{column:'issueId'}},client);
      await resolvePlanDraftReviewReferences(client,this.plans.access,this.workItems,actor,plan,scenario.id,projects,page.items);
      return {version:scenario.version,...page};
    });
  }

  private async lockItems(client: PoolClient, actor: Actor, plan: Plan, ids: readonly string[], committing = false) {
    if (!ids.length) return new Map<string,Snapshot>();
    const unavailable = async () => {
      if (committing && (await readableDraftItems(this.plans.access,client,actor,ids)).size === ids.length)
        throw draftUnavailable();
      throw planNotFound();
    };
    const scope = await this.workItems.workItemScope(client,actor,plan,ids);
    const {rows: projects} = await client.query<{projectId:string; count:number}>(
      `SELECT project_id AS "projectId",count(*)::int AS count FROM (${scope.sql}) selected GROUP BY project_id ORDER BY project_id`,
      scope.values,
    );
    if (projects.reduce((count, project) => count + project.count,0) !== ids.length) await unavailable();
    for (const {projectId} of projects) {
      await lockProjectIssueConfiguration(client,projectId);
      await this.plans.access.lockProjectArchive(client,projectId);
      await requireLiveMutationToken(client,actor,projectId);
    }
    await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[ids]);
    const lockedScope = await this.workItems.workItemScope(client,actor,plan,ids);
    const {rows} = await client.query<Snapshot>(
      `SELECT i.id,i.project_id AS "projectId",(i.updated_at AT TIME ZONE 'UTC')::text AS revision,
          jsonb_build_object('id',t.id,'hierarchyLevel',t.hierarchy_level,'subtask',t.subtask,'epic',t.epic) AS type,
          jsonb_build_object('targetDates',jsonb_build_object('start',i.target_start,'end',i.target_end),
            'team',i.team_id,'storyPoints',i.story_points,'originalEstimate',i.worklog_original,'assigneeId',i.assignee_id,
            'parentId',i.parent_id,'sprintId',i.board_sprint_id,
            'fixVersions',coalesce((
              SELECT jsonb_agg(v.version_id ORDER BY v.version_id) FROM release_issue_versions v
              WHERE v.issue_id=i.id AND v.field='fixVersions'
            ),'[]'::jsonb)) AS fields
       FROM (${lockedScope.sql}) i JOIN issue_types t ON t.id=i.type_id ORDER BY i.id`, lockedScope.values,
    );
    if (rows.length !== ids.length) await unavailable();
    const projectsLocked = new Set(projects.map(({projectId}) => projectId));
    if (rows.some(({projectId}) => !projectsLocked.has(projectId))) throw issueConflict();
    return new Map(rows.map(row => [row.id,row]));
  }

  private async validatePatch(client: PoolClient, actor: Actor, plan:Plan, scenario:string, issue: Snapshot, patch: PlanDraftPatch) {
    const {id,projectId,fields} = issue;
    const {assigneeId,targetDates,parentId,sprintId,...extensions} = patch;
    if (targetDates || parentId !== undefined || sprintId !== undefined || Object.keys(extensions).length > 0)
      await this.plans.access.requireProject(actor,'issue.edit',projectId,client,id,'write');
    if (parentId !== undefined) await this.creations.validateParent(client,actor,plan,scenario,projectId,issue.type,parentId);
    if (sprintId !== undefined) {
      if (issue.type.subtask) throw new ApiError(400,'SUBTASK_SPRINT_INHERITED','Subtasks inherit the parent sprint');
      await this.plans.access.requireProject(actor,'board.rank',projectId,client,undefined,'write');
      if (sprintId) await this.creations.sprintBoard(client,actor,plan,projectId,sprintId,id);
    }
    if (assigneeId !== undefined) {
      await this.plans.access.requireProject(actor,'issue.assign',projectId,client,id,'write');
      if (assigneeId && !(await this.plans.access.can(
        {id:assigneeId,sysadmin:false,sessionId:''},'issue.assignable',{projectId},client,
      ))) throw planNotFound();
    }
    if (targetDates) {
      const {start,end} = {...fields.targetDates,...targetDates};
      if (start && end && start > end)
        throw new ApiError(400,'INVALID_INPUT','Target start must be on or before target end');
    }
    if (extensions.team !== undefined) {
      if (!await this.plans.access.can(actor,'teams.view',{},client,'read')) throw planNotFound();
      if (extensions.team && !(await client.query(
        'SELECT 1 FROM teams WHERE id=$1 AND archived_at IS NULL',[extensions.team],
      )).rowCount) throw planNotFound();
    }
    if (extensions.fixVersions) await validateVersionIds(client,projectId,extensions.fixVersions,fields.fixVersions);
  }

  async stage(actor: Actor, planId: string, scenarioId: string, input: PlanDraftBatch) {
    return this.plans.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      const plan = await this.plans.lockForChange(tx,actor,planId);
      const scenario = await requireScenario(client,planId,scenarioId);
      if (scenario.version !== input.version) throw planConflict();
      const values = input.edits.map(({issueId}) => issueId);
      const creates = await this.creations.visible(client,actor,plan,scenarioId,values);
      const existingIds = values.filter(id => !creates.has(id));
      const previous = await storedDrafts(client,scenarioId,existingIds);
      const removed = input.edits.filter(({issueId,patch}) => !patch && previous.has(issueId)).map(({issueId}) => issueId);
      const readable = await readableDraftItems(this.plans.access,client,actor,removed);
      if (readable.size !== removed.length) throw planNotFound();
      const issues = await this.lockItems(client,actor,plan,existingIds.filter(id => !readable.has(id)));
      const changed: Draft[] = [];
      const deletedCreates:string[] = [];
      let modifiedCreates = false;
      for (const {issueId,revision,patch} of input.edits) {
        const creation = creates.get(issueId);
        if (creation) {
          if (patch) {
            await this.creations.requireProject(client,actor,plan,creation.projectId);
            await this.updateCreation(client,actor,plan,scenarioId,creation,patch);
            modifiedCreates = true;
          } else deletedCreates.push(issueId);
          continue;
        }
        if (!patch) continue;
        const item = issues.get(issueId)!;
        const existing = previous.get(issueId);
        if (revision !== item.revision || (existing && existing.base.revision !== revision)) throw issueConflict();
        const merged = mergePatch(existing?.patch,patch);
        await this.validatePatch(client,actor,plan,scenarioId,item,merged);
        changed.push({issueId,patch:merged,base:{revision,fields:draftBefore(item.fields,merged)}});
      }
      if (!changed.length && !removed.length && !deletedCreates.length && !modifiedCreates) return scenario;
      if (deletedCreates.length) await this.removeCreations(client,scenarioId,deletedCreates);
      if (removed.length) await client.query(
        'DELETE FROM plan_drafts WHERE scenario_id=$1 AND issue_id=ANY($2::uuid[])',[scenarioId,removed],
      );
      if (changed.length) await client.query(
        `INSERT INTO plan_drafts(scenario_id,issue_id,base,patch,author_id)
         SELECT $1,d."issueId",d.base,d.patch,$3 FROM jsonb_to_recordset($2::jsonb) AS d("issueId" uuid,base jsonb,patch jsonb)
         ON CONFLICT(scenario_id,issue_id) DO UPDATE SET base=excluded.base,patch=excluded.patch,author_id=excluded.author_id`,
        [scenarioId,JSON.stringify(changed),actor.id],
      );
      publishPlanChange(tx,actor,planId,'draftChanged');
      return bumpScenario(client,scenarioId);
    });
  }

  private async updateCreation(client:PoolClient,actor:Actor,plan:Plan,scenario:string,creation:DraftCreation,patch:PlanDraftPatch) {
    const {parentId,assigneeId,sprintId,...extensionPatch} = patch;
    const extensions = {...creation.issue.extensions,...extensionPatch};
    if (extensionPatch.targetDates) extensions.targetDates = {
      ...planTargetDatesSchema.partial().parse(creation.issue.extensions?.targetDates ?? {}),...extensionPatch.targetDates,
    };
    const issue = await this.creations.validateFields(client,actor,creation.projectId,{
      ...creation.issue,...(parentId !== undefined && {parentId}),...(assigneeId !== undefined && {assigneeId}),extensions,
    });
    const {rows:[type]} = await client.query<IssueType>(
      'SELECT id,subtask,epic,hierarchy_level AS "hierarchyLevel" FROM issue_types WHERE id=$1 AND available',[issue.typeId],
    );
    if (!type) throw planNotFound();
    await this.creations.validateParent(client,actor,plan,scenario,creation.projectId,type,issue.parentId ?? null);
    if (sprintId) {
      if (type.subtask) throw new ApiError(400,'SUBTASK_SPRINT_INHERITED','Subtasks inherit the parent sprint');
      await this.creations.sprintBoard(client,actor,plan,creation.projectId,sprintId);
    }
    await client.query('UPDATE plan_draft_creates SET issue=$3,sprint_id=$4 WHERE scenario_id=$1 AND id=$2',[
      scenario,creation.id,issue,sprintId === undefined ? creation.sprintId : sprintId,
    ]);
  }

  private async removeCreations(client:PoolClient,scenario:string,ids:string[]) {
    // Keep child drafts visible and editable so they can be reparented before save.
    await client.query(`UPDATE plan_draft_creates SET issue=issue-'parentId'
      WHERE scenario_id=$1 AND (issue->>'parentId')::uuid=ANY($2::uuid[]) AND NOT id=ANY($2::uuid[])`,[scenario,ids]);
    await client.query(`UPDATE plan_drafts SET patch=patch-'parentId',base=base #- '{fields,parentId}'
      WHERE scenario_id=$1 AND (patch->>'parentId')::uuid=ANY($2::uuid[])`,[scenario,ids]);
    await client.query("DELETE FROM plan_drafts WHERE scenario_id=$1 AND patch='{}'::jsonb",[scenario]);
    await client.query('DELETE FROM plan_draft_creates WHERE scenario_id=$1 AND id=ANY($2::uuid[])',[scenario,ids]);
  }

  async commit(actor: Actor, planId: string, scenarioId: string, input: PlanDraftCommit) {
    return this.plans.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      const plan = await this.plans.lockForChange(tx,actor,planId);
      const scenario = await requireScenario(client,planId,scenarioId);
      if (scenario.version !== input.version) throw planConflict();
      const creations = await this.creations.visible(client,actor,plan,scenarioId,input.issueIds);
      const existingIds = input.issueIds.filter(id => !creations.has(id));
      const drafts = await storedDrafts(client,scenarioId,existingIds);
      if (drafts.size !== existingIds.length) throw planNotFound();
      await this.sprints.lockForMove(tx,[...creations.values()].map(draft => draft.sprintId)
        .concat([...drafts.values()].map(draft => draft.patch.sprintId ?? null)),existingIds);
      const issues = await this.lockItems(client,actor,plan,existingIds,true);
      if ([...drafts].some(([id,{base}]) => issues.get(id)?.revision !== base.revision)) throw issueConflict();
      const parentIds = [...creations.values()].map(draft => draft.issue.parentId)
        .concat([...drafts.values()].map(draft => draft.patch.parentId))
        .filter((id):id is string => !!id && !creations.has(id));
      if ((await this.creations.visible(client,actor,plan,scenarioId,parentIds)).size)
        throw new ApiError(409,'PLAN_DRAFT_PARENT_REQUIRED','Select the draft parent before saving this work item');
      const parents = [...new Set(parentIds)];
      if ((await this.workItems.scopedIssueIds(client,actor,plan,parents)).size !== parents.length) throw draftUnavailable();
      try {
        const created = new Map<string,string>();
        const create = async (draft:DraftCreation):Promise<string> => {
          const existing = created.get(draft.id);
          if (existing) return existing;
          const parent = draft.issue.parentId;
          const staged = parent && creations.get(parent);
          const id = await this.creations.commit(tx,actor,plan,draft,staged ? await create(staged) : parent);
          created.set(draft.id,id);
          return id;
        };
        for (const draft of creations.values()) await create(draft);
        for (const {issueId,patch} of drafts.values()) {
          await this.validatePatch(client,actor,plan,scenarioId,issues.get(issueId)!,patch);
          const {assigneeId,parentId,sprintId,...extensions} = patch;
          if (assigneeId !== undefined || parentId !== undefined || Object.keys(extensions).length)
            await this.issues.update(actor,{id:issueId},{
              ...(assigneeId !== undefined && {assigneeId}),
              ...(parentId !== undefined && {parentId:parentId && (created.get(parentId) ?? parentId)}),
              ...(Object.keys(extensions).length > 0 && {extensions}),
            });
          const {projectId,fields} = issues.get(issueId)!;
          if (sprintId !== undefined) await this.creations.assign(tx,actor,plan,issueId,projectId,sprintId,fields.sprintId ?? null);
        }
        for (const [from,to] of created) {
          await client.query(`UPDATE plan_draft_creates SET issue=jsonb_set(issue,'{parentId}',to_jsonb($3::uuid))
            WHERE scenario_id=$1 AND (issue->>'parentId')::uuid=$2`,[scenarioId,from,to]);
          await client.query(`UPDATE plan_drafts SET patch=jsonb_set(patch,'{parentId}',to_jsonb($3::uuid))
            WHERE scenario_id=$1 AND (patch->>'parentId')::uuid=$2`,[scenarioId,from,to]);
        }
      } catch (error) {
        if (error instanceof ApiError && error.getStatus() === 404) throw draftUnavailable();
        throw error;
      }
      await client.query('DELETE FROM plan_drafts WHERE scenario_id=$1 AND issue_id=ANY($2::uuid[])',[scenarioId,input.issueIds]);
      if (creations.size) await this.removeCreations(client,scenarioId,[...creations.keys()]);
      const {version} = await bumpScenario(client,scenarioId);
      publishPlanChange(tx,actor,planId,'committed');
      return {version,committed:drafts.size+creations.size};
    });
  }
}

@Controller('plans/:planId')
@Require('plans.view')
export class PlanDraftOptionsController {
  constructor(@Inject(PlanDrafts) private readonly drafts:PlanDrafts) {}

  @Get('draft-options')
  @UnscopedParams('planId')
  @ApiResponse(draftOptions)
  @ApiAdditionalResponse(400,403,404)
  options(@Req() req:ActorRequest,@ApiParam('planId',idSchema) id:unknown,@ApiQuery(optionsQuery) query:unknown) {
    return this.drafts.options(req.actor,parse(idSchema,id),parse(optionsQuery,query));
  }
}

@Controller('plans/:planId/scenarios/:scenarioId/drafts')
@Require('plans.view')
export class PlanDraftsController {
  constructor(@Inject(PlanDrafts) private readonly drafts: PlanDrafts) {}

  @Get()
  @UnscopedParams('planId','scenarioId')
  @ApiResponse(planDraftReviewSchema)
  @ApiAdditionalResponse(400,404)
  review(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown, @ApiParam('scenarioId',idSchema) scenarioId: unknown,
    @ApiQuery(planDraftReviewQuerySchema) query: unknown) {
    return this.drafts.review(req.actor,parse(idSchema,planId),parse(idSchema,scenarioId),parse(planDraftReviewQuerySchema,query));
  }

  @Post()
  @UnscopedParams('planId','scenarioId')
  @Require('plans.change')
  @ApiResponse(planScenarioSchema)
  @ApiAdditionalResponse(400,403,404,409)
  stage(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown, @ApiParam('scenarioId',idSchema) scenarioId: unknown,
    @ApiBody(planDraftBatchSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.drafts.stage(req.actor,parse(idSchema,planId),parse(idSchema,scenarioId),parse(planDraftBatchSchema,body));
  }

  @Post('commit')
  @UnscopedParams('planId','scenarioId')
  @Require('plans.change')
  @HttpCode(200)
  @ApiResponse(planDraftCommitResultSchema)
  @ApiAdditionalResponse(400,403,404,409)
  commit(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown, @ApiParam('scenarioId',idSchema) scenarioId: unknown,
    @ApiBody(planDraftCommitSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.drafts.commit(req.actor,parse(idSchema,planId),parse(idSchema,scenarioId),parse(planDraftCommitSchema,body));
  }

  @Post('create')
  @UnscopedParams('planId','scenarioId')
  @Require('plans.change')
  @ApiResponse(planDraftCreateResultSchema)
  @ApiAdditionalResponse(400,403,404,409)
  create(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown, @ApiParam('scenarioId',idSchema) scenarioId: unknown,
    @ApiDocumentBody(planDraftCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.drafts.create(req.actor,parse(idSchema,planId),parse(idSchema,scenarioId),parse(planDraftCreateSchema,body));
  }
}
