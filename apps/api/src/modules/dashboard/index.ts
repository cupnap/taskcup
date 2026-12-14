import { ApiAdditionalResponse, ApiBody, ApiAuthenticatedDocumentBody, ApiParam, ApiQuery, ApiResponse, ApiResponseMedia, ApiMediaType } from '../../core/api-schema';
import { Controller, Delete, Get, HttpCode, Inject, Module, Patch, Post, Put, Req, Res, UseFilters } from '@nestjs/common';
import { dashboardCopySchema, dashboardCreateSchema, dashboardDataSchema, dashboardDefaultSchema, dashboardFavoriteCountSchema, dashboardFavoriteSchema, dashboardLayoutBodyBytes, dashboardSchema, dashboardSystemUpdateSchema, dashboardUpdateSchema, dashboardWidgetDataSchema, idSchema, pageResultSchema, pageSchema, systemDashboardId } from '@taskcup/shared';
import { z } from 'zod';
import type {Response} from 'express';
import { AccessService, parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import { chargeRead, ManualReadQuota } from '../../core/api-admission';
import { ClientSignal, featureModule as QueryModule, QueryBusyFilter } from '../query';
import { featureModule as BoardsModule } from '../boards';
import {analyticsDownload, analyticsFormatSchema, analyticsRepresentations, requireLiveExportActor} from '../export';
import { featureModule as LinksModule } from '../links';
import { Dashboards } from './store';
import { CalendarProjectionRecovery } from './calendar-backfill';
import { Widgets } from './widgets';
export { aggregates, statisticsGroupRows } from './aggregates';
export { readStatisticsFields } from './statistics-fields';

const empty = z.object({}).strict();
const widgetQuery = z.object({month: z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/).optional()}).strict();
const exportQuery = z.object({format: analyticsFormatSchema}).strict();

