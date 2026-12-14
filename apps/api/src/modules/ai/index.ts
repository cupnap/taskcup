import {Controller,Get,Header,HttpCode,Inject,Module,Post,Put,Req} from '@nestjs/common';
import {aiAdminUsageSchema,aiAvailabilitySchema,aiJobInputSchema,aiJobSchema,aiPublicJobInputSchema,aiSettingsInputSchema,aiSettingsSchema,
  aiUsageSchema,idSchema} from '@taskcup/shared';
import {ApiError,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiResponse} from '../../core/api-schema';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as QueryModule} from '../query';
import {featureModule as ReleasesModule} from '../releases';
import {SecretsModule} from '../secrets';
import {AiJobs} from './jobs';
import {AiProvider} from './provider';
import {AiSearch,AiSearchController} from './search';
import {AiSemanticRetention} from './semantic-index';
import {AiSemanticTasks} from './semantic-search';
import {AiSimilarTasks} from './similar-search';
import {AiConfiguration} from './settings';
import {AiTasks} from './tasks';
import {AiTextTasks} from './text-tasks';
import {AiUsage} from './usage';
import {AiRetention,AiWorker} from './worker';

@Controller('admin/ai')
@Require('ai.manage')
class AiAdminController {
  constructor(@Inject(AiConfiguration) private readonly settings:AiConfiguration,@Inject(AiUsage) private readonly usage:AiUsage) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(aiSettingsSchema)
  read() { return this.settings.read(); }

  @Put() @Header('Cache-Control','no-store') @ApiAdditionalResponse(409) @ApiResponse(aiSettingsSchema)
  save(@ApiBody(aiSettingsInputSchema) body:unknown) {
    return this.settings.save(parse(aiSettingsInputSchema,body));
  }

  @Get('usage') @Header('Cache-Control','no-store') @ApiResponse(aiAdminUsageSchema)
  meters(@Req() req:ActorRequest) { return this.usage.read(req.actor.id,true); }
}

@Controller('ai')
@Require('ai.use')
class AiController {
  constructor(@Inject(AiConfiguration) private readonly settings:AiConfiguration,@Inject(AiJobs) private readonly jobs:AiJobs,
    @Inject(AiUsage) private readonly usage:AiUsage) {}

  @Get('features') @ApiResponse(aiAvailabilitySchema)
  features() { return this.settings.availability(); }

  @Get('usage') @Header('Cache-Control','no-store') @ApiResponse(aiUsageSchema)
  meters(@Req() req:ActorRequest) { return this.usage.read(req.actor.id,false); }

  @Post('jobs') @HttpCode(202) @Header('Cache-Control','no-store') @ApiAdditionalResponse(404,409,429) @ApiResponse(aiJobSchema)
  start(@Req() req:ActorRequest,@ApiBody(aiPublicJobInputSchema) body:unknown) {
    const input=parse(aiJobInputSchema,body);
    if (input.feature==='chat') throw new ApiError(400,'INVALID_INPUT','Use the chat endpoint to start a conversation');
    return this.jobs.create(req.actor,input);
  }

  @Get('jobs/:aiJobId') @UnscopedParams('aiJobId') @Header('Cache-Control','no-store') @ApiAdditionalResponse(404) @ApiResponse(aiJobSchema)
  job(@Req() req:ActorRequest,@ApiParam('aiJobId',idSchema) id:unknown) {
    return this.jobs.read(req.actor,parse(idSchema,id));
  }
}

@Module({
  imports:[SecretsModule,IssuesModule,QueryModule,ReleasesModule],
  controllers:[AiAdminController,AiController,AiSearchController],
  providers:[AiConfiguration,AiTasks,AiProvider,AiUsage,AiJobs,AiWorker,AiRetention,AiTextTasks,AiSearch,AiSimilarTasks,
    AiSemanticTasks,AiSemanticRetention],
  exports:[AiConfiguration,AiProvider,AiUsage,AiJobs,AiTasks,AiSearch],
})
export class featureModule {}

export {registerAiSearchSource} from './search';
export {AiSearch} from './search';
export {AiJobs} from './jobs';
export {AiActionFailure,AiTaskBusy,AiTasks,aiBadResult,aiContextChanged,aiNotFound,aiTextResult,type AiContextAccess,type AiTask} from './tasks';
export {AiConfiguration,aiDisabled,type AiConnection} from './settings';
