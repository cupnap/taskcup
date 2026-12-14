import {Inject, Injectable} from '@nestjs/common';
import {
  customFieldChoices,
  customFieldDefinitionSchema,
  documentToText, isCustomTextField,
  customFieldTransferRequestSchema,
  idSchema,
  isVersionCustomField,
  customFieldListSchema,
  pageSchema,
  customFieldPatchSchema,
  type Actor,
  type CustomFieldContext,
  type CustomFieldDefinition,
  type CustomFieldOption,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, type Transaction} from '../../core';
import {auditContext} from '../../core/audit';
import {lockIssueConfiguration} from '../../core/issue-configuration';
import {byName, queryPage} from '../../core/pagination';
import type {IssueConnection} from '../issues';
import {invalidateQueryFields, requireNoStoredFieldUses, storedFieldUses, visibleFieldUses} from '../query';
import {contextColumns, definitionColumns, effectiveFieldsSql} from './registry';
import {fieldContextCanNarrow, fieldIsUnused, workflowApprovalFieldKindChanged, workflowUsesField} from './optimizer';
import {queueFieldTransfer, requireIdleField, transferredValue, type FieldMove} from './transfer';
import {invalid, isRichFieldValue, normalizedOptions, validatedValue} from './validation';
import {announcePluginFieldCreated, announcePluginFieldUpdate, definitionRenderer, requirePluginFieldPatch, savedPluginFieldType} from './plugin-definitions';
import {convertFieldToPlainText} from './plain-conversion';

type Input = z.infer<typeof customFieldDefinitionSchema>;
type Scope = Pick<Input, 'projectIds' | 'typeIds'>;
type OptionScope = Scope & {options: CustomFieldOption[]};
const missingField = () => new ApiError(404, 'NOT_FOUND', 'Custom field not found');
const inUse = () => new ApiError(409, 'CUSTOMFIELD_IN_USE', 'Existing issue values use this field or option');
function unique(values: string[]) {
  return new Set(values).size === values.length;
}

@Injectable()
export class CustomFieldDefinitions {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async list(projectId: string | null, query: unknown, actor?: Actor) {
    const page = parse(customFieldListSchema, query);
    if (page.typeId && !projectId) invalid('A project is required to filter by issue type');
    if (page.typeId && !(await this.db.pool.query(
      'SELECT id FROM issue_types WHERE project_id=$1 AND id=$2', [projectId, page.typeId],
    )).rowCount) throw new ApiError(404, 'NOT_FOUND', 'Issue type not found');
    if (page.manage && projectId) {
      if (!actor) invalid('A project actor is required to manage fields');
      await this.access.requireProject(actor, 'customfields.manage', projectId, this.db.pool, undefined, 'read');
    }
    if (page.manage && page.typeId) invalid('The management catalog is independent of issue type');
    const selection = projectId
      ? page.manage ? {
        sql: 'SELECT ' + definitionColumns + ` FROM customfield_definitions d
          WHERE d.owner_project_id=$1 OR (d.owner_project_id IS NULL AND customfield_applies(d,$1,NULL))`,
        values: [projectId],
      } : {sql: effectiveFieldsSql('$1::uuid', '$2::uuid'), values: [projectId, page.typeId ?? null]}
      : {sql: 'SELECT ' + definitionColumns + ' FROM customfield_definitions' + (page.manage ? '' : ' WHERE owner_project_id IS NULL'), values: []};
    const result = await queryPage<CustomFieldDefinition>(this.db, selection, page, byName);
    if (projectId && actor) {
      for (const field of result.items) {
        if (field.kind === 'project' && typeof field.defaultValue === 'string' &&
            !(await this.access.can(actor, 'project.view', {projectId: field.defaultValue}, this.db.pool, 'read')))
          field.defaultValue = null;
        if (page.manage && field.ownerProjectId === null) {
          field.options = [];
          field.defaultValue = null;
        }
      }
    }
    return result;
  }

  groups(query: unknown) {
    return queryPage<{id: string; name: string}>(this.db,
      {sql: 'SELECT id,name FROM permission_groups', values: []}, parse(pageSchema, query), byName);
  }

