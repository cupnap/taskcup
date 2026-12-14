import {Controller, Delete, Get, HttpCode, Inject, Injectable, Param, Patch, Post, Req} from '@nestjs/common';
import {
  customFieldContextPatchSchema, customFieldContextSchema, customFieldOptionSchema, idSchema, isVersionCustomField, pageResultSchema, pageSchema,
  type Actor, type CustomFieldContext,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, Require, UnscopedParams, parse, type ActorRequest} from '../../core';
import {ApiDocumentBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration} from '../../core/issue-configuration';
import {byName, queryPage} from '../../core/pagination';
import {invalidateQueryFields} from '../query';
import {CustomFieldDefinitions} from './definitions';
import {contextColumns} from './registry';
import {requirePluginFieldType} from './plugin-types';
import {queueComputedFieldBackfill,requireIdleField} from './transfer';
import {invalid, normalizedOptions, validatedValue} from './validation';

const empty = z.object({}).strict();
const contextResult = customFieldContextSchema.extend({
  id: idSchema,
  options: z.array(customFieldOptionSchema),
});
const missingContext = () => new ApiError(404, 'NOT_FOUND', 'Custom field context not found');

@Injectable()
export class CustomFieldContexts {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(CustomFieldDefinitions) private readonly definitions: CustomFieldDefinitions,
  ) {}

  list(projectId: string | null, fieldId: string, input: unknown) {
    const id = parse(idSchema, fieldId);
    const page = parse(pageSchema, input);
    return this.db.transaction(async ({client}) => {
      await this.definitions.load(client, projectId, id, 'share');
      return queryPage<CustomFieldContext>(this.db, {
        sql: `SELECT ${contextColumns} FROM customfield_contexts WHERE field_id=$1`, values: [id],
      }, page, byName, client);
    });
  }

  async save(actor: Actor, projectId: string | null, fieldId: string, body: unknown, contextId?: string) {
    const field = parse(idSchema, fieldId);
    const id = contextId === undefined ? null : parse(idSchema, contextId);
    const result = await this.db.transaction(async (tx) => {
      const {client,publish}=tx;
      await lockIssueConfiguration(client);
      await this.definitions.check(actor, projectId, client);
      const definition = await this.definitions.load(client, projectId, field, 'update');
      await requireIdleField(client, field);
      let old: CustomFieldContext | undefined;
      let inputDefault = true;
      let input: z.infer<typeof customFieldContextSchema>;
      if (id) {
        const patch = parse(customFieldContextPatchSchema, body);
        inputDefault = Object.hasOwn(patch, 'defaultValue');
        old = (await client.query<CustomFieldContext>(
          `SELECT ${contextColumns} FROM customfield_contexts WHERE id=$1 AND field_id=$2`,
          [id, field],
        )).rows[0];
        if (!old) throw missingContext();
        const {id: _oldId, ...data} = old;
        input = parse(customFieldContextSchema, {...data, ...patch});
      } else {
        input = parse(customFieldContextSchema, body);
      }
      if (/[\p{Cs}]/u.test(input.name)) invalid('Invalid context name');
      await this.definitions.checkContext(client, projectId, input);
      if (!projectId && definition.pluginType)
        await requirePluginFieldType(client,definition.pluginType,input.projectIds);
      const {rows: [conflict]} = await client.query<{duplicateName: boolean}>(
        `SELECT lower(name)=lower($3) AS "duplicateName" FROM customfield_contexts
         WHERE field_id=$1 AND id IS DISTINCT FROM $2
         AND (lower(name)=lower($3) OR customfield_contexts_overlap(project_ids,type_ids,$4::uuid[],$5::uuid[]))
         ORDER BY "duplicateName" DESC LIMIT 1`,
        [field, id, input.name, projectId ? [projectId] : input.projectIds, input.typeIds],
      );
      if (conflict?.duplicateName)
        throw new ApiError(409, 'CUSTOMFIELD_DUPLICATE_CONTEXT', 'Another context uses this name');
      if (conflict)
        throw new ApiError(409, 'CUSTOMFIELD_OVERLAPPING_CONTEXT', 'Another context covers these projects and issue types');
      await this.definitions.checkName(client, definition.name, projectId, input, field, false);
      const options = normalizedOptions(definition.kind, input.options, old?.options);
      if (definition.pluginType?.valueExpression && input.defaultValue!=null)
        invalid('A calculated app field cannot have a manual default');
      const defaultValue = await validatedValue(
        {...definition, options}, input.defaultValue, projectId, client, this.access, actor, false,
        isVersionCustomField(definition.kind) ? old?.defaultValue : undefined, inputDefault,
      );
      // The duplicate option check excludes exactly the context being
      // replaced, which also requires an identity for a new context.
      const values = [field, input.name, input.projectIds, input.typeIds, JSON.stringify(options), JSON.stringify(defaultValue)];
      const saved = id
        ? (await client.query<CustomFieldContext>(
          `UPDATE customfield_contexts SET name=$2,project_ids=$3,type_ids=$4,options=$5,default_value=$6
           WHERE field_id=$1 AND id=$7 RETURNING ${contextColumns}`,
          [...values, id],
        )).rows[0]!
        : (await client.query<CustomFieldContext>(
          `INSERT INTO customfield_contexts(field_id,name,project_ids,type_ids,options,default_value)
           VALUES($1,$2,$3,$4,$5,$6) RETURNING ${contextColumns}`,
          values,
        )).rows[0]!;
      await this.definitions.checkOptions(client, definition, old, saved, saved.id);
      await this.definitions.protectWorkflow(client, field, projectId);
      publish({type: 'query.fields.changed', payload: {}});
      publish({
        type: 'customfields.context.changed',
        payload: {projectId: projectId ?? undefined, actorId: actor.id, fieldId: definition.id, contextId: saved.id, operation: id ? 'updated' : 'created'},
      });
      if (definition.pluginType?.valueExpression && (!old ||
        JSON.stringify([...old.projectIds].sort())!==JSON.stringify([...saved.projectIds].sort()) ||
        JSON.stringify([...old.typeIds].sort())!==JSON.stringify([...saved.typeIds].sort())))
        await queueComputedFieldBackfill(tx,actor.id,projectId,definition);
      return saved;
    });
    invalidateQueryFields();
    return result;
  }

  async remove(actor: Actor, projectId: string | null, fieldId: string, contextId: string) {
    const field = parse(idSchema, fieldId);
    const id = parse(idSchema, contextId);
    await this.db.transaction(async ({client, publish}) => {
      await lockIssueConfiguration(client);
      await this.definitions.check(actor, projectId, client);
      const definition = await this.definitions.load(client, projectId, field, 'update');
      await requireIdleField(client, field);
      const {rows: [removed]} = await client.query<CustomFieldContext>(
        `DELETE FROM customfield_contexts WHERE field_id=$1 AND id=$2 RETURNING ${contextColumns}`,
        [field, id],
      );
      if (!removed) throw missingContext();
      await this.definitions.checkOptions(client, definition, removed, null, removed.id);
      await this.definitions.protectWorkflow(client, field, projectId);
      publish({type: 'query.fields.changed', payload: {}});
      publish({
        type: 'customfields.context.changed',
        payload: {projectId: projectId ?? undefined, actorId: actor.id, fieldId: definition.id, contextId: removed.id, operation: 'deleted'},
      });
    });
    invalidateQueryFields();
  }
}

