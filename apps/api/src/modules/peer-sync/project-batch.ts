import type {ProjectWrite} from './project-events';
import {rememberKeyConflicts} from './project-issue-retries';
import {reconcileProjectVisibility} from './project-visibility';
import {writeEnvironmentIssues} from './project-environment-write';
import type {EnvironmentIssue} from './project-environment';
import {projectLocalHash,projectRemainderHash,withheld} from './project-direction';
import {formattingProblems,reportProblems} from './project-reports';
import {Inject,Injectable} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {Actor,ProjectSyncMapping,RichDocument} from '@taskcup/shared';
import {canonicalJson,issueKeySchema} from '@taskcup/shared';
import {ApiError,type Transaction} from '../../core';
import {Issues} from '../issues';
import type {PeerFields} from './remote-responses';
import {fingerprint,fingerprints} from './field-merge';
import type {Fingerprints} from './sync-store';
import type {SourceIssue,WritableField} from './project-source';
import {PeerSyncStore} from './sync-store';
import {ProjectRelations,stageProjectRelations} from './project-relations';
import {descriptionValue} from './writeback-description';
import {landedFields,privateValue,type PendingWrite} from './project-writeback-merge';
import {placeUpdates,type PlacedWrite} from './project-placements';

export type ProjectDestination={siteId:string;projectId:string;projectKey:string;externalAuthor:string;mapping:ProjectSyncMapping;direction:string;
  writeback?:{mode:'pairs'|'source';fields:readonly WritableField[]}};
type Available=Extract<SourceIssue,{availability:'available'}>;
type Existing={id:string;issueId:string;remoteId:string;state:string;hash:string;baseline:string;current:string;blocked:boolean;
  descriptionVersion:number;remoteKey:string;synced:Fingerprints|null;written:WritableField[]|null;pending:PendingWrite|null;local:{title:string;description:unknown;dueDate:string|null}};
type Saved={issueId:string;issue:Available;hash:string;fresh:boolean;externalParent?:string;written?:WritableField[]};

const requestedNumber=(issue:Available)=>issue.numbering==='sequential'?0:Number(issue.key.slice(issue.key.lastIndexOf('-')+1));
const validKey=(issue:Available)=>issue.numbering==='sequential' || issueKeySchema.safeParse(issue.key).success;

// Pair synchronization owns issue fields while it writes back; source writeback leaves them to this pass.
const pairsManage=(target:ProjectDestination)=>target.direction==='both' && target.writeback?.mode!=='source';
const sourceWrites=(target:ProjectDestination)=>target.direction==='both' && target.writeback?.mode==='source';

// The source side of a pair baseline, in the form the pair reconciler and source writeback compare.
export function remoteFingerprints(issue:Available) {
  return fingerprints({title:issue.title,description:issue.description.pairText??issue.description.text,
    labels:issue.labels,status:issue.status.id,priority:issue.priority?.id,
    dueDate:issue.privateValues?.includes('dueDate')?privateValue:issue.dueDate??null});
}

function unchangedFields(fields:readonly WritableField[],pair:Existing,issue:Available) {
  const remote=remoteFingerprints(issue);
  return fields.filter(field=>pair.synced && remote[field]===pair.synced[field]);
}

// The fields Taskcup wrote to the source, until the source changes them.
const writtenFields=(pair:Existing,issue:Available)=>unchangedFields(pair.written??[],pair,issue);

// A field the source did not change since the last exchange keeps its Taskcup value, so a document written
// back to a simpler source format is not replaced by its own lossy copy. A one-way transfer owes this only to the
// fields Taskcup wrote while it was two-way.
function keptFields(target:ProjectDestination,pair:Existing,issue:Available) {
  const kept=sourceWrites(target)?unchangedFields(target.writeback!.fields,pair,issue):writtenFields(pair,issue);
  const unchanged=(field:WritableField)=>kept.includes(field);
  return {...unchanged('title')&&{title:pair.local.title},...unchanged('description')&&{description:pair.local.description},
    ...unchanged('dueDate')&&{dueDate:pair.local.dueDate}};
}

