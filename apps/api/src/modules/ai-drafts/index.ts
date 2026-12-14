import {Controller,Header,Inject,Module,Post,Req} from '@nestjs/common';
import {aiApplyAutomationSchema,aiApplyBacklogSchema,automationRuleSchema,idSchema} from '@taskcup/shared';
import {z} from 'zod';
import {parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiResponse} from '../../core/api-schema';
import {featureModule as AiModule} from '../ai';
import {featureModule as AutomationModule} from '../automation';
import {featureModule as DashboardModule} from '../dashboard';
import {featureModule as IssuesModule,issueCreationResultSchema} from '../issues';
import {featureModule as QueryModule} from '../query';
import {DraftApproval} from './approval';
import {InsightVisibilityRetention} from './retention';
import {DraftTasks} from './tasks';

@Controller('projects/:projectId/ai-drafts/:aiJobId')
class DraftController {
  constructor(@Inject(DraftApproval) private readonly approval:DraftApproval) {}

  @Post('automation') @Require('automation.manage','projectId') @UnscopedParams('aiJobId') @Header('Cache-Control','no-store')
  @ApiAdditionalResponse(400,404,409) @ApiResponse(automationRuleSchema)
  automation(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:unknown,
    @ApiParam('aiJobId',idSchema) id:unknown,@ApiBody(aiApplyAutomationSchema) body:unknown) {
    return this.approval.automation(req.actor,parse(idSchema,project).toLowerCase(),parse(idSchema,id),
      parse(aiApplyAutomationSchema,body).rule);
  }

  @Post('backlog') @Require('ai-drafts.apply','projectId') @UnscopedParams('aiJobId') @Header('Cache-Control','no-store')
  @ApiAdditionalResponse(400,404,409,422) @ApiResponse(z.object({items:z.array(issueCreationResultSchema)}))
  backlog(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:unknown,
    @ApiParam('aiJobId',idSchema) id:unknown,@ApiBody(aiApplyBacklogSchema) body:unknown) {
    return this.approval.backlog(req.actor,parse(idSchema,project).toLowerCase(),parse(idSchema,id),parse(aiApplyBacklogSchema,body));
  }
}

@Module({
  imports:[AiModule,AutomationModule,DashboardModule,IssuesModule,QueryModule],
  providers:[DraftApproval,DraftTasks,InsightVisibilityRetention],
  controllers:[DraftController],
})
export class featureModule {}
