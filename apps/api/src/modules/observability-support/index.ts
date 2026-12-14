import { Controller, Get, Header, HttpCode, Inject, Module, Post, Req, StreamableFile } from '@nestjs/common';
import {
  observabilityCpuProfileSchema, observabilityCpuRequestSchema, observabilityHealthSchema, observabilityJobSchema,
  observabilityLogAnalysisSchema, observabilityLogQuerySchema, observabilityProfileSchema,
} from '@taskcup/shared';
import { z } from 'zod';
import { AccessService, ApiError, Database, parse, Require, SessionOnly, type ActorRequest } from '../../core';
import { chargeRead, ManualReadQuota } from '../../core/api-admission';
import { ApiAdditionalResponse, ApiBody, ApiMediaType, ApiQuery, ApiResponse } from '../../core/api-schema';
import { appendAudit, clientFamily } from '../../core/audit';
import { clientAddress } from '../../core/client-address';
import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import { DiagnosticTelemetry } from '../../core/diagnostics/telemetry';
import { featureModule as ObservabilityModule, ObservabilityMonitor } from '../observability';
import { logReport } from './log-analysis';
import { CpuProfiler } from './profile';
import { supportZip } from './zip';

const path = '/admin/observability';
const action = 'observability.support';
const emptyQuery = z.object({}).strict();
const archivedJobs = new Set([
  'outbox.maintenance','outbox.heartbeat','observability.sample','observability.export',
  'webhooks.delivery','mail.delivery','mail.incoming','vcs.jobs',
]);

@Controller(path)
@Require(action)
class SupportController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(DiagnosticJobs) private readonly jobs: DiagnosticJobs,
    @Inject(DiagnosticTelemetry) private readonly telemetry: DiagnosticTelemetry,
    @Inject(ObservabilityMonitor) private readonly monitor: ObservabilityMonitor,
    @Inject(CpuProfiler) private readonly cpu: CpuProfiler,
  ) {}

  @Get('support')
  @Header('Cache-Control','no-store')
  @ApiMediaType('application/zip')
  @ManualReadQuota()
  async download(@Req() req: ActorRequest,@ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery,query);
    const files = await chargeRead(req,()=>this.supportFiles(),{
      results:data=>Object.entries(data).map(([name,content])=>({name,content})),
    });
    const archive = supportZip(files);
    await this.auditRead(req,'support');
    return new StreamableFile(archive,{type:'application/zip',disposition:'attachment; filename="taskcup-support.zip"'});
  }

  private async supportFiles() {
    const health = observabilityHealthSchema.parse(await this.monitor.health());
    const {runtime,resources} = observabilityProfileSchema.parse(this.telemetry.profile());
    const {entries,summary} = logReport(this.telemetry.recentLogs());
    return {
      'health.json':health,
      'jobs.json':this.jobs.list().filter(job=>archivedJobs.has(job.name)).map(job=>observabilityJobSchema.parse(job)),
      'profile.json':{runtime,resources},
      'logs.json':entries,
      'log-analysis.json':summary,
    };
  }

  @Get('profile')
  @Header('Cache-Control','no-store')
  @ApiResponse(observabilityProfileSchema)
  async profile(@Req() req: ActorRequest,@ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery,query);
    const result = observabilityProfileSchema.parse(this.telemetry.profile());
    await this.auditRead(req,'profile');
    return result;
  }

  @Get('logs')
  @Header('Cache-Control','no-store')
  @ApiResponse(observabilityLogAnalysisSchema)
  async logs(@Req() req: ActorRequest, @ApiQuery(observabilityLogQuerySchema) query: unknown) {
    const {component} = parse(observabilityLogQuerySchema,query);
    const {summary} = logReport(this.telemetry.recentLogs(),component);
    await this.auditRead(req,'logs');
    return summary;
  }

  @Post('profile/cpu')
  @SessionOnly()
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  @ApiResponse(observabilityCpuProfileSchema)
  @ApiAdditionalResponse(409,503)
  async profileCpu(@Req() req: ActorRequest,@ApiBody(observabilityCpuRequestSchema) input: unknown) {
    const {durationMs} = parse(observabilityCpuRequestSchema,input);
    await this.requireCurrentAccess(req,true);
    const disconnect = new AbortController();
    const onClose = () => disconnect.abort();
    req.res?.once('close',onClose);
    try {
      const capture = await this.cpu.capture(durationMs,disconnect.signal);
      await this.requireCurrentAccess(req,true);
      return await this.db.transaction(async () => capture);
    } finally {
      req.res?.off('close',onClose);
    }
  }

  private async requireCurrentAccess(req: ActorRequest, confirmedSession = false) {
    const {actor} = req;
    if (confirmedSession && actor.token) throw new ApiError(403,'FORBIDDEN','Session required');
    const current = actor.token
      ? await this.access.authenticateBearer(req.get('authorization') ?? '',await clientAddress(req))
      : await this.access.authenticate(req.get('cookie'),false);
    if (!current || current.id!==actor.id || current.token?.id!==actor.token?.id || current.sessionId!==actor.sessionId)
      throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    if (!await this.access.can(current,action))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    if (current.sessionId) await this.access.requireAdminVerification(current,{always:confirmedSession,activity:false});
    return current;
  }

  private async auditRead(req: ActorRequest, route: 'support' | 'profile' | 'logs') {
    const actor = await this.requireCurrentAccess(req);
    const ip = await clientAddress(req);
    await this.db.transaction(async ({client})=>appendAudit(client,undefined,{
      actorId:actor.id, via:actor.token ? (actor.token.serviceAccount ? 'service' : 'token') : 'session',
      credentialId:actor.token?.id ?? null, action, projectId:null, objectId:null,
      ip, userAgent:clientFamily(req.get('user-agent')), details:{method:req.method,route:path+'/'+route},
    }));
  }
}

@Module({imports:[ObservabilityModule],controllers:[SupportController],providers:[CpuProfiler]})
export class featureModule {}
