import {defaultProjectName, tokenAllows, type Actor, type BoardKind} from '@taskcup/shared';
import type {AccessService} from '../../core';
import {readableFilterSharing} from '../query';

const locationProject = 'coalesce(b.location_project_id,b.project_id)';
export type BoardDirectoryFilters = {type?: BoardKind; name?: string; filterId?: string};

export function boardDirectory(access: AccessService, actor: Actor, projectId?: string, personal = false, repairMissing = false,
  filters: BoardDirectoryFilters = {}) {
  const visible = access.accessibleProjects(actor, 'board.view', 'read');
  const share = readableFilterSharing(access, actor, 'f');
  const values = [...share.values];
  const bind = ({sql, values: parameters}: {sql: string; values: readonly unknown[]}) => {
    const offset = values.length;
    values.push(...parameters);
    return sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (offset + Number(index)));
  };
  const allowed = bind(visible);
  const location = projectId
    ? `b.location_user_id IS NULL AND ${locationProject}=$${values.push(projectId)}`
    : personal ? `b.location_user_id=${share.user}` : 'true';
  const projectVisible = (id: string) => `${id} IN (SELECT id FROM (${allowed}) board_projects)`;
  const readableFilter = `EXISTS (SELECT 1 FROM query_saved_filters f WHERE f.id=b.filter_id AND ${share.predicate})`;
  const manage = bind(access.accessibleProjects(actor, 'board.manage', 'read'));
  const delegated = !actor.token?.pluginInstallationId
    ? `EXISTS (SELECT FROM board_administrators a WHERE a.board_id=b.id AND (
        a.user_id=${share.user} OR a.group_id IN (
          SELECT group_id FROM permission_effective_group_members WHERE user_id=${share.user}
        )
      ))` : 'false';
  const canRepair = `${repairMissing && !actor.guest && !actor.anonymous && tokenAllows(actor, 'board.configure')} AND NOT EXISTS (SELECT FROM query_saved_filters f WHERE f.id=b.filter_id) AND (
    ${actor.sysadmin && tokenAllows(actor, 'board.configureSystem')} OR
    (CASE WHEN b.location_user_id IS NULL THEN ${locationProject} ELSE b.project_id END)
      IN (SELECT id FROM (${manage}) managed_projects) OR ${delegated}
  )`;
  const displayedName = `CASE WHEN b.stock_name THEN $${values.push(defaultProjectName('board', actor.language))} ELSE b.name END`;
  const name = filters.name ? ` AND strpos(lower(${displayedName}),lower($${values.push(filters.name)}::text))>0` : '';
  const kind = filters.type ? ' AND b.kind=$' + values.push(filters.type) : '';
  const filter = filters.filterId ? ' AND b.filter_id=$' + values.push(filters.filterId) : '';
  return {
    sql: `SELECT b.id,${displayedName} AS name,b.kind,
      CASE WHEN ${projectVisible('b.project_id')} THEN b.project_id END AS "projectId",
      CASE WHEN b.location_user_id IS NOT NULL OR ${projectVisible(locationProject)} THEN
        jsonb_build_object('kind',CASE WHEN b.location_user_id IS NULL THEN 'project' ELSE 'user' END,
          'id',coalesce(b.location_user_id,${locationProject}))
      END AS location FROM boards b
      WHERE ${location} AND (
        b.filter_id IS NULL AND ${projectVisible('b.project_id')} OR
        b.filter_id IS NOT NULL AND (${readableFilter} OR (${canRepair}))
      )${actor.token?.pluginProjectIds ? ' AND '+projectVisible('b.project_id') : ''}${name}${kind}${filter}`,
    values,
  };
}
