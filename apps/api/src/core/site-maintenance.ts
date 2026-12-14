import type { Actor } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { AccessService } from './access';

export async function readSiteMaintenance(client: Pick<PoolClient,'query'>) {
  const {rows:[settings]} = await client.query<{enabled:boolean}>('SELECT enabled FROM site_export_maintenance WHERE singleton');
  return settings?.enabled ?? false;
}

export function canUseSiteDuringMaintenance(access: AccessService,actor: Actor | null | undefined) {
  return actor && !actor.token ? access.can(actor,'site-export.manage') : false;
}
