import {Controller, Delete, Get, HttpCode, Inject, Module, Patch, Post, Put, Req} from '@nestjs/common';
import {taskcupPipeline,
  idSchema, pageResultSchema, pageSchema, screenAssignmentSchema, screenEntryInputSchema, screenEntrySaveSchema, screenEntrySchema,
  screenEntryUpdateSchema, screenKindSchema, screenLayoutSchema, screenLayoutSettingsSchema, screenOptionSchema,
  screenVersionSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {ScreenConfiguration} from './configuration';
import {RestProjectScreenScheme, RestScreenCatalogue} from './rest';

export {
  hasScreenValue, issueScreenColumns, issueScreenJoins, projectScreenFieldOptions, resolveIssueScreens, resolveScreenLayout, screenIssueType,
  screenVisibleFields, visibleIssueScreen,
} from './resolver';

const empty = z.object({}).strict();
const id = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const types = z.array(z.object({id: idSchema, name: z.string(), isDefault: z.boolean()}).strict());
const choices = pageSchema.extend({kind: z.enum(['fields', 'types'])});
const deletion = z.object({version: taskcupPipeline(taskcupPipeline(z.string().regex(/^[0-9]{1,10}$/).transform(Number)).pipe(screenVersionSchema))}).strict();

@Controller('admin/screens')
@Require('screens.manage')
class ScreenCatalogueController {
  constructor(@Inject(ScreenConfiguration) private readonly configuration: ScreenConfiguration) {}

  @Get('options')
  @ApiResponse(pageResultSchema(screenOptionSchema))
  options(@ApiQuery(choices) query: unknown) {
    const {kind, ...page} = parse(choices, query);
    return this.configuration.choices(kind, page);
  }

  @Get(':kind')
  @UnscopedParams('kind')
  @ApiResponse(pageResultSchema(screenEntrySchema))
  list(@ApiParam('kind', screenKindSchema) kind: unknown, @ApiQuery(pageSchema) query: unknown) {
    return this.configuration.list(parse(screenKindSchema, kind), parse(pageSchema, query));
  }

  @Post(':kind')
  @UnscopedParams('kind')
  @ApiResponse(screenEntrySaveSchema)
  @ApiAdditionalResponse(404, 409)
  create(
    @Req() req: ActorRequest, @ApiParam('kind', screenKindSchema) kind: unknown, @ApiBody(screenEntryInputSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.configuration.save(req.actor, parse(screenKindSchema, kind), body);
  }

  @Get(':kind/:entryId')
  @UnscopedParams('kind', 'entryId')
  @ApiResponse(screenEntrySchema)
  get(
    @ApiParam('kind', screenKindSchema) kind: unknown, @ApiParam('entryId', id) entryId: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.configuration.get(parse(screenKindSchema, kind), parse(id, entryId));
  }

  @Patch(':kind/:entryId')
  @UnscopedParams('kind', 'entryId')
  @ApiResponse(screenEntrySaveSchema)
  @ApiAdditionalResponse(409)
  update(
    @Req() req: ActorRequest, @ApiParam('kind', screenKindSchema) kind: unknown, @ApiParam('entryId', id) entryId: unknown,
    @ApiBody(screenEntryUpdateSchema) body: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.configuration.save(req.actor, parse(screenKindSchema, kind), body, parse(id, entryId));
  }

  @Delete(':kind/:entryId')
  @UnscopedParams('kind', 'entryId')
  @HttpCode(204)
  @ApiAdditionalResponse(409)
  async remove(
    @Req() req: ActorRequest, @ApiParam('kind', screenKindSchema) kind: unknown, @ApiParam('entryId', id) entryId: unknown,
    @ApiQuery(deletion) query: unknown,
  ) {
    await this.configuration.remove(req.actor, parse(screenKindSchema, kind), parse(id, entryId), parse(deletion, query).version);
  }
}

@Controller('projects/:projectId/screens')
@Require('screens.configure', 'projectId')
class ProjectScreenConfigurationController {
  constructor(@Inject(ScreenConfiguration) private readonly configuration: ScreenConfiguration) {}

  @Get('settings')
  @ApiResponse(screenAssignmentSchema)
  assignment(@ApiParam('projectId', id) projectId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.configuration.assignment(parse(id, projectId));
  }

  @Get('schemes')
  @ApiResponse(pageResultSchema(screenOptionSchema))
  schemes(@ApiParam('projectId', id) projectId: unknown, @ApiQuery(pageSchema) query: unknown) {
    parse(id, projectId);
    return this.configuration.projectSchemes(parse(pageSchema, query));
  }

  @Get('types')
  @ApiResponse(types)
  types(@Req() req: ActorRequest, @ApiParam('projectId', id) projectId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.configuration.projectTypes(parse(id, projectId), req.actor.language);
  }

  @Put('scheme')
  @ApiResponse(screenAssignmentSchema)
  @ApiAdditionalResponse(409)
  assign(
    @Req() req: ActorRequest, @ApiParam('projectId', id) projectId: unknown, @ApiBody(screenAssignmentSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.configuration.assign(req.actor, parse(id, projectId), parse(screenAssignmentSchema, body));
  }

  @Get('layout/:typeId')
  @UnscopedParams('typeId')
  @ApiResponse(screenLayoutSettingsSchema)
  getLayout(
    @ApiParam('projectId', id) projectId: unknown, @ApiParam('typeId', id) typeId: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.configuration.layout(parse(id, projectId), parse(id, typeId));
  }

  @Put('layout/:typeId')
  @UnscopedParams('typeId')
  @ApiResponse(screenLayoutSettingsSchema)
  @ApiAdditionalResponse(409)
  saveLayout(
    @Req() req: ActorRequest, @ApiParam('projectId', id) projectId: unknown, @ApiParam('typeId', id) typeId: unknown,
    @ApiBody(screenLayoutSchema) body: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.configuration.saveLayout(req.actor, parse(id, projectId), parse(id, typeId), parse(screenLayoutSchema, body));
  }
}

@Module({
  controllers: [ScreenCatalogueController, ProjectScreenConfigurationController,RestScreenCatalogue,RestProjectScreenScheme],
  providers: [ScreenConfiguration],
})
export class featureModule {}