@Controller('projects/:projectId/custom-fields/:projectFieldId/contexts')
@Require('customfields.manage', 'projectId')
export class ProjectFieldContexts {
  constructor(@Inject(CustomFieldContexts) private readonly contexts: CustomFieldContexts) {}

  @Get()
  @ApiResponse(pageResultSchema(contextResult))
  list(@Param('projectId') projectId: string, @Param('projectFieldId') id: string, @ApiQuery(pageSchema) query: unknown) {
    return this.contexts.list(projectId, id, query);
  }

  @Post()
  @ApiResponse(contextResult)
  create(
    @Req() request: ActorRequest, @Param('projectId') projectId: string, @Param('projectFieldId') id: string,
    @ApiDocumentBody(customFieldContextSchema) body: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.contexts.save(request.actor, projectId, id, body);
  }

  @Patch(':contextId')
  @UnscopedParams('contextId')
  @ApiResponse(contextResult)
  update(
    @Req() request: ActorRequest, @Param('projectId') projectId: string, @Param('projectFieldId') id: string,
    @ApiParam('contextId', idSchema) contextId: string, @ApiDocumentBody(customFieldContextPatchSchema) body: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.contexts.save(request.actor, projectId, id, body, contextId);
  }

  @Delete(':contextId')
  @UnscopedParams('contextId')
  @HttpCode(204)
  remove(
    @Req() request: ActorRequest, @Param('projectId') projectId: string, @Param('projectFieldId') id: string,
    @ApiParam('contextId', idSchema) contextId: string, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.contexts.remove(request.actor, projectId, id, contextId);
  }
}

@Controller('custom-fields/:globalFieldId/contexts')
@Require('customfields.global')
export class GlobalFieldContexts {
  constructor(@Inject(CustomFieldContexts) private readonly contexts: CustomFieldContexts) {}

  @Get()
  @UnscopedParams('globalFieldId')
  @ApiResponse(pageResultSchema(contextResult))
  list(@ApiParam('globalFieldId', idSchema) id: string, @ApiQuery(pageSchema) query: unknown) {
    return this.contexts.list(null, id, query);
  }

  @Post()
  @UnscopedParams('globalFieldId')
  @ApiResponse(contextResult)
  create(
    @Req() request: ActorRequest, @ApiParam('globalFieldId', idSchema) id: string,
    @ApiDocumentBody(customFieldContextSchema) body: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.contexts.save(request.actor, null, id, body);
  }

  @Patch(':contextId')
  @UnscopedParams('globalFieldId', 'contextId')
  @ApiResponse(contextResult)
  update(
    @Req() request: ActorRequest, @ApiParam('globalFieldId', idSchema) id: string,
    @ApiParam('contextId', idSchema) contextId: string, @ApiDocumentBody(customFieldContextPatchSchema) body: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.contexts.save(request.actor, null, id, body, contextId);
  }

  @Delete(':contextId')
  @UnscopedParams('globalFieldId', 'contextId')
  @HttpCode(204)
  remove(
    @Req() request: ActorRequest, @ApiParam('globalFieldId', idSchema) id: string, @ApiParam('contextId', idSchema) contextId: string,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.contexts.remove(request.actor, null, id, contextId);
  }
}
