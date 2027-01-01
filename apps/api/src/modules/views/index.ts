import {Controller, Get, HttpCode, Inject, Module, Post, Put, Req} from '@nestjs/common';
import {
  idSchema, listGroupingChangeSchema, listGroupingPreferenceSchema, navigationEntrySchema, navigationPageSchema, navigationStarSchema, navigationTargetKindSchema,
  navigationVisitsSchema, pageResultSchema, pageSchema, projectSectionsPreferenceSchema, projectSectionsSchema, recentIssueSchema,
  sidebarSectionsSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {featureModule as BoardModule} from '../boards';
import {featureModule as DashboardModule} from '../dashboard';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as QueryModule} from '../query';
import {ViewNavigation} from './navigation';
import {ViewSidebar} from './sidebar';
import {ListGrouping} from './list-grouping';
import {ProjectSections} from './project-sections';
import {ScheduleController} from './schedule';
import {PersonalActivityController, ProjectViewsController, ViewsActivity} from './activity';
import {MyDayController, MyDayReader} from './my-day';
import {ViewsSummary} from './summary';

const emptyQuery = z.object({}).strict();

@Controller('views')
@Require('views.personal.read')
class PersonalViewsController {
  constructor(
    @Inject(ViewNavigation) private readonly navigation: ViewNavigation,
    @Inject(ViewSidebar) private readonly preferences: ViewSidebar,
    @Inject(ListGrouping) private readonly grouping: ListGrouping,
    @Inject(ProjectSections) private readonly sections: ProjectSections,
  ) {}

  @Get('sidebar')
  @ApiResponse(sidebarSectionsSchema)
  sidebar(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    return this.preferences.read(req.actor);
  }

  @Put('sidebar')
  @Require('views.personal.write')
  @ApiResponse(sidebarSectionsSchema)
  setSidebar(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown, @ApiBody(sidebarSectionsSchema) body: unknown) {
    parse(emptyQuery, query);
    return this.preferences.change(req.actor, parse(sidebarSectionsSchema, body).sections);
  }

  @Get('project-sections')
  @ApiResponse(projectSectionsPreferenceSchema)
  projectSections(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    return this.sections.read(req.actor);
  }

  @Put('project-sections')
  @Require('views.personal.write')
  @ApiResponse(projectSectionsPreferenceSchema)
  setProjectSections(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown, @ApiBody(projectSectionsSchema) body: unknown) {
    parse(emptyQuery, query);
    return this.sections.change(req.actor, parse(projectSectionsSchema, body).sections);
  }

  @Get('navigation')
  @ApiResponse(pageResultSchema(navigationEntrySchema))
  list(@Req() req: ActorRequest, @ApiQuery(navigationPageSchema) query: unknown) {
    const {mode, ...page} = parse(navigationPageSchema, query);
    return this.navigation.list(req.actor, mode, page);
  }

  @Get('list-grouping')
  @ApiResponse(listGroupingPreferenceSchema)
  listGrouping(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    return this.grouping.read(req.actor);
  }

  @Put('list-grouping')
  @Require('views.personal.write')
  @ApiResponse(listGroupingPreferenceSchema)
  setListGrouping(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown, @ApiBody(listGroupingChangeSchema) body: unknown) {
    parse(emptyQuery, query);
    const {groupBy, expected} = parse(listGroupingChangeSchema, body);
    return this.grouping.change(req.actor, groupBy, expected);
  }

  @Get('recent-issues')
  @ApiResponse(pageResultSchema(recentIssueSchema))
  recent(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.navigation.recentIssues(req.actor, parse(pageSchema, query));
  }

  @Get('navigation/:kind/:targetId')
  @UnscopedParams('kind', 'targetId')
  @ApiResponse(navigationEntrySchema)
  entry(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown,
    @ApiParam('kind', navigationTargetKindSchema) kind: string, @ApiParam('targetId', idSchema) targetId: string) {
    parse(emptyQuery, query);
    return this.navigation.get(req.actor, {kind: parse(navigationTargetKindSchema, kind), id: parse(idSchema, targetId)});
  }

  @Post('navigation/visits')
  @Require('views.personal.write')
  @HttpCode(204)
  visit(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown, @ApiBody(navigationVisitsSchema) body: unknown) {
    parse(emptyQuery, query);
    return this.navigation.visit(req.actor, parse(navigationVisitsSchema, body).targets);
  }

  @Put('navigation/:kind/:targetId/starred')
  @UnscopedParams('kind', 'targetId')
  @Require('views.personal.write')
  @HttpCode(204)
  star(@Req() req: ActorRequest, @ApiQuery(emptyQuery) query: unknown,
    @ApiParam('kind', navigationTargetKindSchema) kind: string, @ApiParam('targetId', idSchema) targetId: string,
    @ApiBody(navigationStarSchema) body: unknown) {
    parse(emptyQuery, query);
    return this.navigation.star(req.actor, {kind: parse(navigationTargetKindSchema, kind), id: parse(idSchema, targetId)},
      parse(navigationStarSchema, body).starred);
  }
}

@Module({
  imports: [BoardModule, DashboardModule, IssuesModule, QueryModule],
  controllers: [PersonalViewsController, MyDayController, ScheduleController, ProjectViewsController, PersonalActivityController],
  providers: [ViewNavigation, MyDayReader, ViewSidebar, ProjectSections, ListGrouping, ViewsActivity, ViewsSummary],
  exports: [ViewNavigation],
})
export class featureModule {}
export {ViewNavigation, type PlanNavigationSource} from './navigation';
