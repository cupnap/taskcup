import {Controller, Get, Inject, Injectable, Put, Req, UseFilters} from '@nestjs/common';
import {
  idSchema, planPlanningInputSchema, planPlanningSchema, tokenAllows,
  type Actor, type Plan, type PlanPlanning, type PlanPlanningInput,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {admittedAccount} from '../../core/selectable-people';
import {ClientSignal, QueryBusyFilter, QueryExecution} from '../query';
import {z} from 'zod';
import {Plans, planConflict, planNotFound, publishPlanChange} from './service';
import {PlanWorkItems} from './work-items';

type Snapshot = Pick<PlanPlanning,'teams'|'iterations'|'allocations'|'releases'>;
const empty = z.object({}).strict();
const blank = {teams:[],iterations:[],allocations:[],releases:[]} satisfies Snapshot;

function visibleId(ids: Set<string>, id: string | null) {
  return !id || ids.has(id.toLowerCase());
}

type Removals = NonNullable<PlanPlanningInput['removed']>;

function editRows<T extends {id:string}>(
  saved:T[], shown:T[], submitted:T[], removed:string[] = [],
  edit:(row:T,previous?:T) => T = row => row,
) {
  const visible = new Set(shown.map(row => row.id));
  const rows = new Map(saved.map(row => [row.id,row]));
  for (const id of removed) {
    if (!visible.has(id)) throw planNotFound();
    rows.delete(id);
  }
  for (const row of submitted) {
    const previous = rows.get(row.id);
    if (previous && !visible.has(row.id)) throw planNotFound();
    rows.set(row.id,edit(row,previous));
  }
  return [...rows.values()];
}

function linkRemovals<T extends {id:string}>(
  removals:Removals['teamIssues'], shown:T[], links:(row:T) => readonly string[] | undefined,
) {
  const deleted = new Map<string,Set<string>>();
  if (!removals?.length) return deleted;
  const byParent = new Map(shown.map(row => [row.id,new Set(links(row))]));
  for (const {parentId,ids} of removals) {
    const visible = byParent.get(parentId);
    const targets = deleted.get(parentId) ?? new Set<string>();
    for (const id of ids) {
      if (!visible?.has(id)) throw planNotFound();
      targets.add(id);
    }
    deleted.set(parentId,targets);
  }
  return deleted;
}

function applyPlanningEdit(saved:Snapshot, shown:Snapshot, submitted:Snapshot, removed:Removals = {}):Snapshot {
  const teamIssues = linkRemovals(removed.teamIssues,shown.teams,row => row.issueIds);
  const releaseIssues = linkRemovals(removed.releaseIssues,shown.releases,row => row.issueIds);
  const releaseVersions = linkRemovals(removed.releaseVersions,shown.releases,row => row.versionIds);
  const assignments = new Map(submitted.teams.flatMap(row => (row.issueIds ?? []).map(id => [id,row.id] as const)));
  const union = (before?:string[],after?:string[]) => [...new Set([...(before ?? []),...(after ?? [])])];
  const mergeAssignments = <T extends {issueIds?:string[]}>(row:T,previous?:T):T =>
    row.issueIds || previous?.issueIds ? {...row,issueIds:union(previous?.issueIds,row.issueIds)} : row;
  const teams = editRows(saved.teams,shown.teams,submitted.teams,removed.teams,mergeAssignments)
    .map(row => row.issueIds ? {...row,issueIds:row.issueIds.filter(id =>
      !teamIssues.get(row.id)?.has(id) && (!assignments.has(id) || assignments.get(id) === row.id))} : row);
  const teamIds = new Set(teams.map(row => row.id));
  const iterations = editRows(saved.iterations,shown.iterations,submitted.iterations,removed.iterations)
    .filter(row => teamIds.has(row.teamId));
  const iterationIds = new Set(iterations.map(row => row.id));
  const allocations = editRows(saved.allocations,shown.allocations,submitted.allocations,removed.allocations)
    .filter(row => iterationIds.has(row.iterationId));
  const releases = editRows(saved.releases,shown.releases,submitted.releases,removed.releases,
    (row,previous) => ({...mergeAssignments(row,previous),versionIds:union(previous?.versionIds,row.versionIds)}))
    .map(row => ({...row,versionIds:row.versionIds.filter(id => !releaseVersions.get(row.id)?.has(id)),
      ...(row.issueIds && {issueIds:row.issueIds.filter(id => !releaseIssues.get(row.id)?.has(id))})}));
  return {teams,iterations,allocations,releases};
}

async function removeDeletedReferences(client: PoolClient, snapshot: Snapshot): Promise<Snapshot> {
  const sprintIds = snapshot.iterations.flatMap(({sprintId}) => sprintId ? [sprintId] : []);
  const sprints = new Set(sprintIds.length ? (await client.query<{id:string}>(
    'SELECT id FROM board_sprints WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL', [sprintIds],
  )).rows.map(({id}) => id) : []);
  const iterations = snapshot.iterations.filter(({sprintId}) => visibleId(sprints,sprintId));
  const iterationIds = new Set(iterations.map(({id}) => id));
  const assigned = [...snapshot.teams,...snapshot.releases].flatMap(({issueIds}) => issueIds ?? []);
  const issueIds = [...new Set([...assigned,...snapshot.allocations.flatMap(({issueId}) => issueId ? [issueId] : [])])];
  const issues = new Set(issueIds.length ? (await client.query<{id:string}>(
    // Trash is reversible, so only a purged issue drops out of the snapshot.
    'SELECT id FROM issues WHERE id=ANY($1::uuid[])', [issueIds],
  )).rows.map(({id}) => id) : []);
  const retainAssignments = <T extends {issueIds?:string[]},>(row:T):T =>
    row.issueIds ? {...row,issueIds:row.issueIds.filter(id => issues.has(id))} : row;
  return {
    teams:snapshot.teams.map(retainAssignments),
    releases:snapshot.releases.map(retainAssignments),
    iterations,
    allocations:snapshot.allocations.filter(({iterationId,issueId}) =>
      iterationIds.has(iterationId) && visibleId(issues,issueId)),
  };
}

const collectionLimits = {teams:100,iterations:1000,allocations:5000,releases:100} as const;

function validatePlanningEdit(current:Snapshot, next:Snapshot) {
  const issues:z.ZodIssue[] = [];
  // Restored visibility can expand a collection without an edit. Apply the
  // quota to growth from the current visible projection.
  const limit = (path:(string|number)[], count:number, previous:number, maximum:number) => {
    if (count > Math.max(previous,maximum))
      issues.push({code:'too_big',origin:'array',path,maximum,inclusive:true,message:'Planning limit exceeded'});
  };
  for (const field of ['teams','iterations','allocations','releases'] as const)
    limit([field],next[field].length,current[field].length,collectionLimits[field]);
  for (const field of ['teams','releases'] as const) {
    const previous = new Map(current[field].map(row => [row.id,row]));
    for (const [index,row] of next[field].entries()) {
      const old = previous.get(row.id);
      limit([field,index,'issueIds'],row.issueIds?.length ?? 0,old?.issueIds?.length ?? 0,500);
      if ('versionIds' in row)
        limit([field,index,'versionIds'],row.versionIds.length,old && 'versionIds' in old ? old.versionIds.length : 0,100);
    }
  }
  const previous = new Map(current.iterations.map(row => [row.id,row]));
  const endByTeam = new Map<string,{any:string;changed:string}>();
  for (const row of [...next.iterations].sort((a,b) => a.start.localeCompare(b.start))) {
    const {id,teamId,start,end} = row;
    const old = previous.get(id);
    const changed = old?.teamId !== teamId || old.start !== start || old.end !== end;
    const latest = endByTeam.get(teamId) ?? {any:'',changed:''};
    // A sprint can return with dates that overlap a planning iteration.
    // Reject new overlaps while allowing edits that leave those dates intact.
    if ((changed ? latest.any : latest.changed) >= start) {
      issues.push({code:'custom',path:['iterations'],message:'Team iterations must not overlap'});
      break;
    }
    if (end > latest.any) latest.any = end;
    if (changed && end > latest.changed) latest.changed = end;
    endByTeam.set(teamId,latest);
  }
  if (issues.length) throw new z.ZodError(issues);
}

@Injectable()
export class PlanResources {
  constructor(
    @Inject(Plans) private readonly plans: Plans,
    @Inject(PlanWorkItems) private readonly workItems: PlanWorkItems,
    @Inject(QueryExecution) private readonly execution: QueryExecution,
  ) {}

  private async visibleResources(actor: Actor, plan: Plan, snapshot: Snapshot, client: PoolClient) {
    const {access} = this.plans;
    const boardSources = plan.sources.filter(({kind}) => kind === 'board');
    const boards = new Set((await this.plans.readableSources(actor,boardSources,client)).map(({id}) => id.toLowerCase()));
    const directoryAllowed = await access.can(actor,'teams.view',{},client,'read');
    const referencedTeams = snapshot.teams.flatMap(({teamId}) => teamId ? [teamId] : []);
    const teams = new Set(directoryAllowed && referencedTeams.length ? (await client.query<{id:string}>(
      'SELECT id FROM teams WHERE id=ANY($1::uuid[]) AND archived_at IS NULL', [referencedTeams],
    )).rows.map(({id}) => id) : []);
    const referencedPeople = snapshot.allocations.map(({personId}) => personId);
    const people = directoryAllowed && referencedPeople.length ? (await client.query<{id:string;name:string}>(
      `SELECT u.id,u.name FROM users u WHERE u.id=ANY($1::uuid[]) AND ${admittedAccount('u')}
       AND NOT EXISTS (SELECT FROM policy_guests g WHERE g.user_id=u.id)`, [referencedPeople],
    )).rows : [];
    const personIds = new Set(people.map(({id}) => id));
    const epicIds = snapshot.allocations.flatMap(({issueId}) => issueId ? [issueId] : []);
    const assigned = [...snapshot.teams,...snapshot.releases].flatMap(({issueIds}) => issueIds ?? []);
    const scoped = await this.workItems.scopedIssueIds(client,actor,plan,[...new Set([...epicIds,...assigned])]);
    const scopedEpics = epicIds.filter(id => scoped.has(id));
    const issues = new Set(scopedEpics.length ? (await client.query<{id:string}>(
      `SELECT i.id FROM issues i JOIN issue_types t ON t.id=i.type_id AND t.hierarchy_level>=1
       WHERE i.id=ANY($1::uuid[])`, [scopedEpics],
    )).rows.map(({id}) => id) : []);
    const visibleAssignments = (refs?: string[]) => refs ? {issueIds:refs.filter(id => scoped.has(id))} : {};

    const visibleTeams = snapshot.teams.filter(team => visibleId(teams,team.teamId) && visibleId(boards,team.boardId))
      .map(team => ({...team,...visibleAssignments(team.issueIds)}));
    const visibleTeamIds = new Set(visibleTeams.map(({id}) => id.toLowerCase()));
    const referencedSprints = snapshot.iterations.flatMap(({sprintId}) => sprintId ? [sprintId] : []);
    const {rows:sprints} = referencedSprints.length ? await client.query<{id:string;board_id:string;name:string;start:string|null;end:string|null}>(
      `SELECT id,board_id,name,start_date::text AS start,end_date::text AS "end"
       FROM board_sprints WHERE id=ANY($1::uuid[]) AND board_id=ANY($2::uuid[]) AND deleted_at IS NULL`,
      [referencedSprints,[...boards]],
    ) : {rows:[]};
    const sprintsById = new Map(sprints.map(sprint => [sprint.id,sprint]));
    const teamsById = new Map(visibleTeams.map(team => [team.id.toLowerCase(),team]));
    const iterations = snapshot.iterations.flatMap(iteration => {
      if (!visibleTeamIds.has(iteration.teamId.toLowerCase())) return [];
      if (!iteration.sprintId) return [iteration];
      const sprint = sprintsById.get(iteration.sprintId.toLowerCase());
      const team = teamsById.get(iteration.teamId.toLowerCase());
      if (sprint?.board_id !== team?.boardId?.toLowerCase() || !sprint?.start || !sprint.end) return [];
      return [{...iteration,name:sprint.name,start:sprint.start,end:sprint.end}];
    });
    const iterationIds = new Set(iterations.map(({id}) => id.toLowerCase()));
    const allocations = snapshot.allocations.filter(({iterationId,personId,issueId}) =>
      iterationIds.has(iterationId.toLowerCase()) && visibleId(personIds,personId) && visibleId(issues,issueId));
    const referencedVersions = snapshot.releases.flatMap(({versionIds}) => versionIds);
    const projects = access.accessibleProjects(actor,'project.view','read');
    const versions = referencedVersions.length ? (await client.query<NonNullable<PlanPlanning['versions']>[number]>(
      `SELECT v.id,v.name,p.key AS "projectKey",v.start_date::text AS start,v.release_date::text AS "end",v.released
       FROM release_versions v JOIN projects p ON p.id=v.project_id AND NOT p.archived
       WHERE v.project_id IN (SELECT id FROM (${projects.sql}) visible_projects)
         AND v.id=ANY($${projects.values.length+1}::uuid[])`, [...projects.values,referencedVersions],
    )).rows : [];
    const availableVersions = new Set(versions.map(({id}) => id));
    // A release belongs to the plan. Hiding it with its last readable version
    // would reveal that an unreadable version remains linked.
    const releases = snapshot.releases.map(release => ({
      ...release,versionIds:release.versionIds.filter(id => availableVersions.has(id)),...visibleAssignments(release.issueIds),
    }));
    const allocatedPeople = new Set(allocations.map(({personId}) => personId));
    return {snapshot:{teams:visibleTeams,iterations,allocations,releases},
      people:people.filter(({id}) => allocatedPeople.has(id)),versions};
  }

  get(actor: Actor, id: string, signal?: AbortSignal) {
    return this.execution.run(actor,async client => {
      const plan = await this.plans.require(actor,id,client);
      const {rows:[saved]} = await client.query<{snapshot: Snapshot}>(
        'SELECT snapshot FROM plan_planning_resources WHERE plan_id=$1', [id],
      );
      const {snapshot,people,versions} = await this.visibleResources(actor,plan,saved?.snapshot ?? blank,client);
      return {version:plan.version,canManage:plan.canManage && tokenAllows(actor,'plans.change',true),...snapshot,people,versions};
    }, 'interactive',signal);
  }

  async replace(actor: Actor, id: string, input: PlanPlanningInput) {
    const {version,removed,...snapshot} = input;
    return this.plans.db.transaction(async tx => {
      const plan = await this.plans.lockForChange(tx,actor,id,'manage');
      if (plan.version !== version) throw planConflict();
      const {client} = tx;
      const proposed = await this.visibleResources(actor,plan,snapshot,client);
      const {snapshot:readable} = proposed;
      if (Object.keys(readable).some(key => {
        const field = key as keyof Snapshot;
        return readable[field].length !== snapshot[field].length;
      }) || readable.releases.some((release,index) => release.versionIds.length !== snapshot.releases[index]!.versionIds.length) ||
        (['teams','releases'] as const).some(field => readable[field].some(({issueIds},index) =>
          issueIds?.length !== snapshot[field][index]!.issueIds?.length)))
        throw planNotFound();
      const {rows:[current]} = await client.query<{snapshot: Snapshot}>(
        'SELECT snapshot FROM plan_planning_resources WHERE plan_id=$1', [id],
      );
      const saved = current && await removeDeletedReferences(client,current.snapshot);
      const shown = saved ? (await this.visibleResources(actor,plan,saved,client)).snapshot : blank;
      const merged = applyPlanningEdit(saved ?? blank,shown,readable,removed);
      const result = saved ? await this.visibleResources(actor,plan,merged,client) : proposed;
      validatePlanningEdit(shown,result.snapshot);
      await client.query(
        `INSERT INTO plan_planning_resources(plan_id,snapshot) VALUES($1,$2)
         ON CONFLICT(plan_id) DO UPDATE SET snapshot=excluded.snapshot`, [id,merged],
      );
      await client.query('UPDATE plans SET version=version+1,updated_at=clock_timestamp() WHERE id=$1', [id]);
      publishPlanChange(tx,actor,id,'planningChanged');
      return {version:version+1,canManage:true,...result.snapshot,people:result.people,versions:result.versions};
    });
  }
}

@Controller('plans/:planId/planning')
@Require('plans.view')
@UseFilters(QueryBusyFilter)
export class PlanResourcesController {
  constructor(@Inject(PlanResources) private readonly resources: PlanResources) {}

  @Get()
  @UnscopedParams('planId')
  @ApiResponse(planPlanningSchema)
  @ApiAdditionalResponse(400,404,429)
  get(@Req() req:ActorRequest,@ApiParam('planId',idSchema) id:unknown,@ApiQuery(empty) query:unknown,
    @ClientSignal() signal:AbortSignal) {
    parse(empty,query);
    return this.resources.get(req.actor,parse(idSchema,id),signal);
  }

  @Put()
  @UnscopedParams('planId')
  @Require('plans.change')
  @ApiResponse(planPlanningSchema)
  @ApiAdditionalResponse(400,404,409)
  replace(@Req() req:ActorRequest,@ApiParam('planId',idSchema) id:unknown,
    @ApiBody(planPlanningInputSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.resources.replace(req.actor,parse(idSchema,id),parse(planPlanningInputSchema,body));
  }
}
