import type {Database,Transaction} from '../../core';

export type ProjectWrite=Transaction & {recordChanges:(count:number)=>void};

export async function withProjectEvents<T>(db:Database,tx:Transaction,target:{siteId:string;projectId:string},
  work:(transfer:ProjectWrite)=>Promise<T>) {
  let count=0;
  const permissionsChanged=new Set<string>();
  const transfer:ProjectWrite={
    client:tx.client,
    recordChanges:changes=>{count+=changes;},
    publish:event=>{if (event.type==='permissions.changed') permissionsChanged.add(event.payload.projectId);},
  };
  const result=await db.withEventSink(transfer,()=>work(transfer));
  for (const projectId of permissionsChanged) tx.publish({type:'permissions.changed',payload:{projectId}});
  if (count) tx.publish({type:'peer-sync.project.batch',payload:{projectId:target.projectId,siteId:target.siteId,count}});
  return result;
}
