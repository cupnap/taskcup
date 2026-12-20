import { statisticsFieldId, type DashboardField, type DashboardWidget } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { ApiError } from '../../core';
import { withdrawnDefinition } from '../customfields';
import type { QueryService } from '../query';

type Prepare = Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
type StatisticsSettings = {kind: 'distribution' | 'heatMap' | 'workloadPie'; field: DashboardField} |
  {kind: 'matrix'; first: DashboardField; second: DashboardField} | {kind: 'createdResolved'};

export function customStatisticsReferences(widget: StatisticsSettings | DashboardWidget | undefined) {
  const dimensions = widget?.kind === 'distribution' || widget?.kind === 'heatMap' || widget?.kind === 'workloadPie' ? [widget.field]
    : widget?.kind === 'matrix' ? [widget.first, widget.second]
    : (widget?.kind === 'timeSince' || widget?.kind === 'calendar') && widget.dateField?.startsWith('cf[') ? [widget.dateField as DashboardField] : [];
  return [...new Set(dimensions)].filter((field) => statisticsFieldId(field));
}

export async function readStatisticsFields(client: PoolClient, prepare: Prepare, widget: StatisticsSettings) {
  const references = customStatisticsReferences(widget);
  if (!references.length) return undefined;
  for (const field of references) {
    try {
      await prepare(field + ' IS EMPTY');
    } catch (error) {
      if (error instanceof ApiError && error.getStatus() === 400)
        throw new ApiError(404, 'NOT_FOUND', 'Statistics field not found');
      throw error;
    }
  }
  const {rows} = await client.query<{id: string; name: string}>(
    `SELECT id,name FROM customfield_definitions d WHERE id=ANY($1::uuid[]) AND NOT ${withdrawnDefinition('d')}`, [references.map(statisticsFieldId)],
  );
  if (rows.length !== references.length) throw new ApiError(404, 'NOT_FOUND', 'Statistics field not found');
  return Object.fromEntries(rows.map(({id, name}) => ['cf[' + id + ']', name]));
}
