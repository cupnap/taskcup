import type {PeerSyncFieldMapping} from '@taskcup/shared';
import type {z} from 'zod';
import {cutoverRevisionsSchema,fieldRevisionsSchema,fieldVersionsSchema,jiraField,jiraHistoryName,type RemoteFieldRevisions} from './field-versions';
import {CutoverConflict} from './legacy-exports';
import {changePage,dcChanges,parseRemote,RemoteConflict,RemoteRejected,timestamp,type change} from './remote-responses';
import type {PeerTransport} from './remote-transport';

export async function readFieldRevisions(transport:PeerTransport,path:string,fields:readonly string[],
  mappings:readonly PeerSyncFieldMapping[],cutover?:Date|null):Promise<RemoteFieldRevisions> {
  const keys=new Map(mappings.map(({localField,remoteField})=>[localField,remoteField]));
  if (transport.taskcup) {
    const query=new URLSearchParams({fields:fields.map(field=>keys.get(field)??field).join(','),format:'revision'});
    const endpoint=path+'/peer-site-sync/field-versions?';
    const localNames=<T>(values:Record<string,T>)=>Object.fromEntries(fields.flatMap(field=>{
      const value=values[keys.get(field)??field];
      return value===undefined?[]:[[field,value]];
    }));
    if (cutover!==undefined) {
      query.set('format','cutover');
      if (cutover) query.set('observedAt',cutover.toISOString());
      const payload=await transport.json(endpoint+query).catch((error:unknown)=>{
        if (error instanceof RemoteRejected && error.status===400) throw new CutoverConflict();
        throw error;
      });
      const result=parseRemote(cutoverRevisionsSchema,payload);
      return {kind:'taskcup',values:localNames(result.revisions),
        legacyWrites:fields.filter(field=>result.legacyWrites.includes(keys.get(field)??field)),
        unverified:fields.filter(field=>result.unverified.includes(keys.get(field)??field))};
    }
    try {
      return {kind:'taskcup',values:localNames(parseRemote(fieldRevisionsSchema,await transport.json(endpoint+query)))};
    } catch (error) {
      if (!(error instanceof RemoteRejected && error.status===400)) throw error;
      // The earlier Taskcup protocol provides each field's update time.
      query.delete('format');
      return {kind:'legacy-taskcup',values:localNames(parseRemote(fieldVersionsSchema,await transport.json(endpoint+query)))};
    }
  }
  const names=new Map(fields.map(field=>[jiraHistoryName(keys.get(field)??jiraField(field)),field]));
  const result:Record<string,number>={};
  const collect=(changes:readonly z.infer<typeof change>[])=>{
    for (const {items,created} of changes) {
      const updatedAt=timestamp(created);
      for (const item of items) {
        const field=names.get(jiraHistoryName(item.fieldId??item.field));
        if (field) result[field]=Math.max(result[field]??updatedAt,updatedAt);
      }
    }
  };
  if (transport.cloud) {
    const first=parseRemote(changePage,await transport.json(path+'/changelog?startAt=0&maxResults=1'));
    for (let end=first.total;end>first.values.length && Object.keys(result).length<fields.length;) {
      const start=Math.max(first.values.length,end-100);
      const page=parseRemote(changePage,await transport.json(path+'/changelog?startAt='+start+'&maxResults='+(end-start)));
      if (page.startAt!==start || page.values.length!==end-start) throw new RemoteConflict();
      collect(page.values);
      end=start;
    }
    collect(first.values);
  } else collect(parseRemote(dcChanges,await transport.json(path+'?fields=none&expand=changelog')).changelog.histories);
  return {kind:'jira',values:result};
}
