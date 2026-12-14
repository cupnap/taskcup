import type { Actor, DashboardWidget, DashboardWidgetData } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { AccessService } from '../../core';
import type { SavedFilters } from '../query';
import { favoriteFilterScope } from './filter-counts';
import { dashboardProjects, missingProject } from './project-selection';

type GadgetData = Pick<DashboardWidgetData, 'rows' | 'projectIds' | 'truncated'>;

async function favoriteFilters(
  client: PoolClient, actor: Actor, filters: SavedFilters,
  widget: Extract<DashboardWidget, {kind: 'favoriteFilters'}>,
): Promise<GadgetData> {
  const pageSize = widget.pageSize ?? 20;
  const scope = favoriteFilterScope(filters, actor);
  const {rows: favorites} = await client.query<{id: string; name: string}>(
    `SELECT id,name FROM (${scope.sql}) favorites ORDER BY name,id LIMIT ${pageSize + 1}`, scope.values,
  );
  const rows = favorites.slice(0, pageSize).map(({id, name}) => ({
    id, name, ...(widget.showIssueCount !== false && {count: null}),
  }));
  return {rows, projectIds: [], truncated: favorites.length > pageSize};
}

export async function personalGadget(
  client: PoolClient, actor: Actor, widget: DashboardWidget, access: AccessService, filters: SavedFilters,
): Promise<GadgetData | undefined> {
  switch (widget.kind) {
    case 'favoriteFilters': return favoriteFilters(client, actor, filters, widget);
    case 'projects': {
      const projects = dashboardProjects(access, actor, widget.projectIds);
      const limit = widget.pageSize ?? 20;
      const {rows} = await client.query<{id: string; key: string; name: string; description: string}>(
        `${projects.sql} ORDER BY p.name,p.id LIMIT ${limit + 1}`, projects.values,
      );
      if (!rows.length && widget.projectIds) throw missingProject();
      const page = rows.slice(0, limit);
      return {rows: page, projectIds: page.map(row => row.id), truncated: rows.length > limit};
    }
    case 'introduction': return {rows: widget.text ? [{text: widget.text}] : [], projectIds: []};
    case 'quickLinks': return {rows: widget.links ?? [], projectIds: []};
    case 'richText':
    case 'spacer': return {rows: [], projectIds: []};
    default: return undefined;
  }
}
