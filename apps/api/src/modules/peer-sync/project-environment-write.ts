import {fieldWriter} from './project-environment-fields';
import {sprintWriter} from './project-environment-sprints';
import {releaseWriter} from './project-environment-releases';
import type {Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import type {ProjectDestination} from './project-batch';
import type {EnvironmentIssue,SourceEnvironment} from './project-environment';
import type {PeerSyncStore} from './sync-store';

export type EnvironmentDestination=ProjectDestination & {sourceId?:string};
export type EnvironmentWriter={catalog?:(tx:Transaction,actor:Actor,target:EnvironmentDestination,env:SourceEnvironment,store:PeerSyncStore)=>Promise<void>;
  issues?:(tx:Transaction,actor:Actor,target:EnvironmentDestination,rows:EnvironmentIssue[],store:PeerSyncStore)=>Promise<void>};
const writers:EnvironmentWriter[]=[releaseWriter,fieldWriter,sprintWriter];

export async function writeEnvironment(tx:Transaction,actor:Actor,target:EnvironmentDestination,env:SourceEnvironment,store:PeerSyncStore) {
  for (const writer of writers) await writer.catalog?.(tx,actor,target,env,store);
  await tx.client.query('UPDATE peer_project_passes SET environment=$2,mapping=$3 WHERE site_id=$1 AND (environment IS DISTINCT FROM $2 OR mapping IS DISTINCT FROM $3)',
    [target.siteId,env,target.mapping]);
}

export async function writeEnvironmentIssues(tx:Transaction,actor:Actor,target:EnvironmentDestination,rows:EnvironmentIssue[],store:PeerSyncStore) {
  if (!rows.length) return;
  for (const writer of writers) await writer.issues?.(tx,actor,target,rows,store);
}
