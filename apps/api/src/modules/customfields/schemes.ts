import {Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post, Put, Req} from '@nestjs/common';
import {
  customFieldConfigurationSchema, customFieldSchemeAssignmentSchema, customFieldSchemeSchema,
  idSchema, nameSchema, optionalWithoutDefault, pageResultSchema, pageSchema,
  type Actor, type CustomFieldConfiguration, type CustomFieldKind, type CustomFieldScheme,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest, type Transaction} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName, queryPage} from '../../core/pagination';
import {invalidateQueryFields} from '../query';
import {workflowUsesField} from './optimizer';
import {invalid} from './validation';

const configurationPatch = customFieldConfigurationSchema.partial().extend({
  description: optionalWithoutDefault(customFieldConfigurationSchema.shape.description),
  rules: optionalWithoutDefault(customFieldConfigurationSchema.shape.rules),
}).refine((input) => Object.keys(input).length > 0);
const schemePatch = customFieldSchemeSchema.partial().extend({
  description: optionalWithoutDefault(customFieldSchemeSchema.shape.description),
  mappings: optionalWithoutDefault(customFieldSchemeSchema.shape.mappings),
}).refine((input) => Object.keys(input).length > 0);
const assignmentSchema = customFieldSchemeAssignmentSchema.extend({schemeName: z.string().nullable()});
const visibilityQuery = z.object({typeId: idSchema}).strict();
const visibilitySchema = z.object({
  reason: z.enum(['visible', 'context', 'hidden', 'source']),
  schemeId: idSchema.nullable(),
  configurationId: idSchema.nullable(),
}).strict();
const namedSchema = z.object({id: idSchema, name: nameSchema, description: z.string()}).strict();
const empty = z.object({}).strict();
const configurations = `SELECT c.id,c.name,c.description,coalesce((
  SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'fieldId',r.field_id,'hidden',r.hidden,'required',r.required,'renderer',r.renderer,'description',r.description
  )) ORDER BY r.field_id)
  FROM customfield_configuration_rules r WHERE r.configuration_id=c.id
),'[]'::jsonb) AS rules FROM customfield_configurations c`;
const schemes = `SELECT s.id,s.name,s.description,s.default_configuration_id AS "defaultConfigurationId",
  coalesce((SELECT jsonb_agg(jsonb_build_object('typeId',m.type_id,'configurationId',m.configuration_id) ORDER BY m.type_id)
    FROM customfield_scheme_types m WHERE m.scheme_id=s.id),'[]'::jsonb) AS mappings FROM customfield_schemes s`;

type Connection = Pick<PoolClient, 'query'>;
type Assignment = z.infer<typeof assignmentSchema>;
type Visibility = z.infer<typeof visibilitySchema>;
type ConfigurationEvent = {
  projectId?: string;
  configurationId?: string;
  schemeId?: string;
  operation: 'created' | 'updated' | 'deleted' | 'assigned';
};

function missing(subject: string): never {
  throw new ApiError(404, 'NOT_FOUND', subject + ' not found');
}
function conflict(message: string): never {
  throw new ApiError(409, 'CONFLICT', message);
}

function publishConfigurationChange(tx: Transaction, actor: Actor, event: ConfigurationEvent) {
  tx.publish({type: 'customfields.configuration.changed', payload: {...event, actorId: actor.id}});
  tx.publish({type: 'query.fields.changed', payload: {}});
}

