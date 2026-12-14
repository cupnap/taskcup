import {constantText, localeSql} from '../../core/issue-constant-text';
import type {AppLocale} from '@taskcup/shared';
import {Inject, Injectable} from '@nestjs/common';
import {
  idSchema, screenCoreFields, screenCreateFields, screenEditFields, screenInputSchema, screenSchemeInputSchema, screenSchemeUpdateSchema,
  screenUpdateSchema, screenVersionSchema, typeScreenSchemeInputSchema, typeScreenSchemeUpdateSchema, workflowCoreFields,
  type Actor, type Screen, type ScreenAssignment, type ScreenKind, type ScreenLayout, type ScreenOption,
  type ScreenSaveWarning, type ScreenScheme, type TypeScreenScheme,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, type Transaction} from '../../core';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName, queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {projectScreenFieldOptions, resolveIssueScreens, resolveScreenLayout, screenIssueType, visibleIssueScreen} from './resolver';

type Connection = Pick<Transaction['client'], 'query'>;
type PageRequest = {limit: number; cursor?: string};
type Entry = Screen | ScreenScheme | TypeScreenScheme;
type Operation = 'created' | 'updated' | 'deleted';

const screenTables = {
  screens: 'issue_screens',
  'screen-schemes': 'issue_screen_schemes',
  'type-screen-schemes': 'issue_type_screen_schemes',
} as const;
const selectColumns = {
  screens: 's.tabs,s.required',
  'screen-schemes': `s.default_screen_id AS "defaultScreenId",s.create_screen_id AS "createScreenId",
    s.edit_screen_id AS "editScreenId",s.view_screen_id AS "viewScreenId"`,
  'type-screen-schemes': `s.default_scheme_id AS "defaultSchemeId", coalesce((
    SELECT jsonb_agg(jsonb_build_object('typeId',m.type_id,'schemeId',m.screen_scheme_id) ORDER BY m.type_id)
      FROM issue_type_screen_mappings m WHERE m.type_scheme_id=s.id),'[]') AS mappings`,
} satisfies Record<ScreenKind, string>;
const createFields = new Set<string>(screenCreateFields);
const editFields = new Set<string>(screenEditFields);
const editable = new Set([...createFields, ...editFields, 'resolutionId']);
const transitionFields = new Set<string>(workflowCoreFields);
const revision = z.object({version: screenVersionSchema});

const entrySql = (kind: ScreenKind) =>
  `SELECT s.id,s.name,s.description,s.version,${selectColumns[kind]} FROM ${screenTables[kind]} s`;
const missing = () => new ApiError(404, 'NOT_FOUND', 'Screen configuration entry not found');
const stale = () => new ApiError(409, 'SCREEN_STALE', 'Screen configuration has changed. Reload before saving.');
const inUse = () => new ApiError(409, 'SCREEN_IN_USE', 'Remove the references to this screen configuration before deleting it.');

function assertVersion(current: number, supplied: number) {
  if (current !== supplied || current >= 2147483646) throw stale();
}

async function assertReferences(client: Connection, source: string, values: readonly string[]) {
  const ids = [...new Set(values)];
  if (ids.length && (await client.query(source, [ids])).rowCount !== ids.length) throw missing();
}

async function linkedWorkflowScreen(client: Connection, id: string, resolutionFunctionOnly = false) {
  const {rows: [result]} = await client.query<{linked: boolean}>(
    `SELECT EXISTS (
       SELECT FROM (
         SELECT live,draft FROM workflow_schemes
         UNION ALL SELECT live,draft FROM shared_workflow_schemes
       ) schemes
       CROSS JOIN LATERAL unnest(ARRAY[schemes.live,schemes.draft]) state(definition)
       CROSS JOIN LATERAL jsonb_path_query(
         state.definition,'$.workflows[*].transitions[*] ? (@.screenId == $id)',jsonb_build_object('id',$1::text)
       ) AS edge
       WHERE NOT $2::boolean OR edge ? 'resolution'
     ) AS linked`,
    [id, resolutionFunctionOnly],
  );
  return result!.linked;
}

function invalidRequirement(required: readonly string[], supported: ReadonlySet<string>) {
  return required.find(field => !supported.has(field) && !idSchema.safeParse(field).success);
}

const configurableCustomField = `d.owner_project_id IS NULL AND d.kind<>'hidden-switch'
  AND NOT EXISTS (SELECT FROM customfield_transfers tr WHERE tr.field_id=d.id AND tr.delete_field AND tr.state<>'completed')`;

