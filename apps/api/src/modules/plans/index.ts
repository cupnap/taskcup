import {Controller, Delete, Get, HttpCode, Inject, Module, Patch, Post, Req} from '@nestjs/common';
import {taskcupPipeline, idSchema, pageSchema, planCreateSchema, planDeleteSchema, planDirectorySchema, planSchema, planUpdateSchema} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {featureModule as BoardsModule} from '../boards';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as QueryModule} from '../query';
import {PlanDraftOptionsController, PlanDrafts, PlanDraftsController} from './drafts';
import {PlanDraftCreations} from './draft-creations';
import {PlanEmbedSource} from './embed-source';
import {PlanPlanning, PlanPlanningController} from './planning-controller';
import {PlanResources, PlanResourcesController} from './resources';
import {PlanSavedViews, PlanSavedViewsController} from './saved-views';
import {PlanScenarios, PlanScenariosController} from './scenarios';
import {Plans} from './service';
import {PlanWorkItems} from './work-items';
import {PlanWorkItemsController} from './work-items-controller';
import './target-dates';

const empty = z.object({}).strict();
const removeQuery = planDeleteSchema.extend({
  version: taskcupPipeline(taskcupPipeline(z.string().regex(/^[0-9]+$/).transform(Number)).pipe(planDeleteSchema.shape.version)),
});

@Controller('plans')
@Require('plans.view')
class PlansController {
  constructor(@Inject(Plans) private readonly plans: Plans) {}

  @Get()
  @ApiResponse(planDirectorySchema)
  list(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.plans.list(req.actor,parse(pageSchema,query));
  }

  @Post()
  @Require('plans.change')
  @ApiResponse(planSchema)
  @ApiAdditionalResponse(400,404)
  create(@Req() req: ActorRequest, @ApiBody(planCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.plans.create(req.actor,parse(planCreateSchema,body));
  }

  @Get(':planId')
  @UnscopedParams('planId')
  @ApiResponse(planSchema)
  @ApiAdditionalResponse(400,404)
  get(@Req() req: ActorRequest, @ApiParam('planId',idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.plans.get(req.actor,parse(idSchema,id));
  }

  @Patch(':planId')
  @UnscopedParams('planId')
  @Require('plans.change')
  @ApiResponse(planSchema)
  @ApiAdditionalResponse(400,404,409)
  update(@Req() req: ActorRequest, @ApiParam('planId',idSchema) id: unknown, @ApiBody(planUpdateSchema) body: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.plans.update(req.actor,parse(idSchema,id),parse(planUpdateSchema,body));
  }

  @Delete(':planId')
  @UnscopedParams('planId')
  @Require('plans.change')
  @HttpCode(204)
  @ApiAdditionalResponse(400,404,409)
  remove(@Req() req: ActorRequest, @ApiParam('planId',idSchema) id: unknown, @ApiQuery(removeQuery) query: unknown) {
    return this.plans.remove(req.actor,parse(idSchema,id),parse(removeQuery,query).version);
  }
}

@Module({
  imports:[BoardsModule,IssuesModule,QueryModule],
  controllers:[PlansController,PlanResourcesController,PlanWorkItemsController,PlanPlanningController,
    PlanScenariosController,PlanDraftsController,PlanDraftOptionsController,PlanSavedViewsController],
  providers:[Plans,PlanResources,PlanWorkItems,PlanPlanning,PlanScenarios,PlanDrafts,PlanDraftCreations,PlanSavedViews,PlanEmbedSource],
  exports:[Plans,PlanEmbedSource],
})
export class featureModule {}
export {Plans,PlanEmbedSource};
export {planVisible} from './service';
