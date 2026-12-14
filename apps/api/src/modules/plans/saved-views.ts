import {Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post, Put, Req} from '@nestjs/common';
import {
  idSchema, pageResultSchema, pageSchema, planSavedViewCreateSchema, planSavedViewSchema, planSavedViewUpdateSchema,
  planSavedViewDefaultInputSchema, planSavedViewDefaultResultSchema, planVersionQuerySchema,
  type Actor, type Plan, type PlanGrouping, type PlanSavedView, type PlanSavedViewCreate, type PlanSavedViewDefaultInput,
  type PlanSavedViewUpdate, type PlanViewSettings,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError, Require, UnscopedParams, parse, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';
import {availableGroupingFields, customGrouping} from './grouping';
import {Plans, planConflict, planNotFound, publishPlanChange} from './service';
import {PlanWorkItems} from './work-items';

const empty = z.object({}).strict();
const columns = 'id,name,settings,version';
const nameConflict = () => new ApiError(409,'CONFLICT','A saved view with this name already exists');

async function findView(client: Pick<PoolClient,'query'>, planId: string, viewId: string) {
  const {rows: [view]} = await client.query<PlanSavedView>(
    `SELECT ${columns} FROM plan_saved_views WHERE plan_id=$1 AND id=$2`, [planId,viewId],
  );
  if (!view) throw planNotFound();
  return view;
}

@Injectable()
export class PlanSavedViews {
  constructor(
    @Inject(Plans) private readonly plans: Plans,
    @Inject(PlanWorkItems) private readonly items: PlanWorkItems,
  ) {}

  private async visibleGroupings(client:PoolClient, actor:Actor, plan:Plan, settings:readonly PlanViewSettings[]) {
    const ids = [...new Set(settings.flatMap(({groupBy,colorBy}) => [groupBy,colorBy]).filter(customGrouping))];
    if (!ids.length) return {ids,allowed:new Set<PlanGrouping>()};
    const projects = await this.items.sourceProjects(client,actor,plan);
    const fields = await availableGroupingFields(client,plan,projects,ids);
    return {ids,allowed:new Set<PlanGrouping>(fields.map(({id}) => id))};
  }

  private async validateSettings(client:PoolClient, actor:Actor, plan:Plan, settings:PlanViewSettings) {
    const {ids,allowed} = await this.visibleGroupings(client,actor,plan,[settings]);
    if (ids.length !== allowed.size) throw planNotFound();
  }

  private async present(client:PoolClient, actor:Actor, plan:Plan, views:PlanSavedView[]) {
    const {ids,allowed} = await this.visibleGroupings(client,actor,plan,views.map(({settings}) => settings));
    if (ids.length === allowed.size) return views;
    const visible = (group:PlanGrouping):PlanGrouping => customGrouping(group) && !allowed.has(group) ? 'none' : group;
    return views.map(view => ({...view,settings:{
      ...view.settings,groupBy:visible(view.settings.groupBy),colorBy:visible(view.settings.colorBy),
    }}));
  }

  async list(actor: Actor, planId: string, page: z.output<typeof pageSchema>) {
    return this.plans.db.transaction(async ({client}) => {
      const plan = await this.plans.require(actor,planId,client);
      const result = await queryPage<PlanSavedView>(this.plans.db, {
        sql:`SELECT ${columns} FROM plan_saved_views WHERE plan_id=$1`,
        values:[planId], cursorContext:'plans/views/' + actor.id + '/' + planId,
      }, page,byName,client);
      return {...result,items:await this.present(client,actor,plan,result.items)};
    });
  }

  async get(actor: Actor, planId: string, viewId: string) {
    return this.plans.db.transaction(async ({client}) => {
      const plan = await this.plans.require(actor,planId,client);
      const view = await findView(client,planId,viewId);
      return (await this.present(client,actor,plan,[view]))[0]!;
    });
  }

  async create(actor: Actor, planId: string, input: PlanSavedViewCreate) {
    return this.plans.db.transaction(async tx => {
      const plan = await this.plans.lockForChange(tx,actor,planId);
      await this.validateSettings(tx.client,actor,plan,input.settings);
      const {rows: [view]} = await tx.client.query<PlanSavedView>(
        `INSERT INTO plan_saved_views(plan_id,name,settings) VALUES($1,$2,$3)
         ON CONFLICT DO NOTHING RETURNING ${columns}`, [planId,input.name,input.settings],
      );
      if (!view) throw nameConflict();
      publishPlanChange(tx,actor,planId,'viewChanged');
      return view;
    });
  }

  async update(actor: Actor, planId: string, viewId: string, input: PlanSavedViewUpdate) {
    return this.plans.db.transaction(async tx => {
      const plan = await this.plans.lockForChange(tx,actor,planId);
      const {client} = tx;
      const current = await findView(client,planId,viewId);
      if (current.version !== input.version) throw planConflict();
      if (input.settings) await this.validateSettings(client,actor,plan,input.settings);
      const duplicate = input.name && await client.query(
        'SELECT 1 FROM plan_saved_views WHERE plan_id=$1 AND id<>$2 AND lower(name)=lower($3)',
        [planId,viewId,input.name],
      );
      if (duplicate && duplicate.rowCount) throw nameConflict();
      const {rows: [view]} = await client.query<PlanSavedView>(
        `UPDATE plan_saved_views SET name=$2,settings=$3,version=version+1
         WHERE id=$1 RETURNING ${columns}`, [viewId,input.name ?? current.name,input.settings ?? current.settings],
      );
      publishPlanChange(tx,actor,planId,'viewChanged');
      return input.settings ? view! : (await this.present(client,actor,plan,[view!]))[0]!;
    });
  }

  async remove(actor: Actor, planId: string, viewId: string, version: number) {
    return this.plans.db.transaction(async tx => {
      const plan = await this.plans.lockForChange(tx,actor,planId);
      const {client} = tx;
      const current = await findView(client,planId,viewId);
      if (current.version !== version) throw planConflict();
      if (plan.defaultViewId === current.id) await client.query(
        'UPDATE plans SET default_view_id=NULL,version=version+1,updated_at=clock_timestamp() WHERE id=$1',[planId],
      );
      await client.query('DELETE FROM plan_saved_views WHERE id=$1',[current.id]);
      publishPlanChange(tx,actor,planId,'viewChanged');
    });
  }

  async setDefault(actor: Actor, planId: string, {version,viewId}: PlanSavedViewDefaultInput) {
    return this.plans.db.transaction(async tx => {
      const plan = await this.plans.lockForChange(tx,actor,planId,'manage');
      if (plan.version !== version) throw planConflict();
      if (plan.defaultViewId === viewId) return {version,defaultViewId:viewId};
      if (viewId) await findView(tx.client,planId,viewId);
      await tx.client.query(
        'UPDATE plans SET default_view_id=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1',[planId,viewId],
      );
      publishPlanChange(tx,actor,planId,'viewChanged');
      return {version:version+1,defaultViewId:viewId};
    });
  }
}

@Controller('plans/:planId/views')
@Require('plans.view')
export class PlanSavedViewsController {
  constructor(@Inject(PlanSavedViews) private readonly views: PlanSavedViews) {}

  @Get()
  @UnscopedParams('planId')
  @ApiResponse(pageResultSchema(planSavedViewSchema))
  @ApiAdditionalResponse(400,404)
  list(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown, @ApiQuery(pageSchema) query: unknown) {
    return this.views.list(req.actor,parse(idSchema,planId),parse(pageSchema,query));
  }

  @Get(':viewId')
  @UnscopedParams('planId','viewId')
  @ApiResponse(planSavedViewSchema)
  @ApiAdditionalResponse(400,404)
  get(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown,
    @ApiParam('viewId',idSchema) viewId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.views.get(req.actor,parse(idSchema,planId),parse(idSchema,viewId));
  }

  @Post()
  @UnscopedParams('planId')
  @Require('plans.change')
  @ApiResponse(planSavedViewSchema)
  @ApiAdditionalResponse(400,404,409)
  create(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown,
    @ApiBody(planSavedViewCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.views.create(req.actor,parse(idSchema,planId),parse(planSavedViewCreateSchema,body));
  }

  @Put('default')
  @UnscopedParams('planId')
  @Require('plans.change')
  @ApiResponse(planSavedViewDefaultResultSchema)
  @ApiAdditionalResponse(400,404,409)
  setDefault(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown,
    @ApiBody(planSavedViewDefaultInputSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.views.setDefault(req.actor,parse(idSchema,planId),parse(planSavedViewDefaultInputSchema,body));
  }

  @Patch(':viewId')
  @UnscopedParams('planId','viewId')
  @Require('plans.change')
  @ApiResponse(planSavedViewSchema)
  @ApiAdditionalResponse(400,404,409)
  update(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown,
    @ApiParam('viewId',idSchema) viewId: unknown, @ApiBody(planSavedViewUpdateSchema) body: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.views.update(req.actor,parse(idSchema,planId),parse(idSchema,viewId),parse(planSavedViewUpdateSchema,body));
  }

  @Delete(':viewId')
  @UnscopedParams('planId','viewId')
  @Require('plans.change')
  @HttpCode(204)
  @ApiAdditionalResponse(400,404,409)
  remove(@Req() req: ActorRequest, @ApiParam('planId',idSchema) planId: unknown, @ApiParam('viewId',idSchema) viewId: unknown,
    @ApiQuery(planVersionQuerySchema) query: unknown) {
    return this.views.remove(req.actor,parse(idSchema,planId),parse(idSchema,viewId),parse(planVersionQuerySchema,query).version);
  }
}
