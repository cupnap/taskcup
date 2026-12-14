import type {Database} from '../../core';
import {queryPage} from '../../core/pagination';

type Around = {actorId:string;at:string;projectId:string|null;issueId:string|null};
type Entry = {id:string;at:Date;action:string;outcome:'success'|'failure'};
const newest = {keys:[{column:'at',direction:'desc'}],id:{column:'id',direction:'desc'}} as const;

// An investigation shows what the same person did within an hour of an alert.
// Issue-scoped rows appear only when the investigator may see that issue.
export async function auditActivityAround(db:Database,around:Around,page:{limit:number;cursor?:string},context:string) {
  const result = await queryPage<Entry>(db,{
    sql:`SELECT id,at,action,outcome FROM audit_entries
      WHERE actor_id=$1 AND at BETWEEN $2::timestamptz-interval '1 hour' AND $2::timestamptz+interval '1 hour'
        AND (project_id IS NULL OR ($3::uuid IS NOT NULL AND project_id=$3 AND object_id=$4))`,
    values:[around.actorId,around.at,around.projectId,around.issueId],
    cursorContext:'audit.activity-around:'+context,
  },page,newest);
  return {items:result.items.map(item=>({...item,at:item.at.toISOString()})),nextCursor:result.nextCursor};
}
