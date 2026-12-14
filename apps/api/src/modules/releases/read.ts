import { Inject, Injectable } from '@nestjs/common';
import type { Actor, ReleaseProgress, ReleaseVersionOption, versionListSchema, versionOptionListSchema } from '@taskcup/shared';
import type { z } from 'zod';
import { AccessService, Database } from '../../core';
import { queryPage } from '../../core/pagination';
import { visibleIssues } from '../issues';
import { findVersion, presentVersion, versionColumns, type VersionRow } from './store';

function progressColumns(count: string) {
  return `coalesce(${count} FILTER (WHERE s.category='todo'),0)::integer AS todo,
    coalesce(${count} FILTER (WHERE s.category='in_progress'),0)::integer AS "inProgress",
    coalesce(${count} FILTER (WHERE s.category='done'),0)::integer AS done`;
}

function groupedProgress(visibilitySql: string, parameter: string) {
  return `WITH visibility AS MATERIALIZED (${visibilitySql}), matching AS (
      SELECT p.version_id,p.status_id,p.issue_count FROM release_version_progress p CROSS JOIN visibility v
      WHERE v.project_wide AND p.version_id=ANY(${parameter}::uuid[]) AND p.subject_id IS NULL
        AND (p.security_level_id IS NULL OR p.security_level_id=ANY(v.security_levels))
      UNION ALL
      SELECT p.version_id,p.status_id,p.issue_count FROM release_version_progress p CROSS JOIN visibility v
      WHERE NOT v.project_wide AND p.version_id=ANY(${parameter}::uuid[]) AND p.subject_id=$1
        AND (p.relation='author' AND v.author OR p.relation='assignee' AND v.assignee
          OR p.relation='both' AND (v.author OR v.assignee))
        AND (p.security_level_id IS NULL OR p.security_level_id=ANY(v.security_levels))
    )
    SELECT m.version_id AS id,${progressColumns('sum(m.issue_count)')}
    FROM matching m JOIN issue_statuses s ON s.id=m.status_id GROUP BY m.version_id`;
}

function perIssueProgress(visibilitySql: string, parameter: string) {
  return `SELECT m.version_id AS id,${progressColumns('count(*)')}
    FROM release_issue_versions m JOIN (${visibilitySql}) i ON i.id=m.issue_id
    JOIN issue_statuses s ON s.id=i.status_id
    WHERE m.field='fixVersions' AND m.version_id=ANY(${parameter}::uuid[])
    GROUP BY m.version_id`;
}

export function releaseProgressScope(access: AccessService, actor: Actor, projectId: string) {
  const groups = access.issueVisibilityGroups(actor, projectId);
  const visible = groups ?? visibleIssues(access, actor);
  return {
    values: visible.values,
    select: (parameter: string) => groups ? groupedProgress(visible.sql, parameter) : perIssueProgress(visible.sql, parameter),
  };
}

@Injectable()
export class ReleaseRead {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private async withProgress(actor: Actor, projectId: string, versions: VersionRow[]) {
    if (!versions.length) return [];
    const progressScope = releaseProgressScope(this.access, actor, projectId);
    const ids = '$' + (progressScope.values.length + 1);
    const canManage = await this.access.can(actor, 'releases.manage', {projectId}, this.db.pool, 'read');
    const progressSql = progressScope.select(ids);
    const {rows} = await this.db.pool.query<ReleaseProgress & {id: string; transferId: string | null}>(
      `SELECT versions.id,coalesce(p.todo,0) AS todo,coalesce(p."inProgress",0) AS "inProgress",
        coalesce(p.done,0) AS done,${canManage ? 't.id' : 'NULL'} AS "transferId"
       FROM unnest(${ids}::uuid[]) AS versions(id) LEFT JOIN (${progressSql}) p USING(id)
       ${canManage ? "LEFT JOIN release_version_transfers t ON t.source_id=versions.id AND t.state<>'completed'" : ''}`,
      [...progressScope.values, versions.map(({id}) => id)],
    );
    const progress = new Map(rows.map(({id, transferId, ...counts}) => [id, {transferId, counts}]));
    return versions.map(row => {
      const details = progress.get(row.id);
      return presentVersion(details?.transferId ? {...row, transferId: details.transferId} : row, details?.counts);
    });
  }

  async list(actor: Actor, projectId: string, page: z.output<typeof versionListSchema>) {
    const status = {
      archived: 'archived',
      released: 'NOT archived AND released',
      unreleased: 'NOT archived AND NOT released',
    };
    const result = await queryPage<VersionRow>(this.db, {
      sql: `SELECT ${versionColumns} FROM release_versions WHERE project_id=$1
        AND ($2::text IS NULL OR strpos(lower(name),lower($2))>0)
        ${page.status ? 'AND ' + status[page.status] : ''}`,
      values: [projectId, page.q ?? null],
    }, page, {keys: [{column: 'position', direction: 'desc'}], id: {column: 'id'}});
    return {...result, items: await this.withProgress(actor, projectId, result.items)};
  }

  options(projectId: string, page: z.output<typeof versionOptionListSchema>) {
    return queryPage<ReleaseVersionOption>(this.db, {
      sql: `SELECT id,name,
        CASE WHEN archived THEN 'archived' WHEN released THEN 'released' ELSE 'unreleased' END AS status,
        released,archived,position FROM release_versions WHERE project_id=$1
        AND ($2::text IS NULL OR strpos(lower(name),lower($2))>0)
        AND ($3::uuid[] IS NOT NULL OR NOT EXISTS (SELECT 1 FROM release_version_transfers t
          WHERE t.source_id=release_versions.id AND t.state<>'completed'))
        AND CASE WHEN $3::uuid[] IS NOT NULL THEN id=ANY($3::uuid[])
          WHEN $4='archived' THEN archived
          ELSE NOT archived AND ($4::text IS NULL OR released=($4='released')) END`,
      values: [projectId, page.q ?? null, page.ids ?? null, page.status ?? null],
    }, page, {keys: [{column: 'position', direction: 'desc'}], id: {column: 'id'}});
  }

  async detail(actor: Actor, projectId: string, id: string) {
    const row = await findVersion(this.db.pool, projectId, id);
    return (await this.withProgress(actor, projectId, [row]))[0]!;
  }
}