async function assertWorkflowFieldsVisible(client: Connection, scope: 'project' | 'configuration' | 'scheme', id: string) {
  const filter = {
    project: 'w.project_id=$1',
    scheme: 'ps.scheme_id=$1',
    configuration: 'r.configuration_id=$1',
  }[scope];
  if ((await client.query(
    `SELECT 1 FROM workflow_schemes w
     JOIN customfield_project_schemes ps ON ps.project_id=w.project_id
     JOIN issue_types t ON t.project_id=w.project_id AND t.available
     JOIN customfield_configuration_rules r ON r.configuration_id=customfield_configuration(w.project_id,t.id) AND r.hidden
     WHERE ${filter} AND EXISTS (
       SELECT FROM jsonb_array_elements(w.live->'workflows') flow
       WHERE (flow->'typeIds' ? t.id::text OR (flow->'typeIds'='[]' AND NOT EXISTS (
         SELECT FROM jsonb_array_elements(w.live->'workflows') explicit WHERE explicit->'typeIds' ? t.id::text
       ))) AND ${workflowUsesField('flow','r.field_id::text')}
     ) LIMIT 1`,
    [id],
  )).rowCount) throw new ApiError(409, 'CUSTOMFIELD_IN_USE', 'A published workflow uses a field hidden by this configuration');
}

// Publications and issue writes in unaffected projects can proceed.
async function lockSchemeProjects(client: PoolClient, scope: 'scheme' | 'configuration', id: string) {
  const filter = scope === 'scheme' ? 's.id=$1' : `s.default_configuration_id=$1 OR EXISTS (
    SELECT 1 FROM customfield_scheme_types m WHERE m.scheme_id=s.id AND m.configuration_id=$1
  )`;
  const {rows} = await client.query<{project_id: string}>(
    `SELECT a.project_id FROM customfield_project_schemes a JOIN customfield_schemes s ON s.id=a.scheme_id
     WHERE ${filter} ORDER BY a.project_id`, [id],
  );
  for (const {project_id} of rows) await lockProjectIssueConfiguration(client, project_id, 'write');
}

async function validateRules(client: Connection, rules: CustomFieldConfiguration['rules']) {
  if (new Set(rules.map(({fieldId}) => fieldId)).size !== rules.length)
    invalid('Configure each field only once');
  if (!rules.length) return;
  const {rows} = await client.query<{id: string; kind: CustomFieldKind}>(
    'SELECT id,kind FROM customfield_definitions WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
    [rules.map(({fieldId}) => fieldId)],
  );
  const kindById = new Map(rows.map(({id, kind}) => [id, kind]));
  for (const rule of rules) {
    const kind = kindById.get(rule.fieldId);
    if (!kind) missing('Custom field');
    if (rule.renderer && kind !== 'text' && kind !== 'textarea' && kind !== 'readonly')
      invalid('Only text fields support a renderer');
    if (rule.required && (kind === 'readonly' || kind === 'hidden-switch'))
      invalid('System fields cannot be required');
  }
}

async function canonicalMappings(
  client: Connection, mappings: CustomFieldScheme['mappings'], previous: CustomFieldScheme['mappings'] = [],
) {
  if (!mappings.length) return [];
  const {rows} = await client.query<{input: string; canonical: string; available: boolean}>(
    `SELECT input.id AS input,c.id AS canonical,
       c.retired_at IS NULL AND coalesce(t.available,true) AS available
     FROM unnest($1::uuid[]) input(id)
     LEFT JOIN issue_types t ON t.id=input.id
     JOIN issue_type_catalogue c ON c.id=coalesce(t.catalogue_id,input.id)`,
    [mappings.map(({typeId}) => typeId)],
  );
  const byInput = new Map(rows.map((row) => [row.input, row]));
  const retained = new Set(previous.map(({typeId}) => typeId));
  const seen = new Set<string>();
  return mappings.map(({typeId, configurationId}) => {
    const type = byInput.get(typeId);
    if (!type || (!type.available && !retained.has(type.canonical))) missing('Issue type');
    const id = type.canonical;
    if (seen.has(id)) invalid('Configure each issue type only once');
    seen.add(id);
    return {typeId: id, configurationId};
  });
}

