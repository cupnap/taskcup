import {randomUUID} from 'node:crypto';
import {
  issueConfigLinkInput, issueConfigPriorityInput, issueConfigResolutionInput, issueConfigTypeInput,
  type IssueConfigEntry, type IssueConfigKind, type IssueConfigSchemeKind, type IssueConstantTranslations,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError, parse} from '../../core';

export function isScheme(kind: IssueConfigKind): kind is IssueConfigSchemeKind {
  return kind === 'type-schemes' || kind === 'priority-schemes';
}
export type CatalogueKind = Exclude<IssueConfigKind, 'type-schemes' | 'priority-schemes'>;

export const catalogue = {
  types: {table: 'issue_type_catalogue', fields: 'description,position,level,icon,translations'},
  priorities: {table: 'issue_priorities', fields: 'description,position,icon,color,is_default AS "isDefault",translations'},
  resolutions: {table: 'issue_resolutions', fields: 'description,position,is_default AS "isDefault",legacy_key AS "legacyKey",translations'},
  'link-types': {table: 'issue_link_types', fields: 'outward,inward,outward_key AS "outwardKey",inward_key AS "inwardKey",is_symmetric AS "symmetric"'},
} as const;

const referenceChecks = {
  types: `SELECT 1 FROM issues i JOIN issue_types t ON t.id=i.type_id WHERE t.catalogue_id=$1
    UNION ALL SELECT 1 FROM issue_config_schemes s WHERE s.kind='type-schemes' AND ($1=s.default_id OR $1=ANY(s.member_ids))
    UNION ALL SELECT 1 FROM mail_inbox_handlers h JOIN issue_types t ON t.id=h.issue_type_id WHERE t.catalogue_id=$1
    UNION ALL SELECT 1 FROM issue_types t JOIN workflow_schemes w ON w.project_id=t.project_id
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.draft->'workflows','[]') || (w.live->'workflows')) AS wflow
      WHERE t.catalogue_id=$1 AND (wflow->'typeIds') ? t.id::text
    UNION ALL SELECT 1 FROM shared_workflow_schemes w
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.draft->'workflows','[]') || (w.live->'workflows')) AS wflow
      WHERE (wflow->'typeIds') ? ($1::uuid)::text`,
  priorities: `SELECT 1 FROM issues WHERE priority_id=$1
    UNION ALL SELECT 1 FROM issue_config_schemes s WHERE s.kind='priority-schemes' AND ($1=s.default_id OR $1=ANY(s.member_ids))`,
  resolutions: `SELECT 1 FROM issues WHERE resolution_id=$1
    UNION ALL SELECT 1 FROM workflow_schemes w
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.draft->'workflows','[]') || (w.live->'workflows')) AS wflow
      CROSS JOIN LATERAL jsonb_array_elements(wflow->'transitions') AS edge
      JOIN issue_resolutions r ON r.id=$1 AND edge->>'resolution' IN (r.legacy_key,r.id::text)
    UNION ALL SELECT 1 FROM shared_workflow_schemes w
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.draft->'workflows','[]') || (w.live->'workflows')) AS wflow
      CROSS JOIN LATERAL jsonb_array_elements(wflow->'transitions') AS edge
      JOIN issue_resolutions r ON r.id=$1 AND edge->>'resolution' IN (r.legacy_key,r.id::text)`,
  'link-types': 'SELECT 1 FROM issue_links l JOIN issue_link_types k ON k.outward_key=l.kind WHERE k.id=$1',
} as const;

export const unknownEntry = () => new ApiError(404, 'NOT_FOUND', 'Issue configuration entry not found');
export const usedEntry = () => new ApiError(409, 'ISSUE_CONFIG_IN_USE', 'This entry is still in use');

export function catalogueSql(kind: CatalogueKind) {
  const {table, fields} = catalogue[kind];
  return `SELECT id,name,version,${fields} FROM ${table} WHERE retired_at IS NULL${globalEntry(kind)}`;
}

export async function refreshTypeProjections(client: PoolClient) {
  await client.query(`SELECT issue_config_apply_types(a.project_id) FROM issue_config_projects a
    JOIN issue_config_schemes s ON s.id=a.type_scheme_id WHERE s.system_default ORDER BY a.project_id`);
}

const globalEntry = (kind:CatalogueKind) => kind==='types' ? ' AND team_project_id IS NULL' : '';

