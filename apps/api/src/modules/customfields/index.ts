import { ApiDocumentBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import { customFieldDefinitionSchema, customFieldListSchema, customFieldPatchSchema, customFieldResponseSchema,
  idSchema, installedPluginFieldTypeSchema, nameSchema, pageResultSchema, pageSchema } from '@taskcup/shared';
import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Module,
  Param,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import {z} from 'zod';
import {Database, parse, registerProjectScope, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ClosedFields, markClosedFields, ProjectClosedFields} from './closed-fields';
import {CustomFieldDefinitions} from './definitions';
import {CustomFieldTransfers} from './transfer';
import {GlobalFieldTransfers, ProjectFieldTransfers} from './transfer-routes';
import {CustomFieldContexts, GlobalFieldContexts, ProjectFieldContexts} from './contexts';
import {FieldConfigurationService, FieldConfigurations, FieldConfigurationSchemes, ProjectFieldConfiguration} from './schemes';
import {pluginFieldTypes} from './plugin-types';
export {validatedValue} from './validation';
export {pendingFieldTransfers} from './transfer';
export {removeTransferredFieldValues,storeProjectFieldChanges,applyTypeMigrationFields, assertTypeMigrationDefaults, restoreCustomFieldValuesFrom} from './values';
import './group-references';
import './query';

export {CustomFieldContexts,CustomFieldDefinitions};
export {fieldContextCanNarrow, fieldIsUnused} from './optimizer';
export {moveCustomVersionBatch, retireCustomVersionDefaults} from './version-retirement';
export {currentOptionNames} from './option-names';
export {awaitConfirmation, forgetUnconfirmedRules, heldRuleFields, noteKnownValues, noteUnknownValues, type HeldField, type HeldFields, type ValueKey} from './rule-fields';
export {closedFieldNames, closedFields, leaveWithdrawnFields, shownSince, withdrawnDefinition, withdrawProjectFields, type ClosedField} from './withdrawals';
export {customFieldRegistry, customFieldStorage} from './registry';

const deletion = z.object({confirm: z.literal('true').optional()}).strict();
const empty = z.object({}).strict();
const directoryPage = pageResultSchema(z.object({id: idSchema, name: nameSchema}));
registerProjectScope(
  'projectFieldId',
  async (id, db) =>
    (
      await db.pool.query<{owner: string | null}>(
        'SELECT owner_project_id AS owner FROM customfield_definitions WHERE id=$1',
        [id],
      )
    ).rows[0]?.owner ?? null,
);

@Controller('projects/:projectId/custom-fields')
class ProjectFields {
  constructor(@Inject(CustomFieldDefinitions) private readonly definitions: CustomFieldDefinitions,
    @Inject(Database) private readonly db:Database) {}
  @Get()
  @Require('issue.view', 'projectId')
  @ApiResponse(pageResultSchema(customFieldResponseSchema))
  async list(@Req() request: ActorRequest, @Param('projectId') projectId: string, @ApiQuery(customFieldListSchema) query: unknown) {
    const page = await this.definitions.list(projectId, query, request.actor);
    return parse(customFieldListSchema, query).manage
      ? {...page, items: await markClosedFields(this.db.pool, parse(idSchema, projectId), page.items)} : page;
  }
  @Get('picker/groups')
  @ApiResponse(directoryPage)
  @Require('permissions.manage', 'projectId')
  groups(@ApiQuery(pageSchema) query: unknown) {
    return this.definitions.groups(query);
  }
  @Get('plugin-types')
  @Require('customfields.manage', 'projectId')
  @ApiResponse(pageResultSchema(installedPluginFieldTypeSchema))
  pluginTypes(@Param('projectId') projectId:string, @ApiQuery(pageSchema) query:unknown) {
    return pluginFieldTypes(this.db,[parse(idSchema,projectId)],query);
  }
  @Post()
  @Require('customfields.manage', 'projectId')
  @ApiResponse(customFieldResponseSchema)
  create(
    @Req() request: ActorRequest,
    @Param('projectId') projectId: string,
    @ApiDocumentBody(customFieldDefinitionSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.definitions.save(request.actor, projectId, body);
  }
  @Patch(':projectFieldId')
  @Require('customfields.manage', 'projectId')
  @ApiResponse(customFieldResponseSchema)
  update(
    @Req() request: ActorRequest,
    @Param('projectId') projectId: string,
    @Param('projectFieldId') id: string,
    @ApiDocumentBody(customFieldPatchSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.definitions.save(request.actor, projectId, body, id);
  }
  @Delete(':projectFieldId')
  @Require('customfields.manage', 'projectId')
  @HttpCode(204)
  remove(
    @Req() request: ActorRequest,
    @Param('projectId') projectId: string,
    @Param('projectFieldId') id: string,
    @ApiQuery(deletion) query: unknown,
  ) {
    const {confirm} = parse(deletion, query);
    return this.definitions.remove(request.actor, projectId, id, confirm === 'true');
  }
}

@Controller('custom-fields')
@Require('customfields.global')
class GlobalFields {
  constructor(@Inject(CustomFieldDefinitions) private readonly definitions: CustomFieldDefinitions,
    @Inject(Database) private readonly db:Database) {}
  @Get()
  @ApiResponse(pageResultSchema(customFieldResponseSchema))
  list(@ApiQuery(customFieldListSchema) query: unknown) {
    return this.definitions.list(null, query);
  }
  @Get('picker/groups')
  @ApiResponse(directoryPage)
  @Require('permissions.admin')
  groups(@ApiQuery(pageSchema) query: unknown) {
    return this.definitions.groups(query);
  }
  @Get('plugin-types')
  @ApiResponse(pageResultSchema(installedPluginFieldTypeSchema))
  pluginTypes(@ApiQuery(pageSchema) query:unknown) {
    return pluginFieldTypes(this.db,[],query);
  }
  @Post()
  @ApiResponse(customFieldResponseSchema)
  create(@Req() request: ActorRequest, @ApiDocumentBody(customFieldDefinitionSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.definitions.save(request.actor, null, body);
  }
  @Patch(':globalFieldId')
  @UnscopedParams('globalFieldId')
  @ApiResponse(customFieldResponseSchema)
  update(
    @Req() request: ActorRequest,
    @Param('globalFieldId') id: string,
    @ApiDocumentBody(customFieldPatchSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.definitions.save(request.actor, null, body, id);
  }
  @Delete(':globalFieldId')
  @UnscopedParams('globalFieldId')
  @HttpCode(204)
  remove(@Req() request: ActorRequest, @Param('globalFieldId') id: string, @ApiQuery(deletion) query: unknown) {
    const {confirm} = parse(deletion, query);
    return this.definitions.remove(request.actor, null, id, confirm === 'true');
  }
}

@Module({
  controllers: [ProjectFields, ProjectClosedFields, GlobalFields, FieldConfigurations, FieldConfigurationSchemes, ProjectFieldConfiguration, ProjectFieldContexts, GlobalFieldContexts, ProjectFieldTransfers, GlobalFieldTransfers],
  providers: [CustomFieldDefinitions, ClosedFields, CustomFieldContexts, FieldConfigurationService, CustomFieldTransfers],
  exports: [CustomFieldDefinitions],
})
export class featureModule {}

export {applicableFields} from './registry';
