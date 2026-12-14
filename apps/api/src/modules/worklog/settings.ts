import {ApiError, type Transaction} from '../../core';
import type {Actor, WorklogDuration, WorklogSettings} from '@taskcup/shared';
import {worklogSeconds} from '@taskcup/shared';
import type {PoolClient} from 'pg';

const columns = `enabled,hours_per_day::float8 AS "hoursPerDay",days_per_week::float8 AS "daysPerWeek",
  format,default_unit AS "defaultUnit"`;

export async function readWorklogSettings(client: Pick<PoolClient, 'query'>, lock = false) {
  const {rows: [settings]} = await client.query<WorklogSettings>(
    'SELECT ' + columns + ' FROM worklog_settings WHERE singleton' + (lock ? ' FOR SHARE' : ''),
  );
  return settings!;
}

export async function changeWorklogSettings(tx: Transaction, actor: Actor, settings: WorklogSettings) {
  const {rows: [updated]} = await tx.client.query<WorklogSettings>(
    `UPDATE worklog_settings SET enabled=$1,hours_per_day=$2,days_per_week=$3,format=$4,default_unit=$5
      WHERE singleton RETURNING ${columns}`,
    [settings.enabled, settings.hoursPerDay, settings.daysPerWeek, settings.format, settings.defaultUnit],
  );
  tx.publish({type: 'worklog.settings.changed', payload: {actorId: actor.id}});
  return updated!;
}

export async function enabledWorklogSettings(client: PoolClient) {
  const settings = await readWorklogSettings(client, true);
  if (!settings.enabled) throw new ApiError(409, 'WORKLOG_DISABLED', 'Time tracking is disabled');
  return settings;
}

export function parseWorklogDuration(input: WorklogDuration, settings: WorklogSettings, positive = false) {
  const seconds = worklogSeconds(input, settings);
  if (seconds === null || (positive && seconds === 0))
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid time tracking duration');
  return seconds;
}
