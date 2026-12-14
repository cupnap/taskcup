import { Controller, Get, Header, Inject } from '@nestjs/common';
import { z } from 'zod';
import { ApiAdditionalResponse, ApiResponse } from './api-schema';
import { ClusterMembership } from './cluster';
import { Public } from './routes';

const healthy = z.object({status:z.literal('ok')});

@Controller('health')
export class HealthController {
  constructor(
    @Inject(ClusterMembership) private readonly cluster: ClusterMembership,
  ) {}

  @Public() @Get() @Header('Cache-Control','no-store')
  @ApiResponse(healthy) @ApiAdditionalResponse(503)
  status() { return this.ready(); }

  @Public({anonymous:true}) @Get('ready') @Header('Cache-Control','no-store')
  @ApiResponse(healthy) @ApiAdditionalResponse(503)
  async ready() {
    await this.cluster.readiness();
    return { status: 'ok' };
  }

  @Public({anonymous:true}) @Get('live') @Header('Cache-Control','no-store')
  @ApiResponse(healthy)
  live() {
    return { status:'ok' };
  }
}
