import type {Transaction} from '../../core';
import {currentQueuedActor,type QueuedCredential} from '../../core/queued-actor';
import {SourceFailure} from './project-source';
import type {PeerSyncStore} from './sync-store';

export type ProjectActorContext={actorId:string;projectId:string;siteId:string;sourceProjectId:string;
  sourceId:string;credential:QueuedCredential;sourceVersion:number;configVersion:number};

// The source settings were saved after the job was claimed: the work is read again under the saved settings.
export class ConfigurationChanged extends Error {
  constructor() {
    super('configuration-changed');
  }
}

export async function projectWorkerActor(store:PeerSyncStore,tx:Transaction,job:ProjectActorContext) {
  await store.access.lockPermissionChanges(tx.client,'shared');
  const actor=await currentQueuedActor(tx.client,job.actorId,job.projectId,job.credential);
  if (!actor) throw new SourceFailure('authorization');
  for (const projectId of [job.sourceProjectId,job.projectId])
    await store.access.requireProject(actor,'peer-sync.manage',projectId,tx.client,undefined,'write');
  const source=await store.site(tx.client,job.sourceProjectId,job.sourceId,'share');
  const dest=await store.site(tx.client,job.projectId,job.siteId,'share');
  const config=await store.configuration(tx.client,job.sourceId);
  if (!source.available || !dest.available || config?.authorization!=='configured') throw new SourceFailure('authorization');
  if (source.version!==job.sourceVersion || config.version!==job.configVersion) throw new ConfigurationChanged();
  return actor;
}
