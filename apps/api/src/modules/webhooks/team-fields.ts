import type {Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {siteDirectoryFilter} from '../../core/guest-access';

export async function canReadTeamFields(access: AccessService, actor: Actor, db: Pick<PoolClient,'query'>) {
  if (!await access.can(actor,'teams.view',{},db,'read')) return false;
  return !!(await db.query(`SELECT 1 WHERE ${siteDirectoryFilter('$1')}`,[actor.id])).rowCount;
}
