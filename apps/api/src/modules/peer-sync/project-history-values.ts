import {createHash} from 'node:crypto';
import type {Transaction} from '../../core';
import type {ProjectDestination} from './project-batch';
import type {SourceHistory} from './project-environment';

const direct=new Set(['title','description','labels','dueDate']);
const names=new Set(['type','status','priority','assignee','reporter','fixVersions','affectedVersions','components','sprint','estimate']);
type Ref={id:string;local:string;name:string;kind:string};
type Value=SourceHistory['changes'][number];

function nativeValues(change:Value,statuses:Map<string,string>,fields:Map<string,Ref>) {
  const {field,from,to}=change;
  const custom=fields.get(field);
  if (custom) {
    // Reference fields may have a narrower readership on the destination. A source
    // display name alone cannot establish that the referenced project is readable.
    if (['project','hidden-switch','readonly'].includes(custom.kind)) return;
    const value=(text:string|null)=>JSON.stringify([{id:custom.local,name:custom.name,value:text,displayValue:text,kind:custom.kind}]);
    return {field:'customFields.'+custom.local,before:value(from),after:value(to)};
  }
  if (direct.has(field)) return {field,before:from,after:to};
  if (field==='status' && change.fromId && change.toId) {
    const before=statuses.get(change.fromId),after=statuses.get(change.toId);
    if (before && after) return {field:'statusId',before,after};
  }
  if (names.has(field)) return {field:'source.'+field,before:from,after:to};
}

// The occurrence counter belongs to one field inside one revision. Hiding an unrelated
// item in that revision does not change the identity of the remaining entries.
export async function stageHistoryRows(tx:Transaction,target:ProjectDestination,entries:SourceHistory[],writable:ReadonlySet<string>) {
  if (!entries.length) return;
  const {rows:fields}=await tx.client.query<Ref>(`SELECT r.remote_id AS id,d.id AS local,d.name,d.kind
    FROM peer_project_environment_refs r JOIN customfield_definitions d ON d.id=r.local_id WHERE r.site_id=$1 AND r.kind='field'`,[target.siteId]);
  const custom=new Map(fields.map(f=>[f.id,f]));
  const {rows}=await tx.client.query<{id:string;name:string}>('SELECT id,name FROM issue_statuses WHERE project_id=$1',[target.projectId]);
  const local=new Map(rows.map(s=>[s.name,s.id])),statuses=new Map<string,string>();
  for (const [id,name] of Object.entries(target.mapping.statuses)) {
    const status=local.get(name);
    if (status) statuses.set(id,status);
  }
  const data=entries.flatMap(event=>{
    const author=event.author && Object.hasOwn(target.mapping.people,event.author.id)?target.mapping.people[event.author.id]:null;
    const counters=new Map<string,number>();
    return event.changes.flatMap(change=>{
      // A local archive protects existing values. Retain only the identity of
      // an existing receipt so source withdrawals can still be reconciled.
      const permitted=writable.has(event.issueId);
      const value=permitted?nativeValues(change,statuses,custom):{field:'',before:null,after:null};
      if (!value) return [];
      const field=change.field,occurrence=counters.get(field)??0;
      counters.set(field,occurrence+1);
      const identity=JSON.stringify([target.siteId,event.issueId,event.id,field,occurrence]);
      return [{id:createHash('sha256').update(identity).digest('hex').slice(0,32),remote:event.issueId,origin:field,
        actor:permitted && author?author:target.externalAuthor,name:permitted&&!author?event.author?.name:null,date:event.created,...value}];
    });
  });
  if (!data.length) return;
  await tx.client.query(`INSERT INTO peer_project_history_stage(site_id,history_id,binding_id,field,remote_field,actor_id,
    external_author,happened_at,before_value,after_value)
    SELECT $1,x.id,b.id,x.field,x.origin,x.actor,x.name,x.date,x.before,x.after FROM jsonb_to_recordset($2::jsonb)
    x(id uuid,remote text,origin text,actor uuid,name text,date timestamptz,field text,before jsonb,after jsonb)
    JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_id=x.remote WHERE x.field<>'' OR EXISTS (
      SELECT FROM peer_project_history_origins r WHERE r.binding_id=b.id AND r.history_id=x.id) ON CONFLICT DO NOTHING`,[target.siteId,JSON.stringify(data)]);
}
