import {Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post, Req} from '@nestjs/common';
import {
  idSchema, pageResultSchema, pageSchema, planScenarioCreateSchema, planScenarioSchema, planScenarioUpdateSchema,
  planVersionQuerySchema, type Actor, type PlanScenario,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError, Require, UnscopedParams, parse, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';
import {Plans, planConflict, planNotFound, publishPlanChange} from './service';
import {visibleDraftCreations} from './draft-preview';
import {PlanWorkItems} from './work-items';

const columns = 'id,name,is_default AS "isDefault",version,color';
const empty = z.object({}).strict();
type PageInput = z.output<typeof pageSchema>;
type Create = z.output<typeof planScenarioCreateSchema>;
type Update = z.output<typeof planScenarioUpdateSchema>;

export async function requireScenario(client: Pick<PoolClient,'query'>, planId: string, scenarioId: string, shareLock = false) {
  const {rows: [scenario]} = await client.query<PlanScenario>(
    `SELECT ${columns} FROM plan_scenarios WHERE plan_id=$1 AND id=$2 ${shareLock ? 'FOR SHARE' : ''}`,
    [planId,scenarioId],
  );
  if (!scenario) throw planNotFound();
  return scenario;
}

export async function bumpScenario(client: Pick<PoolClient,'query'>, scenarioId: string) {
  const {rows: [scenario]} = await client.query<PlanScenario>(
    `UPDATE plan_scenarios SET version=version+1 WHERE id=$1 RETURNING ${columns}`, [scenarioId],
  );
  return scenario!;
}

function nameConflict(): never {
  throw new ApiError(409,'CONFLICT','A scenario with this name already exists');
}

@Injectable()
export class PlanScenarios {
  constructor(@Inject(Plans) private readonly plans: Plans, @Inject(PlanWorkItems) private readonly workItems: PlanWorkItems) {}

  async list(actor: Actor, planId: string, page: PageInput) {
    await this.plans.require(actor,planId);
    return queryPage<PlanScenario>(this.plans.db, {
      sql: `SELECT ${columns} FROM plan_scenarios WHERE plan_id=$1`,
      values:[planId], cursorContext:'plans/scenarios/' + actor.id + '/' + planId,
    }, page, byName);
  }

  async get(actor: Actor, planId: string, scenarioId: string) {
    await this.plans.require(actor,planId);
    return requireScenario(this.plans.db.pool,planId,scenarioId);
  }

  async create(actor: Actor, planId: string, input: Create) {
    return this.plans.db.transaction(async tx => {
      const plan = await this.plans.lockForChange(tx,actor,planId);
      const {client} = tx;
      const origin = input.copyFrom ? await requireScenario(client,planId,input.copyFrom) : undefined;
      const color = input.color === undefined ? origin?.color ?? null : input.color;
      const {rows: [scenario]} = await client.query<PlanScenario>(
        `INSERT INTO plan_scenarios(plan_id,name,color) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING ${columns}`,
        [planId,input.name,color],
      );
      if (!scenario) nameConflict();
      if (input.copyFrom) {
        const scope = await this.workItems.workItemScope(client,actor,plan);
        const source = '$' + (scope.values.length + 1);
        const destination = '$' + (scope.values.length + 2);
        const teams = await this.plans.access.can(actor,'teams.view',{},client,'read');
        const base = teams ? 'd.base' : "jsonb_set(d.base,'{fields}',(d.base->'fields')-'team')";
        const patch = teams ? 'd.patch' : "d.patch-'team'";
        await client.query(
          `INSERT INTO plan_drafts(scenario_id,issue_id,base,patch,author_id)
           SELECT ${destination},d.issue_id,${base},${patch},d.author_id FROM plan_drafts d
           WHERE d.scenario_id=${source} AND ${patch}<>'{}'::jsonb
             AND d.issue_id IN (SELECT id FROM (${scope.sql}) visible)`,
          [...scope.values,input.copyFrom,scenario.id],
        );
        const projects = await this.workItems.sourceProjects(client,actor,plan);
        const values:unknown[] = [scenario.id,input.copyFrom];
        const creations = visibleDraftCreations(this.plans.access,actor,projects,value => '$'+values.push(value));
        await client.query(`INSERT INTO plan_draft_creates(scenario_id,id,project_id,author_id,issue,sprint_id)
          SELECT $1,id,project_id,author_id,issue,sprint_id FROM (${creations}) c
          WHERE scenario_id=$2 ORDER BY position`,values);
        // A virtual ID belongs to its scenario. If the editor couldn't copy its
        // parent, clear that reference while keeping the other staged fields.
        await client.query(`WITH uncopied AS MATERIALIZED (
            SELECT id FROM plan_draft_creates WHERE scenario_id=$2
            EXCEPT SELECT id FROM plan_draft_creates WHERE scenario_id=$1
          ), detach_creations AS (
            UPDATE plan_draft_creates SET issue=issue-'parentId'
            WHERE scenario_id=$1 AND (issue->>'parentId')::uuid IN (SELECT id FROM uncopied)
          ), detach_updates AS (
            UPDATE plan_drafts SET patch=patch-'parentId',base=base #- '{fields,parentId}'
            WHERE scenario_id=$1 AND (patch->>'parentId')::uuid IN (SELECT id FROM uncopied)
              AND patch-'parentId'<>'{}'::jsonb
          )
          DELETE FROM plan_drafts WHERE scenario_id=$1 AND patch-'parentId'='{}'::jsonb
            AND (patch->>'parentId')::uuid IN (SELECT id FROM uncopied)`,[scenario.id,input.copyFrom]);
      }
      publishPlanChange(tx,actor,planId,'scenarioChanged');
      return scenario;
    });
  }

  async update(actor: Actor, planId: string, scenarioId: string, input: Update) {
    return this.plans.db.transaction(async tx => {
      await this.plans.lockForChange(tx,actor,planId);
      const {client} = tx;
      const scenario = await requireScenario(client,planId,scenarioId);
      if (scenario.version !== input.version) throw planConflict();
      const name = input.name ?? scenario.name;
      const color = input.color === undefined ? scenario.color : input.color;
      if (scenario.name === name && scenario.color === color) return scenario;
      if (scenario.name !== name) {
        const duplicate = await client.query(
          'SELECT 1 FROM plan_scenarios WHERE plan_id=$1 AND id<>$2 AND lower(name)=lower($3)', [planId,scenarioId,name],
        );
        if (duplicate.rowCount) nameConflict();
      }
      const {rows: [result]} = await client.query<PlanScenario>(
        `UPDATE plan_scenarios SET name=$2,color=$3,version=version+1 WHERE id=$1 RETURNING ${columns}`,
        [scenarioId,name,color],
      );
      publishPlanChange(tx,actor,planId,'scenarioChanged');
      return result!;
    });
  }

  async remove(actor: Actor, planId: string, scenarioId: string, version: number) {
    return this.plans.db.transaction(async tx => {
      await this.plans.lockForChange(tx,actor,planId);
      const scenario = await requireScenario(tx.client,planId,scenarioId);
      if (scenario.version !== version) throw planConflict();
      if (scenario.isDefault) throw new ApiError(409,'PLAN_DEFAULT_SCENARIO','The default scenario cannot be deleted');
      await tx.client.query('DELETE FROM plan_scenarios WHERE id=$1',[scenarioId]);
      publishPlanChange(tx,actor,planId,'scenarioChanged');
    });
  }
}

@Controller('plans/:planId/scenarios')
@Require('plans.view')
export class PlanScenariosController {
  constructor(@Inject(PlanScenarios) private readonly scenarios: PlanScenarios) {}

  @Get()
  @UnscopedParams('planId')
  @ApiResponse(pageResultSchema(planScenarioSchema))
  @ApiAdditionalResponse(400,404)
  list(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown, @ApiQuery(pageSchema) query: unknown) {
    return this.scenarios.list(req.actor,parse(idSchema,planId),parse(pageSchema,query));
  }

  @Get(':scenarioId')
  @UnscopedParams('planId','scenarioId')
  @ApiResponse(planScenarioSchema)
  @ApiAdditionalResponse(400,404)
  get(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown,
    @ApiParam('scenarioId',idSchema) scenarioId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.scenarios.get(req.actor,parse(idSchema,planId),parse(idSchema,scenarioId));
  }

  @Post()
  @UnscopedParams('planId')
  @Require('plans.change')
  @ApiResponse(planScenarioSchema)
  @ApiAdditionalResponse(400,404,409)
  create(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown,
    @ApiBody(planScenarioCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.scenarios.create(req.actor,parse(idSchema,planId),parse(planScenarioCreateSchema,body));
  }

  @Patch(':scenarioId')
  @UnscopedParams('planId','scenarioId')
  @Require('plans.change')
  @ApiResponse(planScenarioSchema)
  @ApiAdditionalResponse(400,404,409)
  update(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown,
    @ApiParam('scenarioId',idSchema) scenarioId: unknown, @ApiBody(planScenarioUpdateSchema) body: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.scenarios.update(req.actor,parse(idSchema,planId),parse(idSchema,scenarioId),parse(planScenarioUpdateSchema,body));
  }

  @Delete(':scenarioId')
  @UnscopedParams('planId','scenarioId')
  @Require('plans.change')
  @HttpCode(204)
  @ApiAdditionalResponse(400,404,409)
  remove(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown, @ApiParam('scenarioId',idSchema) scenarioId: unknown,
    @ApiQuery(planVersionQuerySchema) query: unknown) {
    return this.scenarios.remove(req.actor,parse(idSchema,planId),parse(idSchema,scenarioId),parse(planVersionQuerySchema,query).version);
  }
}