@Injectable()
export class FieldConfigurationService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private async write<T>(actor: Actor, operation: (tx: Transaction) => Promise<T>) {
    const result = await this.db.transaction(async (tx) => {
      const {client} = tx;
      if (!(await this.access.can(actor, 'customfields.global', {}, client, 'write')))
        throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
      await lockIssueConfiguration(client);
      // Keep scheme assignments and catalogue edits mutually consistent.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('customfields.schemes',0))");
      return operation(tx);
    });
    invalidateQueryFields();
    return result;
  }

  listConfigurations(query: unknown) {
    return queryPage<CustomFieldConfiguration>(this.db, {sql: configurations}, parse(pageSchema, query), byName);
  }

  listSchemes(query: unknown) {
    return queryPage<CustomFieldScheme>(this.db, {sql: schemes}, parse(pageSchema, query), byName);
  }

  async schemeOptions(actor: Actor, id: string, query: unknown) {
    const {projectId} = await this.access.resolveScope('projectId', id);
    await this.access.requireProject(actor, 'customfields.global', projectId, this.db.pool, undefined, 'read');
    return queryPage<z.infer<typeof namedSchema>>(
      this.db, {sql: 'SELECT id,name,description FROM customfield_schemes'}, parse(pageSchema, query), byName,
    );
  }

  async configuration(input: string, client: Connection = this.db.pool) {
    const id = parse(idSchema, input);
    const {rows: [configuration]} = await client.query<CustomFieldConfiguration>(configurations + ' WHERE c.id=$1', [id]);
    return configuration ?? missing('Field configuration');
  }

  async scheme(input: string, client: Connection = this.db.pool) {
    const id = parse(idSchema, input);
    const {rows: [scheme]} = await client.query<CustomFieldScheme>(schemes + ' WHERE s.id=$1', [id]);
    return scheme ?? missing('Field configuration scheme');
  }

  saveConfiguration(actor: Actor, input: unknown, id?: string) {
    const changes = id ? parse(configurationPatch, input) : parse(customFieldConfigurationSchema, input);
    return this.write(actor, async (tx) => {
      const {client} = tx;
      const previous = id ? await this.configuration(id, client) : undefined;
      const {name, description, rules} = parse(customFieldConfigurationSchema, {
        name: previous?.name, description: previous?.description, rules: previous?.rules, ...changes,
      });
      if (/[\p{Cs}]/u.test(name)) invalid('Invalid field configuration name');
      if (changes.rules) {
        if (previous) await lockSchemeProjects(client, 'configuration', previous.id);
        await validateRules(client, rules);
      }
      const {rows: [record]} = await client.query<{id: string}>(previous
        ? `UPDATE customfield_configurations SET name=$1,description=$2 WHERE id=$3 AND NOT EXISTS (
            SELECT FROM customfield_configurations WHERE lower(name)=lower($1) AND id<>$3
          ) RETURNING id`
        : `INSERT INTO customfield_configurations(name,description) VALUES($1,$2)
          ON CONFLICT(lower(name)) DO NOTHING RETURNING id`,
        previous ? [name, description, previous.id] : [name, description],
      );
      if (!record) conflict('A field configuration with this name already exists');
      if (changes.rules) {
        await client.query('DELETE FROM customfield_configuration_rules WHERE configuration_id=$1', [record.id]);
        if (rules.length) await client.query(
          `INSERT INTO customfield_configuration_rules(configuration_id,field_id,hidden,required,renderer,description)
           SELECT $1,rule."fieldId",rule.hidden,rule.required,rule.renderer,rule.description
           FROM jsonb_to_recordset($2) AS rule("fieldId" uuid,hidden boolean,required boolean,renderer text,description text)`,
          [record.id, JSON.stringify(rules)],
        );
        await assertWorkflowFieldsVisible(client, 'configuration', record.id);
      }
      publishConfigurationChange(tx, actor, {configurationId: record.id, operation: previous ? 'updated' : 'created'});
      return this.configuration(record.id, client);
    });
  }

  removeConfiguration(actor: Actor, input: string) {
    return this.write(actor, async (tx) => {
      const {client} = tx;
      const {id} = await this.configuration(input, client);
      if ((await client.query(
        `SELECT 1 FROM customfield_schemes WHERE default_configuration_id=$1
         UNION ALL SELECT 1 FROM customfield_scheme_types WHERE configuration_id=$1 LIMIT 1`, [id],
      )).rowCount) conflict('A scheme uses this field configuration');
      await client.query('DELETE FROM customfield_configurations WHERE id=$1', [id]);
      publishConfigurationChange(tx, actor, {configurationId: id, operation: 'deleted'});
      return {id};
    });
  }

  saveScheme(actor: Actor, input: unknown, id?: string) {
    const changes = id ? parse(schemePatch, input) : parse(customFieldSchemeSchema, input);
    return this.write(actor, async (tx) => {
      const {client} = tx;
      const previous = id ? await this.scheme(id, client) : undefined;
      const {name, description, defaultConfigurationId, mappings} = parse(customFieldSchemeSchema, {
        name: previous?.name, description: previous?.description, defaultConfigurationId: previous?.defaultConfigurationId,
        mappings: previous?.mappings, ...changes,
      });
      if (/[\p{Cs}]/u.test(name)) invalid('Invalid field configuration scheme name');
      if (previous && (changes.mappings || changes.defaultConfigurationId))
        await lockSchemeProjects(client, 'scheme', previous.id);
      const resolved = changes.mappings ? await canonicalMappings(client, mappings, previous?.mappings) : mappings;
      const configurationIds = [...new Set([defaultConfigurationId, ...resolved.map(({configurationId}) => configurationId)])];
      if ((await client.query(
        'SELECT id FROM customfield_configurations WHERE id=ANY($1::uuid[])', [configurationIds],
      )).rowCount !== configurationIds.length) missing('Field configuration');
      const {rows: [record]} = await client.query<{id: string}>(previous
        ? `UPDATE customfield_schemes SET name=$1,description=$2,default_configuration_id=$3 WHERE id=$4 AND NOT EXISTS (
            SELECT FROM customfield_schemes WHERE lower(name)=lower($1) AND id<>$4
          ) RETURNING id`
        : `INSERT INTO customfield_schemes(name,description,default_configuration_id) VALUES($1,$2,$3)
          ON CONFLICT(lower(name)) DO NOTHING RETURNING id`,
        previous ? [name, description, defaultConfigurationId, previous.id] : [name, description, defaultConfigurationId],
      );
      if (!record) conflict('A field configuration scheme with this name already exists');
      if (changes.mappings) {
        await client.query('DELETE FROM customfield_scheme_types WHERE scheme_id=$1', [record.id]);
        if (resolved.length) await client.query(
          `INSERT INTO customfield_scheme_types(scheme_id,type_id,configuration_id)
           SELECT $1,mapping."typeId",mapping."configurationId"
           FROM jsonb_to_recordset($2) AS mapping("typeId" uuid,"configurationId" uuid)`,
          [record.id, JSON.stringify(resolved)],
        );
      }
      if (changes.mappings || changes.defaultConfigurationId) await assertWorkflowFieldsVisible(client, 'scheme', record.id);
      publishConfigurationChange(tx, actor, {schemeId: record.id, operation: previous ? 'updated' : 'created'});
      return this.scheme(record.id, client);
    });
  }

  removeScheme(actor: Actor, input: string) {
    return this.write(actor, async (tx) => {
      const {client} = tx;
      const {id} = await this.scheme(input, client);
      if ((await client.query('SELECT FROM customfield_project_schemes WHERE scheme_id=$1 LIMIT 1', [id])).rowCount)
        conflict('A project uses this field configuration scheme');
      await client.query('DELETE FROM customfield_schemes WHERE id=$1', [id]);
      publishConfigurationChange(tx, actor, {schemeId: id, operation: 'deleted'});
      return {id};
    });
  }

  async assignment(projectId: string, client: Connection = this.db.pool): Promise<Assignment> {
    const {rows: [row]} = await client.query<Assignment>(
      `SELECT s.id AS "schemeId",s.name AS "schemeName" FROM projects p
       LEFT JOIN customfield_project_schemes a ON a.project_id=p.id
       LEFT JOIN customfield_schemes s ON s.id=a.scheme_id WHERE p.id=$1`, [projectId],
    );
    return row ?? missing('Project');
  }

  async assign(actor: Actor, id: string, input: unknown) {
    const {schemeId} = parse(customFieldSchemeAssignmentSchema, input);
    const {projectId} = await this.access.resolveScope('projectId', id);
    return this.write(actor, async (tx) => {
      const {client} = tx;
      await lockProjectIssueConfiguration(client, projectId, 'write');
      await this.access.requireProject(actor, 'customfields.global', projectId, client, undefined, 'write');
      const current = await this.assignment(projectId, client);
      if (schemeId === current.schemeId) return current;
      if (schemeId) {
        if ((await client.query("SELECT 1 FROM projects WHERE id=$1 AND management='team'",[projectId])).rowCount)
          throw new ApiError(409,'CONFLICT','Projects with project-local configuration use their own field settings');
        await this.scheme(schemeId, client);
        await client.query(
          `INSERT INTO customfield_project_schemes(project_id,scheme_id) VALUES($1,$2)
           ON CONFLICT(project_id) DO UPDATE SET scheme_id=excluded.scheme_id`, [projectId, schemeId],
        );
        await assertWorkflowFieldsVisible(client, 'project', projectId);
      } else await client.query('DELETE FROM customfield_project_schemes WHERE project_id=$1', [projectId]);
      publishConfigurationChange(tx, actor, {projectId, schemeId: schemeId ?? undefined, operation: 'assigned'});
      return this.assignment(projectId, client);
    });
  }

  async visibility(projectId: string, fieldInput: string, query: unknown): Promise<Visibility> {
    const fieldId = parse(idSchema, fieldInput);
    const {typeId} = parse(visibilityQuery, query);
    const {rows: [type]} = await this.db.pool.query<{id: string}>(
      'SELECT id FROM issue_types WHERE project_id=$1 AND (id=$2 OR catalogue_id=$2) ORDER BY (id=$2) DESC LIMIT 1',
      [projectId, typeId],
    );
    if (!type) missing('Issue type');
    const {rows: [field]} = await this.db.pool.query<Visibility>(
      `SELECT CASE WHEN NOT customfield_applies(d,$1,$2) THEN 'context'
         WHEN customfield_visible(d,$1,$2) THEN 'visible'
         WHEN EXISTS (SELECT FROM customfield_withdrawals w WHERE w.project_id=$1 AND w.field_id=d.id AND w.hidden) THEN 'source' ELSE 'hidden' END AS reason,
         a.scheme_id AS "schemeId",customfield_configuration($1,$2) AS "configurationId"
       FROM customfield_definitions d LEFT JOIN customfield_project_schemes a ON a.project_id=$1
       WHERE d.id=$3 AND (d.owner_project_id=$1 OR (d.owner_project_id IS NULL AND EXISTS (
         SELECT FROM issue_types t WHERE t.project_id=$1 AND customfield_applies(d,$1,t.id)
       )))`,
      [projectId, type.id, fieldId],
    );
    return field ?? missing('Custom field');
  }
}