  async checkContext(client: IssueConnection, projectId: string | null, input: Scope) {
    if (
      !unique(input.projectIds) ||
      !unique(input.typeIds) ||
      (projectId && input.projectIds.some((id) => id !== projectId))
    )
      invalid('Invalid field context');
    if (
      input.projectIds.length &&
      (await client.query('SELECT id FROM projects WHERE id=ANY($1::uuid[])', [input.projectIds]))
        .rowCount !== input.projectIds.length
    )
      throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    const bounded = projectId ? [projectId] : input.projectIds;
    if (
      input.typeIds.length &&
      (
        await client.query(
          `SELECT id FROM issue_types WHERE available AND id=ANY($1::uuid[])
            AND (cardinality($2::uuid[])=0 OR project_id=ANY($2::uuid[]))
            ORDER BY id FOR SHARE`,
          [input.typeIds, bounded],
        )
      ).rowCount !== input.typeIds.length
    )
      throw new ApiError(404, 'NOT_FOUND', 'Issue type not found in field context');
  }

  async load(client: IssueConnection, projectId: string | null, id: string, lock: 'share' | 'update') {
    const {rows: [field]} = await client.query<CustomFieldDefinition>(
      `SELECT ${definitionColumns} FROM customfield_definitions
        WHERE id=$1 AND owner_project_id IS NOT DISTINCT FROM $2
        ${lock === 'share' ? 'FOR SHARE' : 'FOR UPDATE'}`,
      [id, projectId],
    );
    if (!field) throw missingField();
    return field;
  }

