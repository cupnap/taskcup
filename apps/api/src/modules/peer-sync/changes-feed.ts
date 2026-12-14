import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {z} from 'zod';
import {idSchema,issueKeySchema} from '@taskcup/shared';
import type {Actor} from '@taskcup/shared';
import {ApiError} from '../../core';
import {clusterSigningKey,readPageCursor,signPageCursor} from '../../core/pagination';
import type {PeerSyncStore} from './sync-store';

export const changeTypes=[
  'issue.updated','issue.deleted','issue.commented','issue.comment.edited','issue.comment.deleted',
  'issue.attachment.added','issue.attachment.deleted','worklog.created','worklog.updated','worklog.deleted',
  'issue.link.added','issue.link.deleted',
] as const;
export const peerChangesQuery=z.object({cursor:z.string().min(1).max(2048).optional()}).strict();
export const peerChangesResult=z.object({
  items:z.array(z.object({id:idSchema,key:issueKeySchema})).max(50),
  cursor:z.string().nullable(),more:z.boolean(),
});
type Candidate={writer:string;time:string;id:string;issueId:string;key:string};
type CursorRow=Pick<Candidate,'writer'|'time'|'id'>&{endTime:string;endId:string};
const pageSort={keys:[{column:'writer'}],id:{column:'id'}} as const;
const recentSort={keys:[{column:'writer'},{column:'endTime'},{column:'endId'},{column:'time'}],id:{column:'id'}} as const;
const recentPrefix='recent:';
const pageSize=50;
const cursorKey=(signingKey:string)=>createHash('sha256').update('peer-sync.changes.cursor\0').update(signingKey).digest();

function seal(cursor:string,key:Buffer,context:string) {
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from(context));
  const ciphertext=Buffer.concat([cipher.update(cursor,'utf8'),cipher.final()]);
  return Buffer.concat([nonce,cipher.getAuthTag(),ciphertext]).toString('base64url');
}

function open(cursor:string,key:Buffer,context:string) {
  try {
    const encoded=Buffer.from(cursor,'base64url');
    const decipher=createDecipheriv('aes-256-gcm',key,encoded.subarray(0,12));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(encoded.subarray(12,28));
    return Buffer.concat([decipher.update(encoded.subarray(28)),decipher.final()]).toString('utf8');
  } catch {
    throw new ApiError(400,'INVALID_INPUT','Invalid page cursor');
  }
}

type Connection={query:<R extends object>(sql:string,values?:unknown[])=>Promise<{rows:R[]}>};
type Position=[string,string];
type FeedPosition={after:Position;history?:{horizon:string;end:Position}};
type FeedPage={items:Candidate[];last:Position|null;examined:number};

export const peerFeedScanLimit=1000;

// Examines a bounded slice of the journal after the cursor, so a reader who sees few of the busy issues
// still moves forward by what was examined instead of rescanning the project on every poll.
export function taskcupChangesQuery(store:PeerSyncStore,actor:Actor,projects:string[],position:FeedPosition) {
  const scope=store.access.visibleIssues(actor,true);
  const values:unknown[]=[...scope.values];
  const projectParameter='$'+values.push(projects);
  const {history}=position;
  const recent=history!==undefined;
  const column=recent?'created_at':'writer_xid';
  const order=recent?'created_at':'writer';
  const after=`(e.${column},e.position)>($${values.push(position.after[0])}::${recent?'timestamptz':'xid8'},
    $${values.push(position.after[1])}::bigint)`;
  const upper=history?`(e.created_at,e.position)<=($${values.push(history.end[0])}::timestamptz,
    $${values.push(history.end[1])}::bigint)`:'e.writer_xid<pg_snapshot_xmin(pg_current_snapshot())';
  const visibleWindow=history?`x.writer<$${values.push(history.horizon)}::xid8`:
    "x.created_at>=statement_timestamp()-interval '1 day'";
  const types=changeTypes.map(type=>"'"+type+"'").join(',');
  // Peers consume the public comment projection. A visibility change still
  // wakes them when they need to add or withdraw a previously public copy.
  const publicCommentEvent=`(e.type NOT IN ('issue.commented','issue.comment.edited','issue.comment.deleted')
    OR NOT (e.payload ?| ARRAY['commentAccess','commentNextAccess'])
    OR (e.type='issue.comment.edited' AND e.payload->>'visibilityChanged'='true'
      AND (e.payload ? 'commentAccess')<>(e.payload ? 'commentNextAccess')))`;
  return {values,sql:`
    WITH projects_with_visible_issues AS MATERIALIZED (
      SELECT project.id FROM unnest(${projectParameter}::uuid[]) project(id)
      WHERE (SELECT true FROM (${scope.sql}) available
        WHERE available.project_id=project.id AND available.security_level_id IS NULL
        ORDER BY available.number,available.id LIMIT 1)
    ), examined AS MATERIALIZED (
      SELECT candidate.* FROM projects_with_visible_issues project
      CROSS JOIN LATERAL (
        SELECT e.writer_xid AS writer,e.position AS id,e.type,e.payload,e.created_at FROM outbox_events e
        WHERE (e.payload->>'projectId')=project.id::text AND e.type IN (${types})
          AND ${publicCommentEvent} AND ${after} AND ${upper}
        ORDER BY e.${column},e.position LIMIT ${peerFeedScanLimit}
      ) candidate
      ORDER BY candidate.${order},candidate.id LIMIT ${peerFeedScanLimit}
    ), selected AS (
      SELECT x.writer,x.created_at,x.id,i.id AS issue_id,i.project_id,i.number FROM examined x
      CROSS JOIN LATERAL (
        SELECT visible.id,visible.project_id,visible.number FROM (${scope.sql}) visible
        WHERE visible.id=(x.payload->>'issueId')::uuid AND visible.security_level_id IS NULL LIMIT 1
      ) i
      WHERE ${visibleWindow}
        AND NOT (x.type='issue.updated' AND NOT (x.payload ? 'actorId')
          AND x.payload->'fields' <@ '["timeSpent","remainingEstimate"]'::jsonb)
        AND (x.type NOT IN ('issue.link.added','issue.link.deleted') OR NOT EXISTS(
          SELECT FROM jsonb_array_elements_text(x.payload->'relatedIssueIds') related(id)
          WHERE NOT EXISTS(SELECT FROM (${scope.sql}) endpoint
            WHERE endpoint.id=related.id::uuid AND endpoint.security_level_id IS NULL)
        ))
      ORDER BY x.${order},x.id LIMIT ${pageSize+1}
    )
    SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('writer',s.writer::text,'time',s.created_at::text,
        'id',s.id::text,'issueId',s.issue_id,'key',concat(p.key,'-',s.number)) ORDER BY s.${order},s.id)
        FROM selected s JOIN projects p ON p.id=s.project_id),'[]'::jsonb) AS items,
      (SELECT jsonb_build_array(x.${order}::text,x.id::text) FROM examined x ORDER BY x.${order} DESC,x.id DESC LIMIT 1) AS last,
      (SELECT count(*)::int FROM examined) AS examined`};
}