@Controller('custom-fields/configurations')
@Require('customfields.global')
export class FieldConfigurations {
  constructor(@Inject(FieldConfigurationService) private readonly service: FieldConfigurationService) {}
  @Get()
  @ApiResponse(pageResultSchema(customFieldConfigurationSchema.extend({id: idSchema})))
  list(@ApiQuery(pageSchema) query: unknown) {
    return this.service.listConfigurations(query);
  }
  @Get(':fieldConfigurationId')
  @UnscopedParams('fieldConfigurationId')
  @ApiResponse(customFieldConfigurationSchema.extend({id: idSchema}))
  get(@ApiParam('fieldConfigurationId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.configuration(id);
  }
  @Post()
  @ApiResponse(customFieldConfigurationSchema.extend({id: idSchema}))
  create(@Req() req: ActorRequest, @ApiBody(customFieldConfigurationSchema) input: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.saveConfiguration(req.actor, input);
  }
  @Patch(':fieldConfigurationId')
  @UnscopedParams('fieldConfigurationId')
  @ApiResponse(customFieldConfigurationSchema.extend({id: idSchema}))
  update(
    @Req() req: ActorRequest, @ApiParam('fieldConfigurationId', idSchema) id: string,
    @ApiBody(configurationPatch) input: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.service.saveConfiguration(req.actor, input, id);
  }
  @Delete(':fieldConfigurationId')
  @UnscopedParams('fieldConfigurationId')
  @HttpCode(204)
  async remove(@Req() req: ActorRequest, @ApiParam('fieldConfigurationId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    await this.service.removeConfiguration(req.actor, id);
  }
}

@Controller('custom-fields/schemes')
@Require('customfields.global')
export class FieldConfigurationSchemes {
  constructor(@Inject(FieldConfigurationService) private readonly service: FieldConfigurationService) {}
  @Get()
  @ApiResponse(pageResultSchema(customFieldSchemeSchema.extend({id: idSchema})))
  list(@ApiQuery(pageSchema) query: unknown) {
    return this.service.listSchemes(query);
  }
  @Get(':fieldSchemeId')
  @UnscopedParams('fieldSchemeId')
  @ApiResponse(customFieldSchemeSchema.extend({id: idSchema}))
  get(@ApiParam('fieldSchemeId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.scheme(id);
  }
  @Post()
  @ApiResponse(customFieldSchemeSchema.extend({id: idSchema}))
  create(@Req() req: ActorRequest, @ApiBody(customFieldSchemeSchema) input: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.saveScheme(req.actor, input);
  }
  @Patch(':fieldSchemeId')
  @UnscopedParams('fieldSchemeId')
  @ApiResponse(customFieldSchemeSchema.extend({id: idSchema}))
  update(
    @Req() req: ActorRequest, @ApiParam('fieldSchemeId', idSchema) id: string,
    @ApiBody(schemePatch) input: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.service.saveScheme(req.actor, input, id);
  }
  @Delete(':fieldSchemeId')
  @UnscopedParams('fieldSchemeId')
  @HttpCode(204)
  async remove(@Req() req: ActorRequest, @ApiParam('fieldSchemeId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    await this.service.removeScheme(req.actor, id);
  }
}

@Controller('projects/:projectId/custom-fields')
@Require('customfields.manage', 'projectId')
export class ProjectFieldConfiguration {
  constructor(@Inject(FieldConfigurationService) private readonly service: FieldConfigurationService) {}
  @Get('scheme')
  @ApiResponse(assignmentSchema)
  assignment(@ApiParam('projectId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.service.assignment(id);
  }
  @Get('scheme/options')
  @Require('customfields.global')
  @UnscopedParams('projectId')
  @ApiResponse(pageResultSchema(namedSchema))
  options(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: string, @ApiQuery(pageSchema) query: unknown) {
    return this.service.schemeOptions(req.actor, id, query);
  }
  @Put('scheme')
  @Require('customfields.global')
  @UnscopedParams('projectId')
  @ApiResponse(assignmentSchema)
  assign(
    @Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: string,
    @ApiBody(customFieldSchemeAssignmentSchema) input: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.service.assign(req.actor, id, input);
  }
  @Get(':diagnosticFieldId/visibility')
  @UnscopedParams('diagnosticFieldId')
  @ApiResponse(visibilitySchema)
  visibility(
    @ApiParam('projectId', idSchema) projectId: string, @ApiParam('diagnosticFieldId', idSchema) fieldId: string,
    @ApiQuery(visibilityQuery) query: unknown,
  ) {
    return this.service.visibility(projectId, fieldId, query);
  }
}
