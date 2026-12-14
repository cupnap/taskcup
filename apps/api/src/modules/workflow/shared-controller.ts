import {Controller, Delete, Get, HttpCode, Inject, Patch, Post, Put, Req} from '@nestjs/common';
import {taskcupPipeline,
  customFieldListSchema, customFieldResponseSchema, idSchema, pageResultSchema, pageSchema, pluginProcessCatalogSchema, sharedWorkflowAssociationSchema, sharedWorkflowAttachSchema,
  sharedWorkflowCreateSchema, sharedWorkflowExportSchema, sharedWorkflowImpactSchema, sharedWorkflowMigrationSchema,
  sharedWorkflowPublishSchema, sharedWorkflowQueuedSchema, sharedWorkflowRenameSchema, sharedWorkflowStateSchema,
  sharedWorkflowSummarySchema, workflowDraftSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {pluginProcessCatalog} from '../../core/plugin-process';
import {CustomFieldDefinitions} from '../customfields';
import {SharedWorkflowPublication} from './shared-publication';

const empty = z.object({}).strict();
const impact = z.object({schemeId: idSchema}).strict();
const uuid = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const option = z.object({id: idSchema, name: z.string()});
const choices = z.object({types: option.array(), resolutions: option.array()});

@Controller('admin/workflow-schemes')
@Require('workflow.admin')
export class SharedWorkflowController {
  constructor(
    @Inject(SharedWorkflowPublication) private readonly shared: SharedWorkflowPublication,
    @Inject(CustomFieldDefinitions) private readonly fields: CustomFieldDefinitions,
    @Inject(Database) private readonly db:Database,
  ) {}

  @Get()
  @ApiResponse(pageResultSchema(sharedWorkflowSummarySchema))
  list(@ApiQuery(pageSchema) query: unknown) {
    return this.shared.list(parse(pageSchema, query));
  }

  @Get('plugin-modules') @ApiResponse(pageResultSchema(pluginProcessCatalogSchema))
  pluginModules(@ApiQuery(pageSchema) query:unknown) {
    return queryPage(this.db,pluginProcessCatalog(null,['conditions','validators','postFunctions']),
      parse(pageSchema,query),{keys:[{column:'pluginKey'},{column:'kind'}],id:{column:'moduleKey'}});
  }

  @Get('types')
  @ApiResponse(choices)
  types(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.choices(req.actor.language);
  }

  @Get('fields')
  @ApiResponse(pageResultSchema(customFieldResponseSchema))
  listFields(@ApiQuery(customFieldListSchema) query: unknown) {
    return this.fields.list(null, query);
  }

  @Post()
  @ApiResponse(sharedWorkflowStateSchema)
  @ApiAdditionalResponse(409)
  create(@Req() req: ActorRequest, @ApiBody(sharedWorkflowCreateSchema) input: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.create(req.actor, parse(sharedWorkflowCreateSchema, input));
  }

  @Post('import')
  @ApiResponse(sharedWorkflowStateSchema)
  @ApiAdditionalResponse(409)
  import(@Req() req: ActorRequest, @ApiBody(sharedWorkflowExportSchema) input: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.create(req.actor, parse(sharedWorkflowExportSchema, input));
  }

  @Get('migrations/:migrationId')
  @UnscopedParams('migrationId')
  @ApiResponse(sharedWorkflowMigrationSchema)
  migration(@ApiParam('migrationId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.migration(parse(uuid, id));
  }

  @Post('migrations/:migrationId/retry')
  @UnscopedParams('migrationId')
  @HttpCode(200)
  @ApiResponse(sharedWorkflowMigrationSchema)
  @ApiAdditionalResponse(409)
  retry(@Req() req: ActorRequest, @ApiParam('migrationId', idSchema) id: string, @ApiBody(empty) input: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    parse(empty, input ?? {});
    return this.shared.retry(req.actor, parse(uuid, id));
  }

  @Get(':schemeId')
  @UnscopedParams('schemeId')
  @ApiResponse(sharedWorkflowStateSchema)
  read(@ApiParam('schemeId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.read(parse(uuid, id));
  }

  @Get(':schemeId/impact')
  @UnscopedParams('schemeId')
  @ApiResponse(sharedWorkflowImpactSchema)
  @ApiAdditionalResponse(409)
  impact(@Req() req: ActorRequest, @ApiParam('schemeId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.impact(req.actor, parse(uuid, id));
  }

  @Get(':schemeId/export')
  @UnscopedParams('schemeId')
  @ApiResponse(sharedWorkflowExportSchema)
  export(@ApiParam('schemeId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.export(parse(uuid, id));
  }

  @Patch(':schemeId')
  @UnscopedParams('schemeId')
  @ApiResponse(sharedWorkflowStateSchema)
  @ApiAdditionalResponse(409)
  rename(@Req() req: ActorRequest, @ApiParam('schemeId', idSchema) id: string, @ApiBody(sharedWorkflowRenameSchema) input: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.rename(req.actor, parse(uuid, id), parse(sharedWorkflowRenameSchema, input));
  }

  @Delete(':schemeId')
  @UnscopedParams('schemeId')
  @HttpCode(204)
  @ApiAdditionalResponse(409)
  async remove(@Req() req: ActorRequest, @ApiParam('schemeId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    await this.shared.remove(req.actor, parse(uuid, id));
  }

  @Put(':schemeId/draft')
  @UnscopedParams('schemeId')
  @ApiResponse(sharedWorkflowStateSchema)
  @ApiAdditionalResponse(409)
  draft(@Req() req: ActorRequest, @ApiParam('schemeId', idSchema) id: string, @ApiBody(workflowDraftSchema) input: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    const {version, scheme} = parse(workflowDraftSchema, input);
    return this.shared.draft(req.actor, parse(uuid, id), version, scheme);
  }

  @Post(':schemeId/publish')
  @UnscopedParams('schemeId')
  @HttpCode(202)
  @ApiResponse(sharedWorkflowQueuedSchema)
  @ApiAdditionalResponse(409)
  publish(
    @Req() req: ActorRequest, @ApiParam('schemeId', idSchema) id: string,
    @ApiBody(sharedWorkflowPublishSchema) input: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.shared.publish(req.actor, parse(uuid, id), parse(sharedWorkflowPublishSchema, input));
  }
}

@Controller('projects/:projectId/workflow/scheme')
export class ProjectWorkflowSchemeController {
  constructor(@Inject(SharedWorkflowPublication) private readonly shared: SharedWorkflowPublication) {}

  @Get()
  @Require('workflow.manage', 'projectId')
  @ApiResponse(sharedWorkflowAssociationSchema)
  read(@ApiParam('projectId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.association(parse(uuid, id));
  }

  @Get('export')
  @Require('workflow.admin')
  @UnscopedParams('projectId')
  @ApiResponse(sharedWorkflowExportSchema)
  export(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.shared.exportProject(req.actor, parse(uuid, id));
  }

  @Get('impact')
  @Require('workflow.admin')
  @UnscopedParams('projectId')
  @ApiResponse(sharedWorkflowImpactSchema)
  @ApiAdditionalResponse(409)
  impact(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: string, @ApiQuery(impact) query: unknown) {
    return this.shared.impact(req.actor, parse(impact, query).schemeId.toLowerCase(), parse(uuid, id));
  }

  @Put()
  @Require('workflow.admin')
  @UnscopedParams('projectId')
  @HttpCode(202)
  @ApiResponse(sharedWorkflowQueuedSchema)
  @ApiAdditionalResponse(409)
  replace(
    @Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: string,
    @ApiBody(sharedWorkflowAttachSchema) input: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.shared.attach(req.actor, parse(uuid, id), parse(sharedWorkflowAttachSchema, input));
  }
}
