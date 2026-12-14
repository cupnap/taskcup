import type { Actor, DashboardWidget } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { type AccessService, ApiError } from '../../core';

export function selectedProjects(widget: DashboardWidget) {
  if (widget.kind === 'roadMap') return widget.projectIds ?? (widget.projectId ? [widget.projectId] : []);
  if (widget.kind === 'projects') return widget.projectIds;
}

export function dashboardProjects(access: AccessService, actor: Actor, selected?: readonly string[]) {
  const allowed = access.accessibleProjects(actor, 'project.view', 'read');
  const values: unknown[] = [...allowed.values];
  const selection = selected ? ' AND p.id=ANY($' + values.push(selected) + '::uuid[])' : '';
  return {
    values,
    sql: `SELECT p.id,p.key,p.name,p.description FROM (${allowed.sql}) allowed
      JOIN projects p USING (id) WHERE NOT p.archived${selection}`,
  };
}

export const missingProject = () => new ApiError(404, 'NOT_FOUND', 'Project not found');

export async function validateProjectSelection(client: PoolClient, access: AccessService, actor: Actor, widget: DashboardWidget) {
  const selected = selectedProjects(widget);
  if (!selected) return;
  const scope = dashboardProjects(access, actor, selected);
  if ((await client.query(scope.sql, scope.values)).rowCount !== selected.length) throw missingProject();
}