// The source may hold a Taskcup edit whose write had no reply. When Taskcup took the edit back since, its own value is the edit.
const localEdited=(pair:Existing,issue:Available)=>pair.baseline!==pair.current ||
  Boolean(pair.pending && landedFields(pair.pending,remoteFingerprints(issue),issue.description).length);

const mergedRemote=(pair:Existing,issue:Available)=>
  Boolean(pair.synced) && Object.entries(remoteFingerprints(issue)).every(([field,value])=>pair.synced![field]===value);

async function existingPairs(tx:Transaction,target:ProjectDestination,ids:string[]) {
  const {rows}=await tx.client.query<Existing>(`SELECT b.id,b.issue_id AS "issueId",b.remote_id AS "remoteId",b.remote_key AS "remoteKey",
    b.state,v.remote_hash AS hash,v.local_hash AS baseline,${projectLocalHash} AS current,i.description_version AS "descriptionVersion",
    b.baseline->'remote' AS synced,b.baseline->'written' AS written,b.baseline->'pending' AS pending,jsonb_build_object('title',i.title,'description',coalesce(i.description_doc,to_jsonb(i.description)),
      'dueDate',i.due_date::text) AS local,
    ${withheld} AS blocked
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id LEFT JOIN peer_project_issue_versions v ON v.binding_id=b.id
    WHERE b.site_id=$1 AND b.remote_id=ANY($2) ORDER BY i.id FOR UPDATE OF b,i`,[target.siteId,ids]);
  return new Map(rows.map(row=>[row.remoteId,row]));
}

async function writeReporter(tx:Transaction,actor:Actor,issues:Issues,target:ProjectDestination,pair:Existing,issue:Available) {
  const authorId=issue.author?target.mapping.people[issue.author.id]:undefined;
  const externalName=!authorId?issue.author?.name:null;
  await issues.updateImportedReporter(tx,actor,{id:pair.issueId,projectId:target.projectId},
    authorId??target.externalAuthor,externalName??null);
  if (pairsManage(target)) {
    await tx.client.query(`UPDATE peer_project_issue_versions v SET source_author=$2,source_priority=$5,
      local_hash=CASE WHEN $3 THEN ${projectLocalHash} ELSE v.local_hash END,
      local_remainder_hash=CASE WHEN $3 THEN ${projectRemainderHash} ELSE v.local_remainder_hash END
      FROM issues i WHERE i.id=$4 AND v.binding_id=$1 AND (source_author,source_priority) IS DISTINCT FROM ($2::jsonb,$5::jsonb)`,
    [pair.id,issue.author,Boolean(pair.baseline===pair.current),pair.issueId,issue.priority]);
  }
}