async function availableScreenFields(client: Connection, input: Pick<Screen, 'tabs' | 'required'>) {
  const requested = [...new Set([...input.tabs.flatMap(tab => tab.fields), ...input.required])]
    .filter(field => idSchema.safeParse(field).success);
  if (!requested.length) return {input, removed: []};
  const {rows} = await client.query<{id: string}>(
    `SELECT d.id FROM customfield_definitions d WHERE d.id=ANY($1::uuid[]) AND ${configurableCustomField}`, [requested],
  );
  const found = new Set(rows.map(field => field.id));
  const removed = requested.filter(field => !found.has(field));
  const keep = (field: string) => !idSchema.safeParse(field).success || found.has(field);
  return {removed, input: {
    tabs: input.tabs.map(tab => ({...tab, fields: tab.fields.filter(keep)})),
    required: input.required.filter(keep),
  }};
}

async function validateScreen(client: Connection, input: Pick<Screen, 'tabs' | 'required'>, id?: string) {
  const fields = input.tabs.flatMap(tab => tab.fields);
  if (input.required.some(field => !fields.includes(field)))
    throw new ApiError(400, 'INVALID_INPUT', 'Required fields must be on the screen');
  if (input.required.some(field => !editable.has(field) && !idSchema.safeParse(field).success))
    throw new ApiError(400, 'INVALID_INPUT', 'Read-only fields cannot be required');
  if (!id) return;
  const createField = invalidRequirement(input.required, createFields);
  const editField = invalidRequirement(input.required, editFields);
  if ((createField || editField) && (await client.query(
    `SELECT 1 FROM issue_screen_schemes s WHERE
      ($2::boolean AND coalesce(s.create_screen_id,s.default_screen_id)=$1) OR
      ($3::boolean AND coalesce(s.edit_screen_id,s.default_screen_id)=$1)`, [id, !!createField, !!editField],
  )).rowCount) throw new ApiError(409, 'SCREEN_IN_USE', 'A create or edit operation uses this screen and cannot set a required field');
  if (invalidRequirement(input.required, transitionFields) && await linkedWorkflowScreen(client, id))
    throw new ApiError(409, 'SCREEN_IN_USE', 'A workflow transition uses this screen and cannot set a required field');
  if (fields.includes('resolutionId') && await linkedWorkflowScreen(client, id, true))
    throw new ApiError(409, 'SCREEN_IN_USE', 'A workflow transition that uses this screen already sets the resolution');
}

async function store(
  client: Connection, kind: ScreenKind, id: string | undefined, columns: Readonly<Record<string, unknown>>,
) {
  const keys = Object.keys(columns);
  const values = Object.values(columns);
  const parameters = keys.map((_, index) => '$' + (index + 1));
  const statement = id
    ? `UPDATE ${screenTables[kind]} SET ${keys.map((key, index) => key + '=' + parameters[index]).join(',')},
       version=version+1 WHERE id=$${values.length + 1}`
    : `INSERT INTO ${screenTables[kind]}(${keys.join(',')}) VALUES(${parameters.join(',')})`;
  const {rows: [saved]} = await client.query<{id: string}>(statement + ' RETURNING id', id ? [...values, id] : values);
  return saved!.id;
}

@Injectable()
export class ScreenConfiguration {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  list(kind: ScreenKind, page: PageRequest) {
    return queryPage<Entry>(this.db, {sql: entrySql(kind)}, page, byName);
  }

  choices(kind: 'fields' | 'types', page: PageRequest) {
    const fields = `SELECT d.id::text AS id,d.name FROM customfield_definitions d WHERE ${configurableCustomField}
          UNION ALL SELECT value,value FROM unnest($1::text[]) value`;
    return kind === 'types'
      ? queryPage<{id: string; name: string}>(this.db, {
        sql: 'SELECT id,name FROM issue_type_catalogue WHERE retired_at IS NULL',
      }, page, byName)
      : queryPage<ScreenOption>(this.db, {
        sql: fields, values: [screenCoreFields],
      }, page, byName);
  }

  projectSchemes(page: PageRequest) {
    return queryPage<{id: string; name: string}>(this.db, {
      sql: 'SELECT id,name FROM issue_type_screen_schemes',
    }, page, byName);
  }

  async get(kind: ScreenKind, id: string, client: Connection = this.db.pool) {
    const {rows: [entry]} = await client.query<Entry>(entrySql(kind) + ' WHERE s.id=$1', [id]);
    if (!entry) throw missing();
    return entry;
  }