  async checkName(client: IssueConnection, name: string, projectId: string | null, scope: Scope, fieldId: string | null, includeContexts: boolean) {
    if (/[\p{Cs}]/u.test(name)) invalid('Invalid field name');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('customfield.name:' || lower($1),0))", [name]);
    // Check every scope when renaming the definition. A context mutation only
    // needs to check the proposed scope against other definitions.
    const {rowCount} = await client.query(
      `WITH incoming AS (
         SELECT $4::uuid[] AS project_ids,$5::uuid[] AS type_ids
         UNION ALL SELECT project_ids,type_ids FROM customfield_contexts WHERE field_id=$2 AND $6
       )
       SELECT 1 FROM customfield_definitions d
       CROSS JOIN LATERAL (
         SELECT d.project_ids,d.type_ids
         UNION ALL SELECT c.project_ids,c.type_ids FROM customfield_contexts c WHERE c.field_id=d.id
       ) existing
       CROSS JOIN incoming
       WHERE lower(d.name)=lower($1) AND d.id IS DISTINCT FROM $2
         AND customfield_contexts_overlap(
           CASE WHEN d.owner_project_id IS NULL THEN existing.project_ids ELSE ARRAY[d.owner_project_id] END,
           existing.type_ids,
           CASE WHEN $3::uuid IS NULL THEN incoming.project_ids ELSE ARRAY[$3::uuid] END,
           incoming.type_ids
         ) LIMIT 1`,
      [name, fieldId, projectId, scope.projectIds, scope.typeIds, includeContexts],
    );
    if (rowCount)
      throw new ApiError(409, 'CUSTOMFIELD_DUPLICATE_NAME', 'A field with this name already exists in this context');
  }

  async checkOptions(
    client: IssueConnection,
    field: Pick<CustomFieldDefinition, 'id' | 'ownerProjectId'>,
    old: OptionScope | undefined,
    next: OptionScope | null,
    contextId: string | null = null,
    transferring = false,
  ) {
    const fieldId = field.id;
    const options = next?.options ?? [];
    if (options.length && (await client.query(
      `SELECT 1 FROM (
         SELECT options FROM customfield_definitions WHERE id=$1 AND $2::uuid IS NOT NULL
         UNION ALL SELECT options FROM customfield_contexts WHERE field_id=$1 AND id IS DISTINCT FROM $2
       ) choices CROSS JOIN LATERAL jsonb_array_elements(choices.options) option
       WHERE option->>'id'=ANY($3::text[]) LIMIT 1`,
      [fieldId, contextId, options.map(({id}) => id)],
    )).rowCount) invalid('An option identifier already belongs to another context');
    if (!old?.options.length) return;
    const nextById = new Map(options.map((option) => [option.id, option]));
    const removed = old.options.filter(({id, parentId}) => !nextById.has(id) || nextById.get(id)?.parentId !== parentId);
    if (!transferring && removed.length && (await client.query(
      `SELECT 1 FROM customfield_values WHERE field_id=$1 AND
        (text_value=ANY($2::text[]) OR list_value && $2::text[]) LIMIT 1`,
      [fieldId, removed.map(({id}) => id)],
    )).rowCount) throw inUse();
    const oldProjects = field.ownerProjectId ? [field.ownerProjectId] : [...old.projectIds].sort();
    const oldTypes = [...old.typeIds].sort();
    const scopeChanged = next && (
      (!field.ownerProjectId && JSON.stringify(oldProjects) !== JSON.stringify([...next.projectIds].sort())) ||
      JSON.stringify(oldTypes) !== JSON.stringify([...next.typeIds].sort())
    );
    const former = old.options.filter(({id, name}) => scopeChanged || nextById.get(id)?.name !== name);
    if (former.length) await client.query(
      `INSERT INTO customfield_option_names(field_id,option_id,name,project_ids,type_ids)
       SELECT $1,option.id,option.name,$3::uuid[],$4::uuid[] FROM jsonb_to_recordset($2) AS option(id uuid,name text)
       ON CONFLICT DO NOTHING`,
      [fieldId, JSON.stringify(former), oldProjects, oldTypes],
    );
  }

  // Workflow publication shares the referenced field rows. The mutation
  // checks the live workflows while holding the same row exclusively.
  async protectWorkflow(
    client: IssueConnection, id: string, owner: string | null, deleting = false, excludedContext: string | null = null,
  ) {
    const {rowCount} = await client.query(
      `SELECT 1 FROM workflow_schemes s
       JOIN customfield_definitions d ON d.id=$1::text::uuid
       CROSS JOIN LATERAL jsonb_array_elements(s.live->'workflows') w
       WHERE ($2::uuid IS NULL OR s.project_id=$2) AND ${workflowUsesField('w','$1::text')}
       AND ($3 OR ${workflowApprovalFieldKindChanged('w','$1::text','d.kind')} OR EXISTS (
         SELECT 1 FROM issue_types t WHERE t.project_id=s.project_id AND t.available
           AND (w->'typeIds' ? t.id::text OR (w->'typeIds'='[]' AND NOT EXISTS (
             SELECT 1 FROM jsonb_array_elements(s.live->'workflows') other WHERE other->'typeIds' ? t.id::text
           )))
           AND NOT (customfield_visible(d,s.project_id,t.id) AND ($4::uuid IS NULL OR
             customfield_context_matches(d.project_ids,d.type_ids,s.project_id,t.id) OR EXISTS (
               SELECT FROM customfield_contexts c WHERE c.field_id=d.id AND c.id<>$4
                 AND customfield_context_matches(c.project_ids,c.type_ids,s.project_id,t.id)
             )))
       )) LIMIT 1`,
      [id, owner, deleting, excludedContext],
    );
    if (!owner && (await client.query(
      `SELECT 1 FROM shared_workflow_schemes w
       JOIN customfield_definitions d ON d.id=$1::text::uuid
       CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.draft->'workflows','[]') || (w.live->'workflows')) flow
       WHERE ${workflowUsesField('flow','$1::text')} LIMIT 1`, [id],
    )).rowCount) throw new ApiError(409, 'CUSTOMFIELD_IN_USE', 'A shared workflow uses this field');
    if (rowCount) throw new ApiError(409, 'CUSTOMFIELD_IN_USE', 'A published workflow uses this field');
  }

  async check(actor: Actor, projectId: string | null, client: IssueConnection) {
    if (projectId) await this.access.requireProject(actor, 'customfields.manage', projectId, client);
    else if (!(await this.access.can(actor, 'customfields.global', {}, client)))
      throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
  }

  async save(actor: Actor, projectId: string | null, body: unknown, fieldId?: string) {
    const id = fieldId === undefined ? null : parse(idSchema, fieldId);
    const result = await this.db.transaction(async (tx) => {
      const {client, publish} = tx;
      await lockIssueConfiguration(client);
      if (id) await this.access.lockPermissionChanges(client, 'shared');
      await this.check(actor, projectId, client);
      let input: Input;
      let old: CustomFieldDefinition | undefined;
      let confirmLoss = false;
      let inputDefault = true;
      if (id) {
        const {confirmLoss: confirmed, expectedRevision, ...changes} = parse(customFieldPatchSchema, body);
        confirmLoss = confirmed === true;
        inputDefault = Object.hasOwn(changes, 'defaultValue');
        old = await this.load(client, projectId, id, 'update');
        await requireIdleField(client, id);
        const {id: _id, ownerProjectId: _owner, renderer, pluginType: _type, pluginRevision: _revision, ...fields} = old;
        requirePluginFieldPatch(old, expectedRevision, changes.pluginType);
        const inherited = changes.kind && !isCustomTextField(changes.kind) ? undefined : renderer ?? undefined;
        input = parse(customFieldDefinitionSchema, {...fields, renderer: inherited, ...changes});
      } else input = parse(customFieldDefinitionSchema, body);

      const pluginType = await savedPluginFieldType(client, old, input, projectId);
      const options = normalizedOptions(input.kind, input.options, old?.options);
      if (input.required && (input.kind === 'readonly' || input.kind === 'hidden-switch'))
        invalid('System fields cannot be required');
      await this.checkContext(client, projectId, input);
      const renderer = definitionRenderer(pluginType, input);
      if (!renderer && input.renderer !== undefined) invalid('Only text fields support a renderer');
      const losesFormatting = old?.renderer === 'rich' && renderer === 'plain';
      if (losesFormatting) {
        if (!confirmLoss) invalid('Confirm the loss of formatting before changing the renderer');
        if (!await this.access.canViewAllProjectIssues(actor, projectId, client))
          throw new ApiError(403, 'EDITOR_CONVERSION_FORBIDDEN', 'Changing the renderer requires access to the affected projects');
      }
      const candidate = losesFormatting && !inputDefault && isRichFieldValue(input.defaultValue)
        ? documentToText(input.defaultValue) : input.defaultValue;
      const defaultValue = await validatedValue(
        {...input, options, renderer, pluginType}, candidate, projectId, client, this.access, actor, false,
        isVersionCustomField(input.kind) && old?.kind === input.kind ? old.defaultValue : undefined, inputDefault,
      );
      await this.checkName(client, input.name, projectId, input, id, true);
      const args = [
        input.name,
        input.kind,
        input.projectIds,
        input.typeIds,
        input.required,
        JSON.stringify(options),
        JSON.stringify(defaultValue),
        projectId,
        input.description,
        input.helpText,
        renderer,
      ];
      publish({type: 'query.fields.changed', payload: {}});
      if (old) {
        if (old.name.toLowerCase() !== input.name.toLowerCase())
          await requireNoStoredFieldUses(client,this.access,actor,old.id,true);
        if (old.kind !== input.kind && (await client.query(
          `SELECT 1 FROM customfield_values WHERE field_id=$1
           UNION ALL SELECT 1 FROM customfield_contexts WHERE field_id=$1
           UNION ALL SELECT 1 FROM customfield_configuration_rules WHERE field_id=$1 AND (
             (required AND $2 IN ('readonly','hidden-switch'))
             OR (renderer IS NOT NULL AND $2 NOT IN ('text','textarea','readonly'))
           ) LIMIT 1`,
          [id, input.kind],
        )).rowCount) throw new ApiError(409, 'CUSTOMFIELD_IN_USE', 'Existing values, contexts or rules use this field type');
        await this.checkOptions(client, old, old, {...input, options});
        const {rows: [updated]} = await client.query<CustomFieldDefinition>(
          `UPDATE customfield_definitions SET name=$1,kind=$2,project_ids=$3,type_ids=$4,required=$5,options=$6,default_value=$7,
             description=$9,help_text=$10,renderer=$11,plugin_revision=plugin_revision+1
           WHERE owner_project_id IS NOT DISTINCT FROM $8 AND id=$12 RETURNING ${definitionColumns}`,
          [...args, id],
        );
        if (old.kind !== input.kind ||
            JSON.stringify(old.projectIds) !== JSON.stringify(input.projectIds) ||
            JSON.stringify(old.typeIds) !== JSON.stringify(input.typeIds))
          await this.protectWorkflow(client, old.id, projectId);
        const conversionQueued = losesFormatting && await convertFieldToPlainText(tx, actor.id, projectId, old);
        if (!conversionQueued) await announcePluginFieldUpdate(tx, actor.id, projectId, pluginType, old, updated!, input);
        return updated!;
      }
      const {rows:[created]}=await client.query<CustomFieldDefinition>(
        `INSERT INTO customfield_definitions(name,kind,project_ids,type_ids,required,options,default_value,owner_project_id,
            description,help_text,renderer,plugin_type,plugin_revision)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,CASE WHEN $12::jsonb IS NOT NULL THEN 1 END)
         RETURNING ${definitionColumns}`,
        [...args,pluginType],
      );
      await announcePluginFieldCreated(tx, actor.id, projectId, pluginType, created!);
      return created!;
    });
    invalidateQueryFields();
    return result;
  }

  async startTransfer(actor: Actor, projectId: string | null, fieldId: string, input: unknown) {
    const id = parse(idSchema, fieldId);
    const request = parse(customFieldTransferRequestSchema, input);
    return this.db.transaction(async (tx) => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      await this.check(actor, projectId, client);
      const field = await this.load(client, projectId, id, 'update');
      await requireIdleField(client, id);
      if (request.operation === 'delete-field') {
        await requireNoStoredFieldUses(client,this.access,actor,id);
        await this.protectWorkflow(client, id, projectId, true);
        return queueFieldTransfer(tx, actor.id, projectId, {field, sourceIds: [], targetId: null, deleteField: true}, {
          type:'customfields.definition.changed', payload:{fieldId:id, projectId:projectId ?? undefined, actorId:actor.id, operation:'deleted'},
        });
      }

      const contextId = request.contextId;
      const context = contextId ? (await client.query<CustomFieldContext>(
        `SELECT ${contextColumns} FROM customfield_contexts WHERE field_id=$1 AND id=$2`, [id, contextId],
      )).rows[0] : undefined;
      if (contextId && !context) throw new ApiError(404, 'NOT_FOUND', 'Custom field context not found');
      const deletingContext = request.operation === 'delete-context';
      const source = context ?? field;
      const option = request.operation === 'delete-option' ? source.options.find(({id}) => id === request.optionId) : undefined;
      if (request.operation === 'delete-option' && !option) throw new ApiError(404, 'NOT_FOUND', 'Custom field option not found');
      const removed = option
        ? source.options.filter(({id, parentId}) => id === option.id || parentId === option.id)
        : source.options;
      const sourceIds = removed.map(({id}) => id);
      const replacements = deletingContext ? field.options : source.options;
      const target = replacements.find(({id}) => id === request.targetId);
      if (request.targetId && (!target || target.disabled || sourceIds.includes(target.id) ||
          target.parentId !== option?.parentId || replacements.some(({id,disabled}) => id === target.parentId && disabled)))
        invalid('Choose an enabled replacement at the same level');
      const {rows: [all]} = await client.query<{options: CustomFieldOption[]}>(
        `SELECT coalesce(jsonb_agg(option),'[]'::jsonb) AS options FROM (
           SELECT options FROM customfield_definitions WHERE id=$1
           UNION ALL SELECT options FROM customfield_contexts WHERE field_id=$1
         ) choices CROSS JOIN LATERAL jsonb_array_elements(choices.options) option`, [id],
      );
      const move: FieldMove = {
        field: {id, name: field.name, kind: field.kind, options: all!.options},
        contextId, sourceIds, targetId: request.targetId,
        deleteContext: deletingContext,
        clearContextValues: deletingContext && !customFieldChoices.some(kind => kind === field.kind),
      };
      if (deletingContext) await this.protectWorkflow(client, id, projectId, false, contextId!);
      await this.checkOptions(client, field, source, deletingContext ? null : {
        ...source, options: source.options.filter(({id}) => !sourceIds.includes(id)),
      }, contextId ?? null, true);
      // Move an option default in the scheduling transaction. A pending context
      // is handled at write time, and its default disappears with the context.
      if (!deletingContext && source.defaultValue != null) {
        const table = contextId ? 'customfield_contexts' : 'customfield_definitions';
        await client.query(`UPDATE ${table} SET default_value=$2 WHERE id=$1`, [
          contextId ?? id, JSON.stringify(transferredValue(move, source.defaultValue as string | string[])),
        ]);
      }
      const scope = {projectId:projectId ?? undefined, actorId:actor.id, fieldId:id};
      return queueFieldTransfer(tx, actor.id, projectId, move, contextId
        ? {type:'customfields.context.changed', payload:{...scope, contextId, operation:deletingContext ? 'deleted' : 'updated'}}
        : {type:'customfields.definition.changed', payload:{...scope, operation:'updated'}});
    });
  }

  private async lockOptimizerField(client: PoolClient, actor: Actor, id: string, applicableOnly = false) {
    await lockIssueConfiguration(client);
    await this.access.lockPermissionChanges(client,'shared');
    const {rows:[resource]} = await client.query<{owner:string|null}>(
      'SELECT owner_project_id AS owner FROM customfield_definitions WHERE id=$1',[id]);
    if (!resource) throw missingField();
    if (resource.owner) {
      const scope = {projectId:resource.owner};
      if (!(await this.access.can(actor,'project.view',scope,client,'read')) ||
          !(await this.access.can(actor,'customfields.manage',scope,client,'read'))) throw missingField();
    }
    await this.check(actor,resource.owner,client);
    const field = await this.load(client,resource.owner,id,'update');
    const coverage = this.access.completeIssueCoverage(actor);
    const visible = this.access.accessibleProjects(actor,'project.view','read');
    const params = [...coverage.values,id];
    const fieldId = '$'+params.length;
    const projectDenied = applicableOnly ? ` OR p.id NOT IN (SELECT id FROM (
      ${visible.sql.replace(/\$(\d+)/g,(_,index: string) => '$'+(params.length+Number(index)))}
    ) allowed)` : '';
    if (applicableOnly) params.push(...visible.values);
    const {rows:[rights]} = await client.query<{complete:boolean}>(`
      SELECT NOT EXISTS (
        SELECT FROM projects p JOIN customfield_definitions d ON d.id=${fieldId}
        WHERE (${applicableOnly ? 'customfield_applies(d,p.id,NULL)' : 'd.owner_project_id IS NULL OR p.id=d.owner_project_id'})
          AND (p.id NOT IN (${coverage.sql})${projectDenied})
      ) AS complete`,params);
    if (!rights?.complete)
      throw new ApiError(409,'CUSTOMFIELD_CLEANUP_RESTRICTED','Cleanup requires access to all issue security levels in the field scope');
    const audit = auditContext.getStore();
    if (audit) audit.projectId = field.ownerProjectId;
    return field;
  }

  async removeUnused(actor: Actor, fieldId: string) {
    const id = parse(idSchema,fieldId);
    await this.db.transaction(async tx => {
      const {client} = tx;
      const field = await this.lockOptimizerField(client,actor,id);
      await requireNoStoredFieldUses(client,this.access,actor,id);
      const {rows:[candidate]} = await client.query<{unused:boolean}>(
        `SELECT ${fieldIsUnused('d')} AS unused FROM customfield_definitions d WHERE d.id=$1`,[id]);
      if (!candidate?.unused) throw new ApiError(409,'CUSTOMFIELD_IN_USE','The field is in use');
      await this.deleteEmpty(tx,actor,field);
    });
    invalidateQueryFields();
  }

  async narrowContext(actor: Actor, fieldId: string) {
    const id = parse(idSchema,fieldId);
    const result = await this.db.transaction(async ({client,publish}) => {
      const field = await this.lockOptimizerField(client,actor,id,true);
      const notNarrowable = () => new ApiError(409,'CUSTOMFIELD_NOT_NARROWABLE','This field has no global context eligible for narrowing');
      const {rows:[candidate]} = await client.query<{narrowable:boolean}>(
        `SELECT ${fieldContextCanNarrow('d')} AS narrowable FROM customfield_definitions d WHERE id=$1`,[id]);
      if (!candidate?.narrowable) throw notNarrowable();
      const uses = (await storedFieldUses(client,this.access,actor,id)).get(id) ?? [];
      const broad = uses.filter(({projectId}) => projectId === null);
      if (broad.length) {
        const visible = visibleFieldUses(broad);
        throw new ApiError(409,'CUSTOMFIELD_IN_USE','Saved queries need this field to remain available across projects',
          visible.length ? {dependencies:visible} : undefined);
      }
      // Preserve stored values and history, including issues in the trash.
      const {rows} = await client.query<{id:string}>(`
        SELECT i.project_id AS id FROM customfield_values v JOIN issues i ON i.id=v.issue_id
          WHERE v.field_id=$1 AND customfield_context_matches('{}',$3::uuid[],i.project_id,i.type_id)
        UNION
        SELECT i.project_id FROM issue_history h JOIN issues i ON i.id=h.issue_id
          WHERE h.field='customFields.'||$1::uuid::text AND h.field LIKE 'customFields.%'
            AND customfield_context_matches('{}',$3::uuid[],i.project_id,i.type_id)
        UNION
        SELECT i.project_id FROM issue_history h JOIN issues i ON i.id=h.issue_id
          WHERE h.field='customFields' AND customfield_context_matches('{}',$3::uuid[],i.project_id,i.type_id) AND EXISTS (
            SELECT FROM unnest(ARRAY[h.old_value,h.new_value]) value WHERE
              CASE WHEN jsonb_typeof(value)='string' AND pg_input_is_valid(value#>>'{}','jsonb')
                THEN (value#>>'{}')::jsonb @> jsonb_build_array(jsonb_build_object('id',$1::uuid::text)) ELSE false END
          )
        UNION SELECT unnest($2::uuid[])
        ORDER BY id`,[id,uses.flatMap(({projectId}) => projectId ?? []),field.typeIds]);
      if (!rows.length) throw notNarrowable();
      const projectIds = rows.map(({id}) => id);
      await client.query('UPDATE customfield_definitions SET project_ids=$2 WHERE id=$1',[id,projectIds]);
      publish({type:'query.fields.changed',payload:{}});
      publish({type:'customfields.definition.changed',payload:{fieldId:id,actorId:actor.id,operation:'updated'}});
      return {projectIds};
    });
    invalidateQueryFields();
    return result;
  }

  private async deleteEmpty(tx: Transaction, actor: Actor, field: CustomFieldDefinition) {
    await tx.client.query('DELETE FROM customfield_definitions WHERE id=$1', [field.id]);
    tx.publish({type: 'query.fields.changed', payload: {}});
    tx.publish({type:'customfields.definition.changed', payload:{
      fieldId:field.id, projectId:field.ownerProjectId ?? undefined, actorId:actor.id, operation:'deleted',
    }});
  }

  async remove(actor: Actor, projectId: string | null, fieldId: string, confirmed: boolean) {
    const id = parse(idSchema, fieldId);
    await this.db.transaction(async (tx) => {
      const {client} = tx;
      await lockIssueConfiguration(client, projectId ? 'read' : 'write');
      await this.check(actor, projectId, client);
      const field = await this.load(client, projectId, id, 'update');
      await requireIdleField(client, id);
      await requireNoStoredFieldUses(client,this.access,actor,id);
      if (!confirmed && (await client.query(
        'SELECT 1 FROM customfield_values v JOIN issues i ON i.id=v.issue_id WHERE field_id=$1 AND deleted_at IS NULL LIMIT 1',
        [id],
      )).rowCount)
        throw inUse();
      await this.protectWorkflow(client, id, projectId, true);
      if (!projectId) await client.query('SELECT screens_remove_custom_fields(ARRAY[$1::text])', [field.id]);
      if ((await client.query('SELECT FROM customfield_values WHERE field_id=$1 LIMIT 1', [id])).rowCount) {
        await queueFieldTransfer(tx, actor.id, projectId, {field, sourceIds: [], targetId: null, deleteField: true}, {
          type:'customfields.definition.changed', payload:{fieldId:id, projectId:projectId ?? undefined, actorId:actor.id, operation:'deleted'},
        });
      } else {
        await this.deleteEmpty(tx, actor, field);
      }
    });
    invalidateQueryFields();
  }
}
