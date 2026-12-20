import { ApiBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import { customFieldListSchema, pageResultSchema, pageSchema, pluginProcessCatalogSchema, workflowDraftSchema, workflowPublishSchema, workflowSchemeSchema, workflowStateSchema } from '@taskcup/shared';
import {Controller, Get, HttpCode, Inject, Module, Param, Post, Put, Req} from '@nestjs/common';
import {z} from 'zod';
import {ApiError, Database, parse, Require, type ActorRequest} from '../../core';
import {demoMode} from '../../core/demo-mode';
import {queryPage} from '../../core/pagination';
import {pluginProcessCatalog} from '../../core/plugin-process';
import {CustomFieldDefinitions, featureModule as FieldsModule} from '../customfields';
import {IssueReader, featureModule as IssuesModule} from '../issues';
import {SecretsModule} from '../secrets';
import {PluginWorkflowRules} from './plugin-rules';
import {IssueApprovalsController, ProjectApprovalsController} from './approval-controllers';
import {ApprovalNotices} from './approval-notices';
import {ApprovalPublicationWorker} from './approval-publication';
import {ApprovalReconciliation} from './approval-reconciliation';
import {ApprovalRosterFillWorker} from './approval-roster-fill';
import {ApprovalRetention} from './approval-retention';
import {WorkflowApprovals} from './approvals';
import {WorkflowPolicy} from './policy';
import {WorkflowPublication} from './publication';
import {ProjectWorkflowSchemeController, SharedWorkflowController} from './shared-controller';
import {SharedWorkflowPublication} from './shared-publication';
import {SharedWorkflowWorker} from './shared-worker';
import './approval-query';
export {liveWorkflowRevision, validateWorkflowReferences} from './publication';
export {validatePresetApprovers} from './approval-storage';
export {readScheme, selectWorkflow} from './policy';
export {mapWorkflowFields, mapWorkflowStatuses, workflowCustomFields} from './scheme-mapping';
export {projectWorkflowDefinition, workflowTypeBindings} from './shared-projection';

const empty = z.object({}).strict();
@Controller('projects/:projectId/workflow')
@Require('workflow.manage', 'projectId')
class WorkflowController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(WorkflowPublication) private readonly workflows: WorkflowPublication,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(CustomFieldDefinitions) private readonly definitions: CustomFieldDefinitions,
  ) {}

  @Get('issue-options')
  options(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.reader.options(project, req.actor.language);
  }

  @Get('plugin-modules') @ApiResponse(pageResultSchema(pluginProcessCatalogSchema))
  pluginModules(@Param('projectId') project:string,@ApiQuery(pageSchema) query:unknown) {
    return queryPage(this.db,pluginProcessCatalog([project],['conditions','validators','postFunctions']),
      parse(pageSchema,query),{keys:[{column:'pluginKey'},{column:'kind'}],id:{column:'moduleKey'}});
  }

  @Get('custom-fields')
  fields(@Param('projectId') project: string, @ApiQuery(customFieldListSchema) query: unknown) {
    return this.definitions.list(project, query);
  }

  @Get('diagram')
  @Require('project.view', 'projectId')
  @ApiResponse(workflowSchemeSchema)
  async diagram(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiQuery(empty) query: unknown) {
    if (!demoMode()) throw new ApiError(404,'NOT_FOUND','Resource not found');
    parse(empty,query);
    return (await this.workflows.state(project,req.actor.language)).live;
  }

  @Get()
  @ApiResponse(workflowStateSchema)
  read(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.workflows.state(project, req.actor.language);
  }
  @Put('draft')
  @ApiResponse(workflowStateSchema)
  save(
    @Req() req: ActorRequest,
    @Param('projectId') project: string,
    @ApiBody(workflowDraftSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.workflows.save(req.actor, project, body);
  }
  @Post('publish')
  @ApiResponse(workflowStateSchema)
  @HttpCode(200)
  publish(
    @Req() req: ActorRequest,
    @Param('projectId') project: string,
    @ApiBody(workflowPublishSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.workflows.publish(req.actor, project, body);
  }
}

@Module({
  imports: [IssuesModule, FieldsModule, SecretsModule],
  providers: [WorkflowPolicy, PluginWorkflowRules, WorkflowPublication, SharedWorkflowPublication, SharedWorkflowWorker,
    WorkflowApprovals, ApprovalNotices, ApprovalPublicationWorker, ApprovalReconciliation, ApprovalRosterFillWorker,
    ApprovalRetention], exports: [WorkflowPublication],
  controllers: [WorkflowController, SharedWorkflowController, ProjectWorkflowSchemeController,
    IssueApprovalsController, ProjectApprovalsController],
})
export class featureModule {}
export {WorkflowPublication};
export {registerWorkflowTransitionGuard} from './rule-checks';

export {workflowSecurityMutationsInScope} from './rule-effects';