  private async mutate<T>(actor: Actor, operation: (tx: Transaction) => Promise<T>, projectId?: string) {
    try {
      return await this.db.transaction(async tx => {
        const {client} = tx;
        await lockIssueConfiguration(client, projectId ? 'read' : 'write');
        if (projectId) await lockProjectIssueConfiguration(client, projectId, 'write');
        await this.access.lockPermissionChanges(client, 'shared');
        await requireLiveMutationToken(client, actor, projectId);
        if (projectId) await this.access.requireProject(actor, 'screens.configure', projectId, client, undefined, 'write');
        else if (!await this.access.can(actor, 'screens.manage', {}, client, 'write'))
          throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
        return operation(tx);
      });
    } catch (error) {
      if (typeof error === 'object' && error && 'code' in error) {
        if (error.code === '23505') throw new ApiError(409, 'CONFLICT', 'This screen configuration name is already in use');
        if (error.code === '23503') throw inUse();
      }
      throw error;
    }
  }

  private publish(tx: Transaction, actor: Actor, kind: ScreenKind, configurationId: string, operation: Operation) {
    tx.publish({type: 'screens.catalogue.changed', payload: {actorId: actor.id, configurationId, kind, operation}});
  }

  save(actor: Actor, kind: ScreenKind, body: unknown, id?: string) {
    return this.mutate(actor, async tx => {
      const {client} = tx;
      const current = id ? await this.get(kind, id, client) : undefined;
      if (current) assertVersion(current.version, parse(revision, body).version);
      let saved: string;
      let warnings: ScreenSaveWarning[] | undefined;
      switch (kind) {
        case 'screens': {
          const input = current ? parse(screenUpdateSchema, body) : parse(screenInputSchema, body);
          const normalized = await availableScreenFields(client, input);
          await validateScreen(client, normalized.input, id);
          if (normalized.removed.length) warnings = [{code: 'SCREEN_FIELDS_REMOVED', fields: normalized.removed}];
          saved = await store(client, kind, id, {
            name: input.name, description: input.description, tabs: JSON.stringify(normalized.input.tabs),
            required: normalized.input.required,
          });
          break;
        }
        case 'screen-schemes': {
          const input = current ? parse(screenSchemeUpdateSchema, body) : parse(screenSchemeInputSchema, body);
          const {defaultScreenId, createScreenId, editScreenId, viewScreenId} = input;
          const screenIds = [defaultScreenId, ...[createScreenId, editScreenId, viewScreenId].filter(value => value !== null)];
          await assertReferences(client, 'SELECT id FROM issue_screens WHERE id=ANY($1::uuid[])', screenIds);
          const requestIds = [createScreenId ?? defaultScreenId, editScreenId ?? defaultScreenId] as const;
          const {rows} = await client.query<Pick<Screen, 'id' | 'required'>>(
            'SELECT id,required FROM issue_screens WHERE id=ANY($1::uuid[])', [requestIds],
          );
          const requirements = new Map(rows.map(row => [row.id, row.required]));
          const createField = invalidRequirement(requirements.get(requestIds[0]) ?? [], createFields);
          const editField = invalidRequirement(requirements.get(requestIds[1]) ?? [], editFields);
          if (createField || editField)
            throw new ApiError(400, 'INVALID_INPUT', 'A required field is unavailable for this screen operation', {field: createField ?? editField});
          saved = await store(client, kind, id, {
            name: input.name, description: input.description, default_screen_id: defaultScreenId,
            create_screen_id: createScreenId, edit_screen_id: editScreenId, view_screen_id: viewScreenId,
          });
          break;
        }
        case 'type-screen-schemes': {
          const input = current ? parse(typeScreenSchemeUpdateSchema, body) : parse(typeScreenSchemeInputSchema, body);
          const {defaultSchemeId, mappings} = input;
          await assertReferences(client, 'SELECT id FROM issue_screen_schemes WHERE id=ANY($1::uuid[])',
            [defaultSchemeId, ...mappings.map(mapping => mapping.schemeId)]);
          await assertReferences(client, 'SELECT id FROM issue_type_catalogue WHERE id=ANY($1::uuid[]) AND retired_at IS NULL',
            mappings.map(mapping => mapping.typeId));
          saved = await store(client, kind, id, {
            name: input.name, description: input.description, default_scheme_id: defaultSchemeId,
          });
          if (current) await client.query('DELETE FROM issue_type_screen_mappings WHERE type_scheme_id=$1', [saved]);
          if (mappings.length) await client.query(
            `INSERT INTO issue_type_screen_mappings(type_scheme_id,type_id,screen_scheme_id)
             SELECT $1,m."typeId",m."schemeId" FROM jsonb_to_recordset($2) AS m("typeId" uuid,"schemeId" uuid)`,
            [saved, JSON.stringify(mappings)],
          );
          break;
        }
      }
      this.publish(tx, actor, kind, saved, current ? 'updated' : 'created');
      const entry = await this.get(kind, saved, client);
      return warnings ? {...entry, warnings} : entry;
    });
  }