@Controller('dashboards')
@Require('dashboard.view')
@UseFilters(QueryBusyFilter)
class DashboardsController {
  constructor(
    @Inject(Dashboards) private readonly dashboards: Dashboards,
    @Inject(Widgets) private readonly widgets: Widgets,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  @Get()
  @ApiResponse(pageResultSchema(dashboardSchema))
  list(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.dashboards.list(req.actor, parse(pageSchema, query));
  }

  @Post()
  @Require('dashboard.manage')
  @ApiResponse(dashboardSchema)
  create(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown, @ApiAuthenticatedDocumentBody(dashboardCreateSchema, dashboardLayoutBodyBytes) body: unknown) {
    parse(empty, query);
    return this.dashboards.create(req.actor, parse(dashboardCreateSchema, body));
  }

  @Get('default')
  @ApiResponse(dashboardDefaultSchema)
  getDefault(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.dashboards.defaultFor(req.actor);
  }

  @Put('default')
  @Require('dashboard.manage')
  @ApiResponse(dashboardDefaultSchema)
  setDefault(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown, @ApiBody(dashboardDefaultSchema) body: unknown) {
    parse(empty, query);
    return this.dashboards.setDefault(req.actor, parse(dashboardDefaultSchema, body).id);
  }

  @Get('system')
  @ApiResponse(dashboardSchema)
  system(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.dashboards.find(req.actor, systemDashboardId);
  }

  @Patch('system')
  @Require('dashboard.system.manage')
  @ApiResponse(dashboardSchema)
  @ApiAdditionalResponse(409)
  updateSystem(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown,
    @ApiAuthenticatedDocumentBody(dashboardSystemUpdateSchema, dashboardLayoutBodyBytes) body: unknown) {
    parse(empty, query);
    return this.dashboards.update(req.actor, systemDashboardId, parse(dashboardSystemUpdateSchema, body), true);
  }

  @Get('favorites')
  @ApiResponse(pageResultSchema(dashboardSchema))
  favorites(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.dashboards.favorites(req.actor, parse(pageSchema, query));
  }

  @Put(':dashboardId/favorite')
  @Require('dashboard.manage')
  @UnscopedParams('dashboardId')
  @ApiResponse(dashboardFavoriteSchema)
  setFavorite(@Req() req: ActorRequest, @ApiParam('dashboardId', idSchema) id: string, @ApiQuery(empty) query: unknown, @ApiBody(dashboardFavoriteSchema) body: unknown) {
    parse(empty, query);
    return this.dashboards.setFavorite(req.actor, parse(idSchema, id), parse(dashboardFavoriteSchema, body).favorite);
  }

  @Post(':dashboardId/copy')
  @Require('dashboard.manage')
  @UnscopedParams('dashboardId')
  @ApiResponse(dashboardSchema)
  copy(@Req() req: ActorRequest, @ApiParam('dashboardId', idSchema) id: string, @ApiQuery(empty) query: unknown, @ApiBody(dashboardCopySchema) body: unknown) {
    parse(empty, query);
    return this.dashboards.copy(req.actor, parse(idSchema, id), parse(dashboardCopySchema, body));
  }

  @Get(':dashboardId')
  @UnscopedParams('dashboardId')
  @ApiResponse(dashboardSchema)
  detail(@Req() req: ActorRequest, @ApiParam('dashboardId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.dashboards.find(req.actor, parse(idSchema, id));
  }

  @Patch(':dashboardId')
  @Require('dashboard.manage')
  @UnscopedParams('dashboardId')
  @ApiResponse(dashboardSchema)
  @ApiAdditionalResponse(409)
  update(@Req() req: ActorRequest, @ApiParam('dashboardId', idSchema) id: string, @ApiQuery(empty) query: unknown,
    @ApiAuthenticatedDocumentBody(dashboardUpdateSchema, dashboardLayoutBodyBytes) body: unknown) {
    parse(empty, query);
    return this.dashboards.update(req.actor, parse(idSchema, id), parse(dashboardUpdateSchema, body));
  }

  @Delete(':dashboardId')
  @Require('dashboard.manage')
  @UnscopedParams('dashboardId')
  @HttpCode(204)
  delete(@Req() req: ActorRequest, @ApiParam('dashboardId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.dashboards.delete(req.actor, parse(idSchema, id));
  }

  @Get(':dashboardId/data')
  @UnscopedParams('dashboardId')
  @ApiResponse(dashboardDataSchema)
  @ApiAdditionalResponse(503)
  data(@Req() req: ActorRequest, @ApiParam('dashboardId', idSchema) id: string, @ApiQuery(empty) query: unknown, @ClientSignal() signal: AbortSignal) {
    parse(empty, query);
    return this.widgets.dashboard(req.actor, parse(idSchema, id), signal);
  }

  @Get(':dashboardId/export')
  @ManualReadQuota()
  @UnscopedParams('dashboardId')
  @ApiMediaType('image/png')
  @ApiResponseMedia(analyticsRepresentations)
  @ApiAdditionalResponse(403, 404, 422)
  async export(@Req() req: ActorRequest, @ApiParam('dashboardId', idSchema) id: string,
    @ApiQuery(exportQuery) input: unknown, @Res({passthrough: true}) res: Response, @ClientSignal() signal: AbortSignal) {
    const {format} = parse(exportQuery, input);
    const dashboardId = parse(idSchema, id);
    const dashboard = await chargeRead(req,()=>this.widgets.exportDashboard(req.actor,dashboardId,signal),{
      rows: value=>value.sections.reduce((total,section)=>total+section.rows.length,0),
    });
    return analyticsDownload(dashboard, 'dashboard', format, res, signal,
      () => requireLiveExportActor(this.access, req, 'dashboard.view'));
  }

  @Get(':dashboardId/widgets/:widgetId')
  @UnscopedParams('dashboardId', 'widgetId')
  @ApiResponse(dashboardWidgetDataSchema)
  @ApiAdditionalResponse(422)
  @ApiAdditionalResponse(503)
  widget(@Req() req: ActorRequest, @ApiParam('dashboardId', idSchema) id: string, @ApiParam('widgetId', idSchema) widgetId: string, @ApiQuery(widgetQuery) query: unknown, @ClientSignal() signal: AbortSignal) {
    const {month} = parse(widgetQuery, query);
    return this.widgets.widget(req.actor, parse(idSchema, id), parse(idSchema, widgetId).toLowerCase(), signal, month);
  }

  @Get(':dashboardId/widgets/:widgetId/filters/:filterId/count')
  @UnscopedParams('dashboardId', 'widgetId', 'filterId')
  @ApiResponse(dashboardFavoriteCountSchema)
  @ApiAdditionalResponse(503)
  favoriteCount(
    @Req() req: ActorRequest, @ApiParam('dashboardId', idSchema) id: string, @ApiParam('widgetId', idSchema) widgetId: string,
    @ApiParam('filterId', idSchema) filterId: string, @ApiQuery(empty) query: unknown, @ClientSignal() signal: AbortSignal,
  ) {
    parse(empty, query);
    return this.widgets.favoriteCount(req.actor, parse(idSchema, id), parse(idSchema, widgetId).toLowerCase(), parse(idSchema, filterId), signal);
  }
}

@Module({ imports: [QueryModule, LinksModule, BoardsModule], controllers: [DashboardsController],
  providers: [Dashboards, Widgets, CalendarProjectionRecovery], exports: [Dashboards] })
export class featureModule {}
export {Dashboards};