type PriorEntry = {id: string; name: string; translations?: IssueConstantTranslations; version: number; position?: number; level?: string; hierarchy_level?: number; is_symmetric?: boolean; is_default?: boolean};
export async function saveCatalogue(client: PoolClient, kind: CatalogueKind, body: unknown, id?: string, version?: number) {
  const {table} = catalogue[kind];
  const previous = id ? (await client.query<PriorEntry>(
    `SELECT * FROM ${table} WHERE id=$1 AND retired_at IS NULL${globalEntry(kind)} FOR UPDATE`, [id],
  )).rows[0] : undefined;
  if (id && !previous) throw unknownEntry();
  if (previous && previous.version !== version) staleVersion();

  const fields: Record<string, unknown> = {};
  if (kind === 'link-types') {
    const link = parse(issueConfigLinkInput, body);
    if (previous && previous.is_symmetric !== link.symmetric)
      throw new ApiError(400, 'INVALID_INPUT', 'The direction of a link type cannot be changed');
    const {symmetric, ...labels} = link;
    Object.assign(fields, labels, {is_symmetric: symmetric});
    if (!previous) {
      fields.outward_key = randomUUID();
      fields.inward_key = link.symmetric ? fields.outward_key : randomUUID();
    }
  } else {
    const input = kind === 'types' ? parse(issueConfigTypeInput, body)
      : kind === 'priorities' ? parse(issueConfigPriorityInput, body)
      : parse(issueConfigResolutionInput, body);
    const {name, description, position, translations} = input;
    Object.assign(fields, {name, description});
    if (previous && previous.name !== name) {
      const {rows: [renamed]} = await client.query<{translations: IssueConstantTranslations}>(
        `SELECT localization_strip_stock_names($1,coalesce((
           SELECT translations FROM localization_stock_constants WHERE kind=$2 AND canonical_name=$3
         ),'{}'::jsonb)) AS translations`,
        [translations ?? previous.translations ?? {}, kind === 'priorities' ? 'priority' : kind.slice(0, -1), previous.name],
      );
      fields.translations = renamed!.translations;
    } else if (translations !== undefined) fields.translations = translations;
    fields.position = await cataloguePosition(client, kind, table, position, previous);
    if ('icon' in input) fields.icon = input.icon;
    if ('color' in input) fields.color = input.color;
    if ('level' in input) {
      if (previous && previous.level !== input.level)
        throw new ApiError(400, 'INVALID_INPUT', 'The hierarchy level of an issue type cannot be changed');
      fields.level = input.level;
    }
    if ('isDefault' in input) {
      if (input.isDefault && !previous?.is_default)
        await client.query(`UPDATE ${table} SET is_default=false,version=version+1 WHERE is_default`);
      fields.is_default = input.isDefault || !!previous?.is_default;
    }
  }

  const saved = await upsertCatalogue(client, table, fields, id);
  if (kind === 'priorities' && fields.is_default)
    await client.query(`UPDATE issue_config_schemes SET default_id=$1,version=version+1
      WHERE kind='priority-schemes' AND system_default AND default_id<>$1`, [saved]);
  if (kind === 'types') {
    // Disabled project types retain their local ID and follow catalog renames too.
    await client.query('UPDATE issue_types SET name=$2,description=$3,icon=$4 WHERE catalogue_id=$1',
      [saved, fields.name, fields.description, fields.icon]);
    await refreshTypeProjections(client);
  }
  return (await client.query<IssueConfigEntry>(catalogueSql(kind) + ' AND id=$1', [saved])).rows[0]!;
}

async function upsertCatalogue(client: PoolClient, table: string, fields: Record<string, unknown>, id?: string) {
  const columns = Object.keys(fields);
  const values = Object.values(fields);
  const parameters = values.map((_, index) => '$' + (index + 1));
  const sql = id
    ? `UPDATE ${table} SET ${columns.map((column, i) => column + '=' + parameters[i])},version=version+1 WHERE id=$${values.push(id)}`
    : `INSERT INTO ${table}(${columns.join(',')}) VALUES(${parameters.join(',')})`;
  const {rows: [saved]} = await client.query<{id: string}>(sql + ' RETURNING id', values);
  return saved!.id;
}

async function cataloguePosition(client: PoolClient, kind: CatalogueKind, table: string, requested: number | undefined, previous?: PriorEntry) {
  if (requested === undefined && previous?.position !== undefined) return previous.position;
  const {rows: [row]} = await client.query<{last: number}>(
    `SELECT coalesce(max(position),0) AS last FROM ${table} WHERE retired_at IS NULL${globalEntry(kind)}`,
  );
  const old = previous?.position ?? row!.last + 1;
  const next = Math.min(requested ?? old, row!.last + Number(!previous));
  if (old !== next) {
    const shift = old < next ? -1 : 1;
    await client.query(`UPDATE ${table} SET position=position+$1,version=version+1
      WHERE retired_at IS NULL${globalEntry(kind)} AND position BETWEEN $2 AND $3 AND id IS DISTINCT FROM $4`,
      [shift, Math.min(old, next), Math.max(old, next), previous?.id ?? null]);
  }
  return next;
}

export function staleVersion(): never {
  throw new ApiError(409, 'ISSUE_CONFIG_STALE', 'Reload the latest configuration before saving');
}

export async function lockCatalogueEntry(client: PoolClient, kind: CatalogueKind, id: string, version?: number) {
  const {table} = catalogue[kind];
  const {rows: [entry]} = await client.query<PriorEntry>(
    `SELECT * FROM ${table} WHERE id=$1 AND retired_at IS NULL${globalEntry(kind)} FOR UPDATE`, [id],
  );
  if (!entry) throw unknownEntry();
  if (version !== undefined && version !== entry.version) staleVersion();
  return entry;
}

export async function protectCatalogueTypeContexts(client: PoolClient, id: string) {
  if ((await client.query(
    `SELECT 1 FROM issue_types t
      WHERE t.catalogue_id=$1 AND (
        EXISTS(SELECT 1 FROM customfield_definitions d WHERE t.id=ANY(d.type_ids))
        OR EXISTS(SELECT 1 FROM customfield_contexts c WHERE t.id=ANY(c.type_ids))
      ) LIMIT 1`, [id],
  )).rowCount) throw new ApiError(409, 'ISSUE_CONFIG_CONTEXT_IN_USE', 'Remove the issue type from custom field contexts first');
}

export async function retireCatalogue(client: PoolClient, kind: CatalogueKind, id: string, version?: number) {
  const entry = await lockCatalogueEntry(client, kind, id, version);
  const {table} = catalogue[kind];
  if (kind === 'types') await protectCatalogueTypeContexts(client, id);
  if (entry.is_default || (await client.query(referenceChecks[kind] + ' LIMIT 1', [id])).rowCount) throw usedEntry();
  await client.query(`UPDATE ${table} SET retired_at=clock_timestamp(),version=version+1 WHERE id=$1`, [id]);
  if (kind === 'types') await client.query('UPDATE issue_types SET available=false WHERE catalogue_id=$1', [id]);
}