  remove(actor: Actor, kind: ScreenKind, id: string, version: number) {
    return this.mutate(actor, async tx => {
      const {client} = tx;
      const current = await this.get(kind, id, client);
      assertVersion(current.version, version);
      if (kind === 'screens' && await linkedWorkflowScreen(client, id)) throw inUse();
      await client.query(`DELETE FROM ${screenTables[kind]} WHERE id=$1`, [id]);
      this.publish(tx, actor, kind, id, 'deleted');
      return {id};
    });
  }

  async projectTypes(projectId: string, locale?: AppLocale) {
    const {rows} = await this.db.pool.query<{id: string; name: string; isDefault: boolean}>(
      `SELECT t.id,${constantText('t', localeSql(locale), 'name', 'c')} AS name,t.is_default AS "isDefault"
       FROM issue_types t JOIN issue_type_catalogue c ON c.id=t.catalogue_id
       WHERE t.project_id=$1 AND t.available ORDER BY t.position,t.id`,
      [projectId],
    );
    return rows;
  }

  async assignment(projectId: string, client: Connection = this.db.pool): Promise<ScreenAssignment> {
    const {rows: [assignment]} = await client.query<ScreenAssignment>(
      'SELECT scheme_id AS "schemeId",version FROM project_screen_schemes WHERE project_id=$1', [projectId],
    );
    return assignment ?? {schemeId: null, version: 0};
  }

  assign(actor: Actor, projectId: string, input: ScreenAssignment) {
    return this.mutate(actor, async tx => {
      const previous = await this.assignment(projectId, tx.client);
      assertVersion(previous.version, input.version);
      if (previous.schemeId === input.schemeId) return previous;
      if (input.schemeId && (await tx.client.query("SELECT 1 FROM projects WHERE id=$1 AND management='team'",[projectId])).rowCount)
        throw new ApiError(409,'CONFLICT','Projects with project-local configuration use their own work item layouts');
      if (input.schemeId) await this.get('type-screen-schemes', input.schemeId, tx.client);
      const {rows: [assignment]} = await tx.client.query<ScreenAssignment>(
        `INSERT INTO project_screen_schemes(project_id,scheme_id,version) VALUES($1,$2,1)
         ON CONFLICT(project_id) DO UPDATE SET scheme_id=excluded.scheme_id,version=project_screen_schemes.version+1
         RETURNING scheme_id AS "schemeId",version`, [projectId, input.schemeId],
      );
      tx.publish({type: 'screens.project.changed', payload: {actorId: actor.id, projectId, operation: 'assignment'}});
      return assignment!;
    }, projectId);
  }

  private async layoutOptions(client: Connection, projectId: string, typeId: string) {
    const {view} = await resolveIssueScreens(client, projectId, typeId);
    const fields = view && new Set(view.tabs.flatMap(tab => tab.fields));
    const options = await projectScreenFieldOptions(client, projectId, typeId);
    const available = options.filter(({id}) => id !== 'title' && (!fields || fields.has(id)));
    const ids = new Set(available.map(({id}) => id));
    return {available, ids, view: visibleIssueScreen(view, new Set(options.map(({id}) => id)))};
  }

  async layout(projectId: string, typeId: string) {
    const client = this.db.pool;
    const type = await screenIssueType(client, projectId, typeId);
    const {available, ids, view} = await this.layoutOptions(client, projectId, type.id);
    const layout = await resolveScreenLayout(client, projectId, type.id);
    return {...layout, fields: layout.fields.filter(({field}) => ids.has(field)), available, view};
  }

  saveLayout(actor: Actor, projectId: string, typeId: string, input: ScreenLayout) {
    return this.mutate(actor, async tx => {
      const {client} = tx;
      const type = await screenIssueType(client, projectId, typeId);
      const previous = await resolveScreenLayout(client, projectId, type.id);
      assertVersion(previous.version, input.version);
      const {available, ids, view} = await this.layoutOptions(client, projectId, type.id);
      if (input.fields.some(({field}) => !ids.has(field)))
        throw new ApiError(400, 'SCREEN_FIELD_UNAVAILABLE', 'Choose fields available on the view screen');
      const {rows: [layout]} = await client.query<ScreenLayout>(
        `INSERT INTO issue_screen_layouts(project_id,type_id,fields,version) VALUES($1,$2,$3,1)
         ON CONFLICT(project_id,type_id) DO UPDATE SET fields=excluded.fields,version=issue_screen_layouts.version+1
         RETURNING version,fields`, [projectId, type.id, JSON.stringify(input.fields)],
      );
      tx.publish({type: 'screens.project.changed', payload: {actorId: actor.id, projectId, typeId: type.id, operation: 'layout'}});
      return {...layout!, available, view};
    }, projectId);
  }
}