async function recordSaved(tx:Transaction,target:ProjectDestination,saved:Saved[]) {
  if (!saved.length) return;
  const {rows:fields}=await tx.client.query<PeerFields & {id:string;document:RichDocument|null;plain:boolean}>(`SELECT id,title,description,
    description_doc AS document,description_plain AS plain,labels,due_date::text AS "dueDate",
    status_id AS status,priority_id AS priority FROM issues WHERE project_id=$1 AND id=ANY($2)`,[target.projectId,saved.map(row=>row.issueId)]);
  // A source written through its connection compares descriptions as source writeback does; pairs keep their own form.
  const local=new Map(fields.map(({document,plain,...row})=>[row.id,
    fingerprints(target.writeback?.mode==='source'?{...row,description:descriptionValue({description:row.description??'',document,plain})}:row)]));
  const data=saved.map(({issueId,issue,hash,fresh,written})=>({issueId,id:issue.id,key:issue.key,hash,fresh,author:issue.author,creator:issue.creator??null,priority:issue.priority,assignee:issue.assignee,
    baseline:{local:local.get(issueId),remote:remoteFingerprints(issue),mappings:{},...written?.length&&{written}},
    kinds:(['comment','worklog','attachment'] as const).filter(kind=>issue[kind==='comment'?'comments':kind==='worklog'?'worklogs':'attachments']>0)}));
  await tx.client.query(`INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,remote_id,initial,state,last_synced_at,sync_ready_at,baseline)
    SELECT $1,x."issueId",x.key,x.id,'remote','synced',statement_timestamp(),CASE WHEN $3 THEN statement_timestamp() END,x.baseline
    FROM jsonb_to_recordset($2::jsonb) x("issueId" uuid,key text,id text,fresh boolean,baseline jsonb) WHERE x.fresh`,
  [target.siteId,JSON.stringify(data),target.direction==='both']);
  await tx.client.query(`INSERT INTO peer_project_issue_versions(binding_id,remote_hash,local_hash,local_remainder_hash,source_author,source_creator,source_priority,source_assignee)
    SELECT b.id,x.hash,${projectLocalHash},${projectRemainderHash},x.author,x.creator,x.priority,x.assignee FROM jsonb_to_recordset($2::jsonb)
    x("issueId" uuid,hash text,author jsonb,creator jsonb,priority jsonb,assignee jsonb) JOIN issues i ON i.id=x."issueId"
    JOIN peer_sync_bindings b ON b.site_id=$1 AND b.issue_id=i.id ON CONFLICT(binding_id) DO UPDATE SET
    remote_hash=excluded.remote_hash,local_hash=excluded.local_hash,local_remainder_hash=excluded.local_remainder_hash,source_author=excluded.source_author,source_creator=excluded.source_creator,source_priority=excluded.source_priority,source_assignee=excluded.source_assignee`,
  [target.siteId,JSON.stringify(data)]);
  await tx.client.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
    SELECT $1,b.id,k.kind FROM jsonb_to_recordset($2::jsonb) x("issueId" uuid,kinds text[])
    JOIN peer_sync_bindings b ON b.site_id=$1 AND b.issue_id=x."issueId"
    CROSS JOIN LATERAL (SELECT unnest(x.kinds) AS kind UNION
      SELECT r.kind FROM peer_sync_items r WHERE r.binding_id=b.id AND r.origin='remote' GROUP BY r.kind) k
    ON CONFLICT DO NOTHING`,[target.siteId,JSON.stringify(data)]);
  await tx.client.query(`UPDATE peer_sync_bindings b SET state='synced',last_synced_at=statement_timestamp(),baseline=x.baseline
    FROM jsonb_to_recordset($2::jsonb) x("issueId" uuid,fresh boolean,baseline jsonb) WHERE b.site_id=$1 AND b.issue_id=x."issueId" AND NOT x.fresh`,
  [target.siteId,JSON.stringify(data)]);
  await tx.client.query(`INSERT INTO peer_project_issue_keys(binding_id,site_id,remote_key)
    SELECT b.id,$1,x.key FROM jsonb_to_recordset($2::jsonb) x(id text,key text)
    JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_id=x.id ON CONFLICT DO NOTHING`,[target.siteId,JSON.stringify(data)]);
  await tx.client.query(`DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=ANY($2) AND reason IN
    ('restricted','unavailable','unknown-access','conflict','replaced-edit','missing-parent','external-parent','missing-priority','private-field','unmapped','unknown-node','document-limit','invalid-record','unconfirmed-absence')`,[target.siteId,data.map(x=>x.id)]);
}

// Values without a counterpart in the project, and values the issue got by default: the source keeps them private or has
// none. An issue transferred earlier keeps its own value where the neutral one has no counterpart.
function valueProblems({id,key,priority,privateValues=[]}:Available,mapped:Partial<Record<string,string>>,update:boolean,unassigned:boolean) {
  const issue={id,issueId:id,issueKey:key};
  const missing=['type','status',...priority?['priority']:[]].filter(field=>!mapped[field]);
  const kept=update?privateValues.filter(field=>missing.includes(field)):[],neutral=privateValues.filter(field=>!kept.includes(field));
  return [...neutral.length?[{...issue,reason:'private-field',warnings:neutral}]:[],
    ...!priority && !privateValues.includes('priority')?[{...issue,reason:'missing-priority'}]:[],
    ...missing.length || unassigned?[{id,reason:'unmapped',...kept.length&&{warnings:kept.map(field=>field+':'+privateValue)}}]:[]];
}

async function projectKeyOwners(client:Transaction['client'],siteId:string,keys:string[]) {
  const {rows:keyOwners}=keys.length?await client.query<{remoteId:string;key:string;current:boolean}>(`
    SELECT remote_id AS "remoteId",remote_key AS key,true AS current FROM peer_sync_bindings WHERE site_id=$1 AND remote_key=ANY($2)
    UNION ALL SELECT b.remote_id,k.remote_key,false FROM peer_project_issue_keys k
    JOIN peer_sync_bindings b ON b.id=k.binding_id WHERE k.site_id=$1 AND k.remote_key=ANY($2)`,[siteId,keys]):{rows:[]};
  const current=new Map(keyOwners.filter(owner=>owner.current).map(owner=>[owner.key,owner.remoteId]));
  const owners=new Map<string,Set<string>>();
  for (const owner of keyOwners) {
    const known=owners.get(owner.key)??new Set<string>();
    known.add(owner.remoteId);
    owners.set(owner.key,known);
  }
  return {current,owners};
}

// A sequential source names no project in its keys, so its parents count as local. A parent that the last
// complete snapshot did not contain, while it contained the child, lives outside this project.
async function outsideParents(client:Transaction['client'],target:ProjectDestination,source:SourceIssue[],pairs:Map<string,Existing>) {
  const ids=new Set(source.map(item=>item.id));
  const children=source.flatMap(item=>item.availability==='available' && item.numbering==='sequential' && item.parent &&
    !ids.has(item.parent.id) && !pairs.has(item.parent.id)?[{child:item.id,parent:item.parent.id}]:[]);
  if (!children.length) return new Set<string>();
  const {rows}=await client.query<{child:string}>(`SELECT c.child FROM jsonb_to_recordset($2::jsonb) c(child text,parent text)
    JOIN peer_project_passes p ON p.site_id=$1 AND p.snapshot_completed
    WHERE EXISTS(SELECT FROM peer_project_snapshot_pages s WHERE s.site_id=$1 AND c.child=ANY(s.members))
      AND NOT EXISTS(SELECT FROM peer_project_snapshot_pages s WHERE s.site_id=$1 AND c.parent=ANY(s.members))`,
  [target.siteId,JSON.stringify(children)]);
  return new Set(rows.map(row=>row.child));
}

async function markBindings(client:Transaction['client'],target:ProjectDestination,
  {lost,audit,conflicts,writebackDue}:{lost:string[];audit:{binding:string;hash:string}[];conflicts:string[];writebackDue:string[]}) {
  if (lost.length) await client.query("UPDATE peer_sync_bindings SET state='remote-unavailable' WHERE id=ANY($1) AND state<>'remote-unavailable'",[lost]);
  if (audit.length) {
    // A local edit protects issue fields. Source visibility still applies to previously copied content.
    await client.query(`WITH changed AS (UPDATE peer_project_issue_versions v SET remote_hash=a.hash
      FROM jsonb_to_recordset($2::jsonb) a(binding uuid,hash text) WHERE v.binding_id=a.binding RETURNING v.binding_id)
      INSERT INTO peer_project_detail_pages(site_id,binding_id,kind) SELECT DISTINCT $1::uuid,r.binding_id,r.kind
      FROM changed JOIN peer_sync_items r ON r.binding_id=changed.binding_id WHERE r.origin='remote'
      ON CONFLICT DO NOTHING`,[target.siteId,JSON.stringify(audit)]);
  }
  if (conflicts.length) await client.query("UPDATE peer_sync_bindings SET state='field-conflict' WHERE id=ANY($1) AND state<>'field-conflict'",[conflicts]);
  if (writebackDue.length) await client.query(`UPDATE peer_sync_bindings SET sync_ready_at=statement_timestamp(),sync_revision=sync_revision+1,
    state=CASE WHEN state='remote-unavailable' THEN 'synced' ELSE state END WHERE id=ANY($1)`,[writebackDue]);
}

async function saveWaiting(client:Transaction['client'],target:ProjectDestination,source:SourceIssue[],waiting:Available[]) {
  if (waiting.length) await client.query(`INSERT INTO peer_project_waiting_children(site_id,remote_id,parent_id,issue)
    SELECT $1,issue->>'id',issue->'parent'->>'id',jsonb_build_object('key',issue->>'key') FROM jsonb_array_elements($2::jsonb) issue
    ON CONFLICT(site_id,remote_id) DO UPDATE SET parent_id=excluded.parent_id,issue=excluded.issue,ready=false
    WHERE peer_project_waiting_children.ready OR peer_project_waiting_children.parent_id<>excluded.parent_id OR peer_project_waiting_children.issue<>excluded.issue`,[target.siteId,JSON.stringify(waiting)]);
  const pending=new Set(waiting.map(item=>item.id));
  const removeWaiting=source.filter(item=>!pending.has(item.id)).map(item=>item.id);
  if (removeWaiting.length) await client.query('DELETE FROM peer_project_waiting_children WHERE site_id=$1 AND remote_id=ANY($2)',[target.siteId,removeWaiting]);
}

@Injectable()
export class ProjectBatch {
  constructor(@Inject(Issues) private readonly issues:Issues,@Inject(PeerSyncStore) private readonly store:PeerSyncStore,
    @Inject(ProjectRelations) private readonly relations:ProjectRelations) {}
  async write(tx:ProjectWrite,actor:Actor,target:ProjectDestination,items:SourceIssue[]) {
    const {client}=tx;
    const source=[...new Map(items.map(item=>[item.id,item])).values()];
    await reconcileProjectVisibility(tx,target,source);
    const environmentRows:EnvironmentIssue[]=[];
    // The destination may have a different key. Only source-project parents can arrive in this pass.
    let outside=new Set<string>();
    const localParent=(item:SourceIssue)=>item.availability==='available' && item.parent && (item.numbering==='sequential'?!outside.has(item.id):
      item.parent.key.startsWith(target.projectKey+'-'))?item.parent:null;
    const parents=source.flatMap(item=>localParent(item)?.id??[]);
    const pairs=await existingPairs(tx,target,[...source.map(i=>i.id),...parents]);
    outside=await outsideParents(client,target,source,pairs);
    const ids=[...pairs.values()].map(pair=>pair.issueId);
    const visible=ids.length?await this.store.access.can(actor,'issue.view',{projectId:target.projectId,issueIds:ids},client):new Set<string>();
    for (const pair of pairs.values()) if (!visible.has(pair.issueId)) pair.blocked=true;
    const problem:{id:string;reason:string;issueId?:string;issueKey?:string;warnings?:string[]}[]=[],saved:Saved[]=[],lost:string[]=[],conflicts:string[]=[],priorityReturned:string[]=[];
    const writebackDue:string[]=[];
    const batch:Parameters<Issues['createImportBatch']>[3][number][]=[],placed:PlacedWrite[]=[];
    const mapped=target.mapping,waiting:Available[]=[],audit:{binding:string;hash:string}[]=[];
    const {rows:statuses}=await client.query<{id:string;name:string}>('SELECT id,name FROM issue_statuses WHERE project_id=$1 AND NOT retiring',[target.projectId]);
    const {rows:types}=await client.query<{id:string;catalogue_id:string;subtask:boolean}>('SELECT id,catalogue_id,subtask FROM issue_types WHERE project_id=$1 AND available',[target.projectId]);
    const byCatalogue=new Map(types.map(type=>[type.catalogue_id,type]));
    const statusIds=new Map(statuses.map(s=>[s.name,s.id]));
    const keyed=source.filter((item):item is Available=>item.availability==='available' && validKey(item));
    const numbers=keyed.map(requestedNumber).filter(number=>number>0 && number<=2147483647);
    const {rows:[counter]}=keyed.some(item=>!pairs.has(item.id))
      ?await client.query<{last_number:number}>('SELECT last_number FROM issue_counters WHERE project_id=$1 FOR UPDATE',[target.projectId])
      :{rows:[]};
    let nextNumber=counter?.last_number??0;
    const {rows:occupied}=await client.query<{number:number}>(`SELECT number FROM issues WHERE project_id=$1 AND number=ANY($2::int[])
      UNION SELECT number FROM issue_ops_key_aliases WHERE project_id=$1 AND number=ANY($2::int[])`,[target.projectId,numbers]);
    const taken=new Set(occupied.map(i=>i.number)),reserved=new Set(numbers);
    const {current,owners}=await projectKeyOwners(client,target.siteId,keyed.map(item=>item.key));
    const blockedKeys:Available[]=[],releasedKeys:string[]=[];
    const {rows:[priorityDefault]}=keyed.some(item=>item.priority===null)
      ?await client.query<{id:string}>('SELECT id FROM project_issue_priorities WHERE project_id=$1 AND is_default',[target.projectId])
      :{rows:[]};
    const localIds=new Map([...pairs].filter(([,p])=>!p.blocked && p.state==='synced').map(([id,p])=>[id,p.issueId]));
    const candidates=[...new Set(source.flatMap(item=>item.availability==='available' && item.assignee && mapped.people[item.assignee.id]?
      [mapped.people[item.assignee.id]!]:[]))];
    const assignable=await this.store.access.can(candidates,'issue.assignable',{projectId:target.projectId},client);
    const eligible=await this.store.access.readableDraftAssignees(target.projectId,actor.id,[...assignable],client);
    for (const item of source) if (item.availability!=='available') localIds.delete(item.id);
    for (const issue of source.sort((a,b)=>Number(!!localParent(a))-Number(!!localParent(b)) || Number(pairs.has(b.id))-Number(pairs.has(a.id)))) {
      const pair=pairs.get(issue.id),id=issue.id;
      if (issue.availability!=='available') {
        problem.push({id,reason:issue.securityUnknown?'unknown-access':issue.availability});
        if (pair) lost.push(pair.id);
        continue;
      }
      if (!validKey(issue)) {
        problem.push({id,reason:'key-conflict'});continue;
      }
      let number=requestedNumber(issue);
      const owner=current.get(issue.key);
      const shared=[...(owners.get(issue.key)??[])].filter(other=>other!==id);
      if (shared.length || owner && owner!==id) {
        problem.push(...[...new Set([id,...shared,...owner?[owner]:[]])].map(id=>({id,reason:'key-conflict',issueId:id,issueKey:issue.key})));
        if (owner && owner!==id) {blockedKeys.push(issue);continue;}
      }
      if (!pair && (number<1 || number>2147483647 || taken.has(number))) {
        while (nextNumber<2147483647 && (taken.has(nextNumber+1) || reserved.has(nextNumber+1))) nextNumber++;
        if (nextNumber===2147483647) {problem.push({id,reason:'key-conflict'});continue;}
        number=++nextNumber;
      }
      const requested=issue.assignee?mapped.people[issue.assignee.id]:undefined;
      const assigneeId=requested && eligible?.has(requested)?requested:null;
      const choices={type:mapped.types[issue.type.id],status:mapped.statuses[issue.status.id],priority:issue.priority&&mapped.priorities[issue.priority.id]};
      const hash=fingerprint(canonicalJson({issue,choices,...requested&&{assigneeId}}));
      const localEdit=Boolean(pair && localEdited(pair,issue));
      if (pair && !pair.blocked && localEdit && sourceWrites(target)) {
        // Source writeback merges both sides field by field before this record is applied; a source copy it has
        // already merged changes nothing there, unless the issue was gone and its edit still waits.
        if (pair.state==='remote-unavailable' || !mergedRemote(pair,issue)) writebackDue.push(pair.id);
        if (pair.remoteKey===issue.key) environmentRows.push({issue,issueId:pair.issueId});
        continue;
      }
      if (pair?.blocked || pair && target.direction!=='both' && localEdit) {
        problem.push({id,reason:'conflict'});conflicts.push(pair.id);
        if (!pair.blocked && pair.remoteKey===issue.key) {
          if (hash!==pair.hash) audit.push({binding:pair.id,hash});
          environmentRows.push({issue,issueId:pair.issueId});
        }
        continue;
      }
      if (pair && pair.remoteKey!==issue.key) {
        await client.query('UPDATE peer_sync_bindings SET remote_key=$2 WHERE id=$1',[pair.id,issue.key]);
        releasedKeys.push(pair.remoteKey);
        current.delete(pair.remoteKey);
        current.set(issue.key,id);
      }
      if (pair && (pairsManage(target) || pair.hash===hash && pair.state==='synced')) {
        if (pairsManage(target)) {
          if (hash!==pair.hash && !pair.blocked) audit.push({binding:pair.id,hash});
          await writeReporter(tx,actor,this.issues,target,pair,issue);
          if (!issue.priority) problem.push({id,reason:'missing-priority',issueId:id,issueKey:issue.key});
          else priorityReturned.push(id);
        }
        environmentRows.push({issue,issueId:pair.issueId});
        continue;
      }
      const type=byCatalogue.get(mapped.types[issue.type.id]??'');
      const parent=localParent(issue),parentId=parent?localIds.get(parent.id):undefined;
      const externalParent=!parent?issue.parent?.key:undefined;
      if (externalParent) {
        problem.push({id,reason:'external-parent'});
        if (type?.subtask) {waiting.push(issue);continue;}
      } else if (parent && !parentId) {waiting.push(issue);problem.push({id,reason:'missing-parent'});continue;}
      const typeId=type?.id,statusId=statusIds.get(mapped.statuses[issue.status.id]??'');
      const priorityId=issue.priority?mapped.priorities[issue.priority.id]:priorityDefault?.id;
      problem.push(...valueProblems(issue,{type:typeId,status:statusId,priority:priorityId},Boolean(pair),Boolean(requested && !assigneeId)));
      const body={title:issue.title,description:issue.description.document??issue.description.text,labels:issue.labels,...issue.dueDate!==undefined&&{dueDate:issue.dueDate},
        assigneeId,...typeId&&{typeId},...statusId&&{statusId},...priorityId&&{priorityId},...(parentId || externalParent)&&{parentId:parentId??null}};
      const issueId=pair?.issueId??randomUUID();
      const authorId=issue.author?mapped.people[issue.author.id]:undefined;
      const externalName=!authorId?issue.author?.name:null;
      if (pair) placed.push({issueId,typeId,...(parentId || externalParent)&&{parentId:parentId??null},write:async withPlacement=>{
        const {typeId:_type,parentId:_parent,...unplaced}=body;
        await this.issues.update(actor,{id:issueId,projectId:target.projectId},{...withPlacement?body:unplaced,...keptFields(target,pair,issue),
          descriptionVersion:pair.descriptionVersion},{omitDetails:true,lockPermissions:true});
        await writeReporter(tx,actor,this.issues,target,pair,issue);
      }});
      else {
        const creator=issue.creator===undefined?issue.author:issue.creator;
        const creatorId=creator?mapped.people[creator.id]:undefined;
        batch.push({id:issueId,body,source:{number,created:issue.created,updated:issue.updated,authorId:authorId??target.externalAuthor,
          creatorId:creatorId??target.externalAuthor,externalName:externalName??undefined}});
        taken.add(number);
        current.set(issue.key,id);
      }
      localIds.set(id,issueId);
      saved.push({issueId,issue,hash,fresh:!pair,externalParent,...pair&&{written:writtenFields(pair,issue)}});
      if (issue.description.warnings.length) problem.push(...formattingProblems(id,issue.description.warnings));
    }
    const reread=await placeUpdates(tx,actor,this.issues,target,placed,saved,problem,new Set(source.flatMap(item=>pairs.get(item.id)?.issueId??[])),
      source.flatMap(item=>item.availability==='available'?[]:[item.id]));
    if (batch.length && !await this.issues.createImportBatch(tx,actor,target.projectId,batch))
      throw new ApiError(409,'PROJECT_MAPPING_REQUIRED','Review project fields, workflow and assignments');
    await saveWaiting(client,target,source,waiting);
    await rememberKeyConflicts(tx,target.siteId,source,blockedKeys,releasedKeys,reread.map(row=>row.id));
    await recordSaved(tx,target,saved);
    await writeEnvironmentIssues(tx,actor,target,[...saved,...environmentRows],this.store);
    await this.relations.externalParents(tx,actor,target,saved);
    await stageProjectRelations(tx,target,saved.map(row=>row.issue));
    await markBindings(client,target,{lost,audit,conflicts,writebackDue});
    const issueKeys=new Map(source.map(issue=>[issue.id,issue.key]));
    if (priorityReturned.length) await client.query(
      "DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=ANY($2) AND reason='missing-priority'",[target.siteId,priorityReturned]);
    await reportProblems(tx,target.siteId,problem.map(row=>({...row,issueId:row.issueId??row.id,issueKey:row.issueKey??issueKeys.get(row.id)})));
    tx.recordChanges(saved.length);
    return saved.length;
  }
}
