import { Controller, HttpCode, Inject, Module, Post, Req } from '@nestjs/common';
import { taskcupRecord, idSchema } from '@taskcup/shared';
import { z } from 'zod';
import type { Request } from 'express';
import { SignedPublic, UnscopedParams } from '../../core';
import { ApiBody, ApiParam, ApiResponse } from '../../core/api-schema';
import { SecretsModule } from '../secrets';
import { featureModule as IssuesModule } from '../issues';
import { featureModule as WorklogModule } from '../worklog';
import { VcsAdminController } from './admin';
import { VcsConnections } from './connections';
import { VcsBranchWriter } from './branch-writer';
import { VcsDeliveries } from './deliveries';
import { IssueDevelopment, VcsDevelopmentController } from './development';
import './query';
import { VcsJobs } from './jobs';
import { VcsSmartWork } from './smart-work';
import './providers/bitbucket';
import './providers/bitbucket-dc';
import './providers/gitea';
import './providers/github';
import './providers/gitlab';

const providerPayloadSchema = taskcupRecord(z.string(),z.unknown())
  .describe('Signed repository, pull request, CI, deployment or security event JSON from the configured Git provider');
const hookAcceptedSchema = z.object({accepted:z.literal(true)}).strict();

@Controller('vcs/hooks')
class VcsHookController {
  constructor(@Inject(VcsDeliveries) private readonly deliveries:VcsDeliveries) {}

  @Post(':id')
  @SignedPublic()
  @UnscopedParams('id')
  @HttpCode(202)
  @ApiResponse(hookAcceptedSchema)
  async post(@ApiParam('id',idSchema) id:string, @Req() request:Request, @ApiBody(providerPayloadSchema) body:unknown) {
    await this.deliveries.accept(id,request.headers,body);
    return {accepted:true};
  }
}

@Module({
  imports:[SecretsModule,IssuesModule,WorklogModule],
  controllers:[VcsAdminController,VcsDevelopmentController,VcsHookController],
  providers:[VcsConnections,VcsDeliveries,VcsJobs,VcsSmartWork,IssueDevelopment,VcsBranchWriter],
  exports:[IssueDevelopment,VcsBranchWriter],
})
export class featureModule {}
export {IssueDevelopment,VcsBranchWriter};
export {displayDevelopmentItem, type VcsDevelopmentRow} from './development';
