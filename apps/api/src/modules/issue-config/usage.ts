import {taskcupRecord,taskcupNumber,idSchema, type Actor, type IssueConfigKind} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {visibleIssues, type AccessService} from '../../core';
import {catalogue, isScheme, unknownEntry, type CatalogueKind} from './catalogue';
import {readProjectConfig, schemeSql} from './schemes';

type Connection = Pick<PoolClient, 'query'>;
type Count = {issueCount: number; needsReplacement: boolean};
export const countSchema = z.object({issueCount: taskcupNumber().int().nonnegative(), needsReplacement: z.boolean()});
const byEntry = taskcupRecord(idSchema, countSchema);
export const catalogueUsageSchema = countSchema.extend({byEntry: byEntry.optional()});
export const projectUsageSchema = z.object({types: byEntry, priorities: byEntry});

async function valueCounts(
  client: Connection, access: AccessService, actor: Actor, kind: Exclude<CatalogueKind, 'link-types'>,
  ids: string[], projects?: string[], configurationDependencies = false,
) {
  const visible = visibleIssues(access, actor);
  const {values} = visible;
  const members = '$' + (values.length + 1);
  const scope = '$' + (values.length + 2);
  const field = {types: 't.catalogue_id', priorities: 'i.priority_id', resolutions: 'i.resolution_id'}[kind];
  const join = kind === 'types' ? 'JOIN issue_types t ON t.id=i.type_id' : '';
  const projectFilter = (alias: string) => projects ? `AND ${alias}.project_id=ANY(${scope}::uuid[])` : '';
  const condition = `${field}=ANY(${members}::uuid[]) ${projectFilter('i')}`;
  const dependencies = kind === 'types'
    ? `UNION ALL SELECT t.catalogue_id FROM mail_inbox_handlers h JOIN issue_types t ON t.id=h.issue_type_id
           WHERE t.catalogue_id=ANY(${members}) ${projectFilter('h')}`
    : '';
  const configuration = kind === 'types' || kind === 'priorities'
    ? `OR EXISTS (SELECT 1 FROM issue_config_schemes s WHERE s.kind='${kind === 'types' ? 'type-schemes' : 'priority-schemes'}'
         AND (s.default_id=entry.id OR entry.id=ANY(s.member_ids)))`
    : `OR EXISTS (SELECT 1 FROM workflow_schemes w
         CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.draft->'workflows','[]') || (w.live->'workflows')) AS flow
         CROSS JOIN LATERAL jsonb_array_elements(flow->'transitions') AS edge
         WHERE edge->>'resolution' IN (entry.legacy_key,entry.id::text))`;
  const typeWorkflow = kind === 'types' ? `OR EXISTS (
    SELECT 1 FROM issue_types t JOIN workflow_schemes w ON w.project_id=t.project_id
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.draft->'workflows','[]') || (w.live->'workflows')) AS flow
    WHERE t.catalogue_id=entry.id AND (flow->'typeIds') ? t.id::text)` : '';
  const isDefault = kind === 'types' ? '' : 'OR entry.is_default';
  const {rows} = await client.query<Count & {id: string}>(
    `WITH counts AS (
       SELECT ${field} AS id,count(*)::int AS n FROM (${visible.sql}) i ${join}
       WHERE ${condition} GROUP BY ${field}
     ), required AS (
       SELECT DISTINCT ${field} AS id FROM issues i ${join} WHERE ${condition}
       ${dependencies}
     )
     SELECT entry.id,coalesce(c.n,0) AS "issueCount",
       (r.id IS NOT NULL ${configurationDependencies ? isDefault + ' ' + configuration + ' ' + typeWorkflow : ''}) AS "needsReplacement"
     FROM ${catalogue[kind].table} entry LEFT JOIN counts c USING(id)
     LEFT JOIN (SELECT DISTINCT id FROM required) r USING(id)
     WHERE entry.id=ANY(${members}) AND entry.retired_at IS NULL`,
    [...values, ids, ...(projects ? [projects] : [])],
  );
  return Object.fromEntries(rows.map(({id, ...count}) => [id, count]));
}

export async function schemeUsage(client: Connection, access: AccessService, actor: Actor, project: string) {
  const config = await readProjectConfig(client, project);
  const types = config.typeSchemes.find(scheme => scheme.id === config.typeSchemeId)!.memberIds;
  const priorities = config.prioritySchemes.find(scheme => scheme.id === config.prioritySchemeId)!.memberIds;
  return {
    types: await valueCounts(client, access, actor, 'types', types, [project]),
    priorities: await valueCounts(client, access, actor, 'priorities', priorities, [project]),
  };
}

async function linkUsage(client: Connection, access: AccessService, actor: Actor, id: string) {
  const visible = visibleIssues(access, actor);
  const param = '$' + (visible.values.length + 1);
  const {rows: [usage]} = await client.query<Count>(
    `WITH visible AS NOT MATERIALIZED (${visible.sql})
     SELECT
       (SELECT count(DISTINCT endpoints.id)::int FROM issue_links l
         JOIN visible s ON s.id=l.source_id JOIN visible t ON t.id=l.target_id
         CROSS JOIN LATERAL (VALUES (s.id),(t.id)) endpoints(id)
         WHERE l.kind=k.outward_key) AS "issueCount",
       EXISTS (SELECT 1 FROM issue_links l WHERE l.kind=k.outward_key) AS "needsReplacement"
     FROM issue_link_types k WHERE k.id=${param} AND k.retired_at IS NULL`,
    [...visible.values, id],
  );
  if (!usage) throw unknownEntry();
  return usage;
}

export async function catalogueUsage(
  client: Connection, access: AccessService, actor: Actor, kind: IssueConfigKind, id: string,
) {
  if (kind === 'link-types') return linkUsage(client, access, actor, id);
  if (!isScheme(kind)) {
    const counts = await valueCounts(client, access, actor, kind, [id], undefined, true);
    if (!counts[id]) throw unknownEntry();
    return counts[id]!;
  }
  const {rows: [scheme]} = await client.query<{memberIds: string[]}>(
    schemeSql(kind, false) + ' AND s.id=$1', [id],
  );
  if (!scheme) throw unknownEntry();
  const {rows: projects} = await client.query<{project_id: string}>(
    `SELECT project_id FROM issue_config_projects WHERE ${kind === 'type-schemes' ? 'type_scheme_id' : 'priority_scheme_id'}=$1`, [id],
  );
  const catalogueKind = kind === 'type-schemes' ? 'types' : 'priorities';
  const byEntry = await valueCounts(client, access, actor, catalogueKind, scheme.memberIds,
    projects.map(({project_id}) => project_id));
  return {issueCount: Object.values(byEntry).reduce((sum, count) => sum + count.issueCount, 0), needsReplacement: false, byEntry};
}