export function taskcupChanges(store:PeerSyncStore,actor:Actor,cursor:string|undefined) {
  return store.db.transaction(async ({client})=>{
    await store.access.lockPermissionChanges(client,'shared');
    const context='peer-sync.changes:'+actor.id;
    const key=cursorKey(await clusterSigningKey(store.db,client));
    const saved=cursor?open(cursor,key,context):undefined;
    let position:FeedPosition|undefined;
    if (saved?.startsWith(recentPrefix)) {
      const [horizon,endTime,endId,time,id]=await readPageCursor<CursorRow>(
        store.db,context,recentSort,saved.slice(recentPrefix.length),client);
      position={history:{horizon:horizon!,end:[endTime!,endId!]},after:[time!,id!]};
    } else if (saved) {
      const after=await readPageCursor<Candidate>(store.db,context,pageSort,saved,client) as Position;
      position={after};
    }
    const sealed=async (at:FeedPosition|undefined)=>{
      if (!at) return null;
      const {history}=at;
      const values=history?[history.horizon,...history.end,...at.after]:at.after;
      const signed=await signPageCursor<CursorRow>(store.db,context,history?recentSort:pageSort,values,client);
      return seal((history?recentPrefix:'')+signed,key,context);
    };
    const allowed=store.access.accessibleProjects(actor,'issue.view','read');
    const {rows:projects}=await client.query<{id:string}>(allowed.sql,allowed.values);
    if (!projects.length) return {items:[],cursor:await sealed(position),more:false};
    // A bitmap loses the cursor order and rechecks the full range before returning any row.
    await client.query('SET LOCAL enable_bitmapscan=off');
    if (!position) {
      // The snapshot floor divides committed history from the live tail.
      // Backfill by date, then resume by writer XID, including writers not yet visible here.
      const {rows:[start]}=await client.query<{horizon:string;cutoff:string;end_time:string|null;end_id:string|null}>(`
        SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS horizon,
          (statement_timestamp()-interval '1 day')::text AS cutoff,recent.end_time,recent.end_id
        FROM (SELECT true) snapshot LEFT JOIN LATERAL (
          SELECT created_at::text AS end_time,position::text AS end_id FROM outbox_events
          WHERE created_at>=statement_timestamp()-interval '1 day'
          ORDER BY created_at DESC,position DESC LIMIT 1
        ) recent ON true`);
      const {horizon,cutoff,end_time,end_id}=start!;
      if (end_time===null || end_id===null)
        return {items:[],cursor:await sealed({after:[horizon,'0']}),more:false};
      position={history:{horizon,end:[end_time,end_id]},after:[cutoff,'0']};
    }
    const {sql,values}=taskcupChangesQuery(store,actor,projects.map(project=>project.id),position);
    const {rows:[page]}=await (client as Connection).query<FeedPage>(sql,values);
    const rows=page?.items??[];
    const items=rows.slice(0,pageSize);
    const full=rows.length>pageSize;
    const newest=full?items.at(-1)!:undefined;
    const more=full || (page?.examined??0)>=peerFeedScanLimit;
    const {history}=position;
    const last:Position=newest?[history?newest.time:newest.writer,newest.id]:page?.last??position.after;
    const next:FeedPosition=history && !more?{after:[history.horizon,'0']}:{history,after:last};
    if (history) items.sort((a,b)=>a.writer===b.writer
      ?BigInt(a.id)<BigInt(b.id)?-1:1:BigInt(a.writer)<BigInt(b.writer)?-1:1);
    const visible=new Map(items.map(row=>[row.issueId,{id:row.issueId,key:row.key}]));
    return {items:[...visible.values()],cursor:await sealed(next),more};
  });
}
