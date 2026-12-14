import type { Actor, DevopsRecordInput } from '@taskcup/shared';
import type { AccessService, Database } from '../../core';
import { requireLiveMutationToken } from '../../core/token-admission';
import { saveDevopsRecords } from './store';

export function ingestDevopsBatch(db:Database, access:AccessService, actor:Actor, projectId:string, records:DevopsRecordInput[]) {
  projectId = projectId.toLowerCase();
  return db.transaction(async tx=>{
    const {client} = tx;
    await access.lockPermissionChanges(client,'shared');
    await access.requireProject(actor,'devops.publish',projectId,client,undefined,'write');
    await requireLiveMutationToken(client,actor,projectId);
    await saveDevopsRecords(tx,access,projectId,{id:actor.id,actor},records);
    return {accepted:true as const};
  });
}
