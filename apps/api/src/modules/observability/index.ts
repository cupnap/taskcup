import { Controller, Get, Header, HttpCode, Inject, Module, Patch, Post, Req, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { idSchema, observabilityAlertQuerySchema, observabilityAlertSchema, observabilityClusterHealthSchema, observabilityJobSchema,
  observabilityLogLevelSchema, observabilityPublicStatusSchema, pageResultSchema } from '@taskcup/shared';
import { z } from 'zod';
import { parse, Public, Require, SessionOnly, UnscopedParams, type ActorRequest } from '../../core';
import { chargeRead, ManualReadQuota } from '../../core/api-admission';
import { ApiAdditionalResponse, ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { ClusterMembership } from '../../core/cluster';
import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import { DiagnosticTelemetry } from '../../core/diagnostics/telemetry';
import { featureModule as QueryModule } from '../query';
import { OperationalAlerts } from './alerts';
import { prometheus } from './metrics';
import { ObservabilityMonitor } from './monitor';

const empty = z.object({}).strict();
const metricsMedia = 'text/plain; version=0.0.4; charset=utf-8';

@Controller('metrics')
class MetricsController {
  constructor(@Inject(ObservabilityMonitor) private readonly monitor: ObservabilityMonitor,
    @Inject(DiagnosticTelemetry) private readonly telemetry: DiagnosticTelemetry,
    @Inject(ClusterMembership) private readonly cluster:ClusterMembership) {}

  @Require('observability.scrape') @Get() @Header('Cache-Control','no-store')
  @ApiMediaType('text/plain') @ApiResponse(z.string().describe('Prometheus text exposition format 0.0.4'))
  @ManualReadQuota()
  async read(@Req() req:ActorRequest,@ApiQuery(empty) input:unknown) {
    parse(empty,input);
    const samples = await chargeRead(req,async ()=>prometheus(await this.monitor.health(),this.telemetry,this.cluster.id),{
      rows: value=>value.split('\n').filter(line=>line && !line.startsWith('#')).length,
    });
    return new StreamableFile(Buffer.from(samples),{type:metricsMedia});
  }
}

@Controller('status')
class PublicStatusController {
  constructor(@Inject(ObservabilityMonitor) private readonly monitor: ObservabilityMonitor) {}

  @Public({anonymous:true}) @Get() @Header('Cache-Control','no-store') @ApiResponse(observabilityPublicStatusSchema)
  @ApiAdditionalResponse(403,503)
  read(@ApiQuery(empty) input:unknown, @Res({passthrough:true}) res:Response) {
    parse(empty,input);
    return this.monitor.status(res.locals.statusPolicyUnavailable === true);
  }
}

@Controller('admin/observability')
@Require('observability.view')
class ObservabilityController {
  constructor(@Inject(ObservabilityMonitor) private readonly monitor: ObservabilityMonitor,
    @Inject(DiagnosticJobs) private readonly jobs: DiagnosticJobs, @Inject(OperationalAlerts) private readonly alerts: OperationalAlerts,
    @Inject(ClusterMembership) private readonly cluster:ClusterMembership) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(observabilityClusterHealthSchema) @ApiAdditionalResponse(503)
  async health(@ApiQuery(empty) input:unknown) {
    parse(empty,input);
    const [health,{nodes,leaders}] = await Promise.all([this.monitor.health(),this.cluster.snapshot()]);
    return {...health,nodes,leaders};
  }

  @Get('jobs') @Header('Cache-Control','no-store') @ApiResponse(z.array(observabilityJobSchema))
  scheduled(@ApiQuery(empty) input:unknown) {
    parse(empty,input);
    return this.jobs.list();
  }

  @Get('alerts') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(observabilityAlertSchema))
  listAlerts(@ApiQuery(observabilityAlertQuerySchema) input:unknown) {
    return this.alerts.list(parse(observabilityAlertQuerySchema,input));
  }

  @Post('alerts/:alertId/acknowledge') @Require('observability.manage') @UnscopedParams('alertId')
  @HttpCode(200) @ApiResponse(observabilityAlertSchema)
  acknowledge(@Req() req:ActorRequest, @ApiParam('alertId',idSchema) id:string, @ApiBody(empty.optional()) input:unknown) {
    parse(empty.optional(),input);
    return this.alerts.acknowledge(req.actor,parse(idSchema,id));
  }

  @Get('logging') @Header('Cache-Control','no-store') @ApiResponse(z.array(observabilityLogLevelSchema))
  logs(@ApiQuery(empty) input:unknown) {
    parse(empty,input);
    return this.monitor.levels();
  }

  @Patch('logging') @Require('observability.manage') @SessionOnly() @ApiResponse(observabilityLogLevelSchema)
  updateLogs(@Req() req:ActorRequest, @ApiBody(observabilityLogLevelSchema) input:unknown) {
    return this.monitor.updateLog(req.actor,parse(observabilityLogLevelSchema,input));
  }
}

@Module({imports:[QueryModule],controllers:[MetricsController,PublicStatusController,ObservabilityController],
  providers:[ObservabilityMonitor,OperationalAlerts],exports:[ObservabilityMonitor]})
export class featureModule {}
export { ObservabilityMonitor };
