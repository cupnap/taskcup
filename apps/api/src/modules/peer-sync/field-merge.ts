import {createHash} from 'node:crypto';
import type {FoundIssue} from '../issues';
import type {FieldRevisions,RemoteFieldRevisions} from './field-versions';
import {mappedValue,type MappedValue,type MappedValues} from './mapped-fields';
import type {RelationshipMappings} from './relationship-mappings';
import type {PeerFields,PeerPatch,RemoteIssue} from './remote';
import type {Baseline,Config,Fingerprints,StoredBinding} from './sync-store';

type Field=Exclude<keyof PeerFields,'mapped'>;
const fields:Field[]=['title','description','labels','dueDate','priority','status'];
export const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const mappedHash=(input:MappedValue)=>fingerprint(Array.isArray(input)?[...input].sort():input);

export function localFields(issue:FoundIssue,mapped?:MappedValues):PeerFields {
  return {title:issue.title,description:issue.description,labels:issue.labels,dueDate:issue.dueDate,
    priority:issue.priorityId,status:issue.statusId,mapped};
}

function normalize<K extends Field>(field:K,value:PeerFields[K]) {
  if (field==='labels' && Array.isArray(value)) return [...new Set(value)].sort();
  return value;
}

export function fingerprints(value:PeerPatch):Fingerprints {
  return Object.fromEntries([
    ...fields.flatMap(field=>value[field]!==undefined?[[field,fingerprint(normalize(field,value[field]))]]:[]),
    ...Object.entries(value.mapped??{}).map(([field,input])=>[field,mappedHash(input)]),
  ]);
}

export type LegacyCheckpoints=Partial<Record<string,'pending'|'acknowledged'>>;

export function reconcileFields(binding:StoredBinding,config:Config,local:FoundIssue,remote:RemoteIssue,
  mapped?:MappedValues,aliases?:RelationshipMappings,versions?:{local:FieldRevisions;remote:RemoteFieldRevisions;successors?:Set<string>}) {
  const source=localFields(local,mapped),destination=remote.fields;
  const localHashes=fingerprints(source),remoteHashes=fingerprints(destination);
  const mappings:Fingerprints={status:fingerprint(config.statuses),priority:fingerprint(config.priorities)};
  const inbound:PeerPatch={},outbound:PeerPatch={};
  const conflicts:{field:string;winner:'taskcup'|'remote'}[]=[];
  const revisionsNeeded:string[]=[];
  const checkpoints:LegacyCheckpoints={};
  for (const field of fields) compare(field);
  for (const mapping of config.fieldMappings??[]) {
    const field=mapping.localField;
    mappings[field]=fingerprint(mapping);
    const origin=source.mapped?.[field],target=destination.mapped?.[field];
    if (origin===undefined || target===undefined) continue;
    const imported=mappedValue(target,mapping,'taskcup',aliases?.[field]),exported=mappedValue(origin,mapping,'remote',aliases?.[field]);
    if (imported===undefined || exported===undefined || mappedHash(imported)===mappedHash(origin) ||
      mappedHash(exported)===mappedHash(target)) continue;
    const winner=select(field);
    if (winner==='taskcup') (outbound.mapped??={})[field]=exported;
    if (winner==='remote') (inbound.mapped??={})[field]=imported;
  }
  function compare<K extends Field>(field:K) {
    const origin=source[field],target=destination[field];
    if (origin===undefined || target===undefined) return;
    if (field==='status' || field==='priority') {
      const mappings=field==='status'?config.statuses:config.priorities;
      const local=mappings.find(mapping=>mapping.localId===origin);
      const remote=mappings.find(mapping=>mapping.remoteId===target);
      // Both directions must have an explicit mapping before changing either workflow.
      if (!local || !remote || local.remoteId===target) return;
      assign(field,remote.localId as PeerFields[K],local.remoteId as PeerFields[K]);
      return;
    }
    if (localHashes[field]!==remoteHashes[field]) assign(field,target,origin);
  }
  function assign<K extends Field>(field:K,imported:PeerFields[K],exported:PeerFields[K]) {
    const winner=select(field);
    if (winner==='taskcup') outbound[field]=exported;
    if (winner==='remote') inbound[field]=imported;
  }

  function select(field:string) {
    const legacy=binding.legacyBaseline;
    if (legacy && legacy.mappings?.[field]===mappings[field] && legacy.remote[field]!==undefined) {
      if (legacy.local[field]===undefined) checkpoints[field]='pending';
      else if (legacy.local[field]!==localHashes[field] && legacy.remote[field]===remoteHashes[field]) checkpoints[field]='acknowledged';
    }
    const synced=binding.baseline;
    if (!synced && binding.initial!=='latest') return binding.initial;
    if (synced && synced.mappings?.[field]===mappings[field]) {
      const localEdited=synced.local[field]!==localHashes[field];
      const remoteEdited=synced.remote[field]!==remoteHashes[field];
      if (!localEdited && !remoteEdited) return;
      if (localEdited!==remoteEdited) {
        return remote.writeVersion?resolve(field):localEdited?'taskcup' as const:'remote' as const;
      }
      const winner=resolve(field);
      conflicts.push({field,winner});
      return winner;
    }
    return resolve(field);
  }

  function resolve(field:string):'taskcup'|'remote' {
    if (!versions) {
      revisionsNeeded.push(field);
      return 'taskcup';
    }
    if (versions.successors?.has(field)) return 'taskcup';
    const localRevision=versions.local[field];
    if (versions.remote.kind!=='jira') {
      const peer=versions.remote;
      const remoteRevision=peer.kind==='taskcup'?peer.values[field]:undefined;
      const remoteTime=(peer.kind==='taskcup'?remoteRevision?.updatedAt:peer.values[field])??remote.createdAt??remote.updatedAt;
      const localTime=localRevision?.updatedAt??Date.parse(local.createdAt);
      if (localTime!==remoteTime) return localTime>remoteTime?'taskcup':'remote';
      const localFraction=localRevision?.submillisecond??0,remoteFraction=remoteRevision?.submillisecond??0;
      if (localFraction!==remoteFraction) return localFraction>remoteFraction?'taskcup':'remote';
      // When both edits have the same timestamp, both peers compare the same pair of field values.
      return localHashes[field]!>=remoteHashes[field]!?'taskcup':'remote';
    }
    const remoteTime=versions.remote.values[field]??(binding.baseline?undefined:remote.updatedAt);
    const localTime=localRevision?.updatedAt??Date.parse(local.updatedAt);
    // A provider timestamp outside the observation window cannot order independent edits on a UTC timeline.
    // Keep the Taskcup revision in that case, as well as when Jira has no timestamp for the changed field.
    return remoteTime!==undefined && remoteTime<=remote.observedAt && remoteTime>localTime?'remote':'taskcup';
  }
  const baseline:Baseline={local:fingerprints({...source,...inbound,mapped:{...source.mapped,...inbound.mapped}}),
    remote:fingerprints({...destination,...outbound,mapped:{...destination.mapped,...outbound.mapped}}),mappings};
  const pending:Baseline={local:{...baseline.local},remote:{...baseline.remote},mappings};
  for (const field of [...fields.filter(field=>outbound[field]!==undefined),...Object.keys(outbound.mapped??{})]) {
    // An acknowledged Jira field update can advance the issue version before its separate transition succeeds.
    delete pending.local[field];
    pending.remote[field]=remoteHashes[field];
  }
  return {inbound,outbound,conflicts,revisionsNeeded,checkpoints,baseline,pending};
}
