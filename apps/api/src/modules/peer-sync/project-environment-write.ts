import {fieldWriter} from './project-environment-fields';
import {sprintWriter} from './project-environment-sprints';
import {releaseWriter} from './project-environment-releases';
import type {Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import type {ProjectDestination} from './project-batch';
import type {ProjectWrite} from './project-events';
import type {EnvironmentIssue,SourceEnvironment} from './project-environment';
import {holdValues} from './project-environment-held-values';
import type {PeerSyncStore} from './sync-store';

// `heldFields` collects the rows whose field values and sprints wait until the source confirms which of its fields are open.
// `sameList`: the catalogue was not read again, issues only completed it, so it says nothing new of the fields it lacks.
export type EnvironmentDestination=ProjectDestination & {sourceId?:string;heldFields?:EnvironmentIssue[];sameList?:true};
export type EnvironmentWriter={catalog?:(tx:ProjectWrite,actor:Actor,target:EnvironmentDestination,env:SourceEnvironment,store:PeerSyncStore)=>Promise<void>;
  issues?:(tx:Transaction,actor:Actor,target:EnvironmentDestination,rows:EnvironmentIssue[],store:PeerSyncStore)=>Promise<void>};
// Sprints and estimates come from fields of the source too.
const fieldWriters:EnvironmentWriter[]=[fieldWriter,sprintWriter],writers=[releaseWriter,...fieldWriters];

export async function writeEnvironment(tx:ProjectWrite,actor:Actor,target:EnvironmentDestination,env:SourceEnvironment,store:PeerSyncStore) {
  for (const writer of writers) await writer.catalog?.(tx,actor,target,env,store);
  await tx.client.query('UPDATE peer_project_passes SET environment=$2,mapping=$3 WHERE site_id=$1 AND (environment IS DISTINCT FROM $2 OR mapping IS DISTINCT FROM $3)',
    [target.siteId,env,target.mapping]);
}

export async function writeEnvironmentIssues(tx:Transaction,actor:Actor,target:EnvironmentDestination,rows:EnvironmentIssue[],store:PeerSyncStore) {
  if (!rows.length) return;
  target.heldFields?.push(...await holdValues(tx,target.siteId,rows.filter(row=>row.issue.environment)));
  for (const writer of writers) if (!target.heldFields || !fieldWriters.includes(writer)) await writer.issues?.(tx,actor,target,rows,store);
}

export async function writeHeldFields(tx:Transaction,actor:Actor,target:EnvironmentDestination,rows:EnvironmentIssue[],store:PeerSyncStore) {
  for (const writer of fieldWriters) await writer.issues?.(tx,actor,target,rows,store);
}
