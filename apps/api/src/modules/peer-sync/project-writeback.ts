import {Inject,Injectable} from '@nestjs/common';
import type {Actor,RichDocument} from '@taskcup/shared';
import {Issues,recordIssueChanges} from '../issues';
import {fingerprint,fingerprints} from './field-merge';
import {taskcupFieldRevisions} from './field-versions';
import {ProjectBatch,remoteFingerprints,type ProjectDestination} from './project-batch';
import {sourceWrites,projectLocalHash,projectRemainderHash,untilOpen,withheld,withProjectPairFence} from './project-direction';
import type {ProjectWrite} from './project-events';
import {writeRecords} from './project-records';
import {rejectedRecord,reportProblems} from './project-reports';
import {SourceFailure,type ProjectSource,type SourceDescription,type SourceIssue,type SourceIssueIdentity,type SourceMarkup,type SourcePatch,type SourceProject,type SourceReceipt,
  type SourceRenderContext,type WritableField} from './project-source';
import {followPlaces,heldFields,heldProblems,refreshHeldValues} from './project-held-edits';
import {acknowledge,descriptionState,joinPending,landedFields,planWriteback,privateValue,samePlace,shownDescription,supersede,type PendingWrite,type WritebackBaseline,type WritebackPlan} from './project-writeback-merge';
import {ConfigurationChanged} from './project-worker-actor';
import {PeerSyncStore} from './sync-store';
import {ownFields} from './writeback-confirmation';
import {descriptionValue,writebackDescription,writebackTitle} from './writeback-description';
import {documentFiles} from './description-references';
import {lostByWriting} from './writeback-losses';

type Pass=ProjectDestination & {project:SourceProject;lease:string};
type Commit=(apply:(tx:ProjectWrite,actor:Actor)=>Promise<void>)=>Promise<void>;
type Available=Extract<SourceIssue,{availability:'available'}>;
type Local={title:string;description:string;document:RichDocument|null;plain:boolean;labels:string[];dueDate:string|null;status:string;priority:string;
  version:string;descriptionVersion:number;updatedAt:number;remainderChanged:boolean};
type Candidate={legacy:boolean;binding:string;issueId:string;remoteId:string;remoteKey:string;revision:string;baseline:WritebackBaseline|null;local:Local};

const localColumns=`i.title,i.description,i.description_doc AS document,i.description_plain AS plain,i.labels,i.due_date::text AS "dueDate",i.status_id AS status,
  i.priority_id AS priority,i.xmin::text AS version,i.description_version AS "descriptionVersion",floor(extract(epoch FROM i.updated_at)*1000)::float8 AS "updatedAt",
  v.local_remainder_hash IS DISTINCT FROM ${projectRemainderHash} AS "remainderChanged"`;
// Records without Taskcup edits, and records that cannot be written, wait for the next local change. A write without
// a reply may have changed the source, so its record is compared with the source even when the edit was taken back.
const settled=`NOT EXISTS(SELECT FROM peer_project_issue_versions v WHERE v.binding_id=b.id)
  OR EXISTS(SELECT FROM peer_project_issue_versions v WHERE v.binding_id=b.id AND v.local_hash=${projectLocalHash})
    AND NOT coalesce(b.baseline?|ARRAY['pending','held'],false)
  OR ${withheld}
  OR b.remote_id IS NULL OR b.state='remote-unavailable'`;
// A binding whose turn was taken by a newer local edit keeps that newer turn.
const park=`UPDATE peer_sync_bindings SET sync_ready_at=CASE WHEN sync_revision=$2::bigint THEN 'infinity'::timestamptz
  ELSE sync_ready_at END WHERE id=$1`;
// The source has a newer Taskcup value than the issue version records, so a return to that version is an edit as well.
const outdateVersion="UPDATE peer_project_issue_versions SET local_hash='' WHERE binding_id=$1";
const writebackAttempts=5;

// The source text of a description as it is, with what neither its words nor a copy of it in Taskcup show.
const markupState=(source:SourceMarkup|undefined)=>source&&fingerprint(source.text);

const localFingerprints=(local:Local)=>fingerprints({title:local.title,description:descriptionValue(local),labels:local.labels,
  dueDate:local.dueDate,status:local.status,priority:local.priority});

function patchFor(fields:readonly WritableField[],local:Local,title:string,description:SourceDescription|undefined):SourcePatch {
  const has=(field:WritableField)=>fields.includes(field);
  return {...has('title')&&{title},...has('description')&&description&&{description},...has('dueDate')&&{dueDate:local.dueDate}};
}

// A refusal naming one field leaves the other fields writable; the refused one stays as Taskcup has it.
function refusedField(error:SourceFailure,fields:readonly WritableField[]) {
  const field=error.reason==='invalid-response'?error.detail?.split(':')[0]:undefined;
  return fields.find(name=>name===field);
}

const refusedBy=(plan:WritebackPlan,landed:readonly WritableField[])=>plan.outbound.filter(field=>!landed.includes(field));

// Whether Taskcup edits of this pass reach the source through its own connection.
export const writesThroughSource=(pass:ProjectDestination,source:ProjectSource)=>sourceWrites(pass)
  && pass.writeback!.fields.length>0 && Boolean(source.writeBack && source.readIssue);

async function readSource(source:ProjectSource,project:SourceProject,identity:SourceIssueIdentity,context:SourceRenderContext) {
  try {
    const issue=await source.readIssue!(project,identity,context);
    return issue.id===identity.id?issue:undefined;
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    if (error.reason==='unavailable') return {...identity,availability:'unavailable' as const};
    if (error.reason==='invalid-response') return undefined;
    throw error;
  }
}

// What the merge alone needs stays apart from the issue: the issue is compared and stored as a transfer reads it.
async function readForMerge(...[source,project,identity,context]:Parameters<typeof readSource>) {
  const issue=await readSource(source,project,identity,{...context,merging:true});
  if (issue?.availability!=='available') return {remote:issue};
  const {merge,...remote}=issue;
  return {remote,merge};
}

// Pushes Taskcup edits of a transferred project to its source through the source connection. Fields are merged
// against the pair baseline the same way pair synchronization merges them with Jira.
@Injectable()
export class ProjectWriteback {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore,@Inject(Issues) private readonly issues:Issues,
    @Inject(ProjectBatch) private readonly batch:ProjectBatch) {}

  async advance(pass:Pass,source:ProjectSource,context:SourceRenderContext,commit:Commit) {
    if (!writesThroughSource(pass,source)) return false;
    const writable=pass.writeback!.fields;
    const db=this.store.db;
    const {rowCount}=await db.pool.query(`WITH due AS (SELECT b.id,b.sync_revision FROM peer_sync_bindings b
        WHERE b.site_id=$1 AND b.sync_ready_at<=statement_timestamp() ORDER BY b.sync_ready_at,b.id LIMIT 500)
      UPDATE peer_sync_bindings b SET sync_ready_at=CASE WHEN ${withheld} THEN ${untilOpen} ELSE 'infinity' END FROM due,issues i
      WHERE b.id=due.id AND b.sync_revision=due.sync_revision AND i.id=b.issue_id AND (${settled})`,[pass.siteId]);
    if (rowCount) {
      await commit(tx=>this.release(tx,pass));
      return true;
    }
    const candidate=await this.candidate(pass.siteId);
    if (!candidate) return false;
    try {
      await this.exchange(pass,source,context,commit,candidate,writable);
    } catch (error) {
      await this.setAside(pass.siteId,candidate,error);
      throw error;
    }
    return true;
  }

  private async exchange(pass:Pass,source:ProjectSource,context:SourceRenderContext,commit:Commit,candidate:Candidate,
    writable:readonly WritableField[]) {
    const db=this.store.db;
    const identity={id:candidate.remoteId,key:candidate.remoteKey};
    const {remote,merge}=await readForMerge(source,pass.project,identity,context);
    const observedAt=Date.now();
    if (remote?.availability!=='available' || !candidate.baseline) {
      await commit(async(tx,actor)=>{
        if (!remote) await reportProblems(tx,pass.siteId,[rejectedRecord(candidate.remoteId,new SourceFailure('invalid-response'))]);
        else if (remote.availability!=='available') await this.batch.write(tx,actor,pass,[remote]);
        else await this.protect(tx,pass,candidate);
        await tx.client.query(park,[candidate.binding,candidate.revision]);
        await this.release(tx,pass);
      });
      return;
    }
    const local=localFingerprints(candidate.local),received=remoteFingerprints(remote,candidate.baseline);
    // A mention or a Taskcup link reads differently in the source, so an edited description is compared as the source would get it.
    const localDescription=(candidate.baseline.held?.description || local.description!==candidate.baseline.local.description)?
      {document:(await writebackDescription(db.pool,pass.siteId,candidate.binding,candidate.local)).document}:undefined;
    const sides={local,localDescription,remote:received,description:remote.description,automatic:remote.automatic,legacy:candidate.legacy,unread:remote.unread};
    const baseline=followPlaces(writable,candidate.baseline,remote.places,sides);
    const current={...candidate,baseline};
    const plan=planWriteback(writable,baseline,{...sides,localTimes:await this.localTimes(candidate.issueId,writable),localUpdated:candidate.local.updatedAt,
      remoteUpdated:Date.parse(remote.updated),observedAt},candidate.local.remainderChanged,heldFields(baseline));
    for (const field of candidate.baseline.pending?.fields??[]) if (baseline.held?.[field]?.conflict)
      plan.conflicts.push({field,winner:'taskcup'});
    const fenced=await withProjectPairFence(db,pass.siteId,async()=>{
      const {rows:[active]}=await db.pool.query(`SELECT FROM peer_project_passes WHERE site_id=$1 AND lease=$2 AND direction='both'
        AND state='running'`,[pass.siteId,pass.lease]);
      if (!active) return true;
      // Reading the source takes a while, and the issue can be restricted meanwhile; the next turn sets it aside.
      if (!(await db.pool.query(`SELECT FROM issues i WHERE i.id=$1 AND NOT ${withheld}`,[candidate.issueId])).rowCount) return false;
      if (candidate.baseline!.pending)
        await db.pool.query(outdateVersion,[candidate.binding]);
      let written:Available=remote;
      const description=plan.outbound.includes('description')?await writebackDescription(db.pool,pass.siteId,candidate.binding,candidate.local):undefined;
      const title=plan.outbound.includes('title')?await writebackTitle(db.pool,pass.siteId,candidate.local.title):candidate.local.title;
      const sent=localFingerprints(candidate.local);
      const sentForms={title:[fingerprints({title}).title!],...description&&{description:shownDescription(description)}};
      const refused=description?await this.lost(pass.siteId,current,remote,description,merge?.source):[];
      // A later request can fail independently. Save the refusal before replacing the pending intent.
      const hold=(field:WritableField)=>{(baseline.held??={})[field]={local:sent[field],remote:received[field]};};
      const reject=async(field:WritableField,cause:string)=>{
        refused.push(cause);
        hold(field);
        await db.transaction(tx=>reportProblems(tx,pass.siteId,[{id:identity.id,issueId:identity.id,issueKey:identity.key,
          reason:'writeback-failed',warnings:refused}]));
      };
      if (refused.length) hold('description');
      const outbound:WritableField[]=[],receipt:SourceReceipt={};
      // Only what the source still holds as it was written becomes the state both sides agree on.
      const confirm=async()=>{
        const {remote:shown,merge:after}=await readForMerge(source,pass.project,identity,context);
        if (shown?.availability!=='available') throw new SourceFailure('retry');
        const same=samePlace(remote.places,shown.places),placed=outbound.filter(same);
        const own=ownFields(placed,{issue:shown,fingerprints:remoteFingerprints(shown),merge:after},receipt,sent,sentForms);
        if (placed.includes('description')) baseline.markup=own.includes('description')?markupState(after?.source):undefined;
        // A field the answer left out says nothing of a source edit.
        return {shown,placed,superseded:placed.filter(field=>!own.includes(field) && !(shown.unread as readonly string[]|undefined)?.includes(field)),
          moved:outbound.filter(field=>!same(field))};
      };
      const requests=[refused.length?plan.outbound.filter(field=>field!=='description'):plan.outbound];
      let narrowed=false,revision=merge?.revision;
      while (requests.length) {
        const fields=requests.shift()!;
        if (!fields.length) continue;
        const intent=[...outbound,...fields];
        // The intent outlives a failure between the write and its acknowledgement, so the next turn can tell it apart.
        const pending:PendingWrite=joinPending(baseline.pending,{fields:intent,local:Object.fromEntries(intent.map(field=>[field,sent[field]])),
          shown:Object.fromEntries(Object.entries(sentForms).filter(([field])=>(intent as string[]).includes(field))),
          places:remote.places??{},...fields.includes('description')&&{before:descriptionState(remote.description)}});
        // Each request checks access again. What earlier requests wrote is acknowledged by the turn after the issue is open.
        const saved=await db.pool.query(`UPDATE peer_sync_bindings b SET baseline=$2 FROM issues i WHERE b.id=$1 AND i.id=b.issue_id AND NOT ${withheld}`,
          [candidate.binding,JSON.stringify({...baseline,pending})]);
        if (!saved.rowCount) return false;
        try {
          const reply=await source.writeBack!(pass.project,identity,patchFor(fields,candidate.local,title,description),revision);
          revision=reply?.revision;
          Object.assign(receipt,{...reply?.title&&{title:reply.title},...reply?.description&&{description:reply.description},revision});
          outbound.push(...fields);
          continue;
        } catch (error) {
          if (!(error instanceof SourceFailure) || ['authorization','retry'].includes(error.reason)) throw error;
          const field=refusedField(error,fields);
          if (field) {
            await reject(field,error.detail!);
            requests.unshift(fields.filter(name=>name!==field));
            continue;
          }
          const gone=error.reason==='unavailable'?await readSource(source,pass.project,identity,context):undefined;
          if (gone?.availability==='unavailable') {
            await commit(async(tx,actor)=>{
              await this.batch.write(tx,actor,pass,[gone]);
              await tx.client.query(park,[candidate.binding,candidate.revision]);
              await this.release(tx,pass);
            });
            return true;
          }
          const cause=error.detail??(error.reason==='invalid-response'?'invalid-reply':error.reason);
          // A refusal that names no field cannot hold back the other fields: each one is written on its own, and the
          // one the source still refuses is named in the report.
          if (error.reason==='invalid-response' && fields.length>1) {
            narrowed=true;
            requests.unshift(...fields.map(name=>[name]));
            continue;
          }
          if (narrowed && error.reason==='invalid-response') {
            await reject(fields[0]!,fields[0]+':'+cause);
            continue;
          }
          const reason=error.reason==='write-denied'?'write-denied':'writeback-failed';
          // Fields earlier requests wrote, and those a refused request still applied, are in the source now: they settle,
          // and only the rest stays a protected Taskcup edit.
          let shown:Available=remote,landed:WritableField[]=[],superseded:WritableField[]=[],moved:WritableField[]=[];
          if (outbound.length || fields.length>1) {
            const answer=await confirm();
            shown=answer.shown;
            ({superseded,moved}=answer);
            landed=[...answer.placed,...landedFields(pending,remoteFingerprints(shown),shown.description,shown.places)
              .filter(name=>intent.includes(name) && !outbound.includes(name))];
          }
          await commit((tx,actor)=>this.refuse(tx,actor,pass,current,{...plan,outbound:landed,superseded,moved},
            refusedBy(plan,[...landed,...moved]),shown,reason,[...refused,cause]));
          return true;
        }
      }
      const done:WritebackPlan={...plan,outbound};
      if (outbound.length) {
        const {shown,placed,superseded,moved}=await confirm();
        written=shown;
        Object.assign(done,{outbound:placed,superseded,moved});
      }
      await commit((tx,actor)=>refused.length?this.refuse(tx,actor,pass,current,done,refusedBy(plan,outbound),written,'writeback-failed',refused)
        :this.settle(tx,actor,pass,current,done,written));
      return true;
    },false);
    if (!fenced) await commit(async tx=>this.release(tx,pass,1000));
  }

  private lost(siteId:string,{binding,baseline,local}:Candidate,remote:Available,sent:SourceDescription,source:SourceMarkup|undefined) {
    const own=Boolean(baseline!.written?.includes('description')) && baseline!.remote.description===remoteFingerprints(remote).description;
    return lostByWriting(this.store.db.pool,{siteId,binding,local:local.document,baseline:baseline!,
      ...own&&{own:{sent,untouched:Boolean(source) && baseline!.markup===markupState(source)}}},remote.description,source);
  }

  // A binding the source keeps failing on waits longer each time, up to an hour, so one issue does not hold back the pass,
  // and the edit still reaches the source once it recovers. After a few turns the report names the issue. Rate limits and
  // lost access concern the whole source and are left to the pass; saved settings only make the pass read the write again.
  private async setAside(siteId:string,candidate:Candidate,error:unknown) {
    if (error instanceof ConfigurationChanged) return;
    if (error instanceof SourceFailure && (error.reason==='authorization' || error.retryAfterMs!==undefined)) return;
    await this.store.db.transaction(async tx=>{
      const {rows:[row]}=await tx.client.query<{reported:boolean}>(`UPDATE peer_sync_bindings SET sync_failures=least(sync_failures+1,12),
        sync_ready_at=CASE WHEN sync_revision<>$2::bigint THEN sync_ready_at
          ELSE clock_timestamp()+least(3600,power(2,sync_failures))*interval '1 second' END
        WHERE id=$1 RETURNING sync_failures>=$3 AS reported`,[candidate.binding,candidate.revision,writebackAttempts]);
      if (row?.reported) await reportProblems(tx,siteId,[{id:candidate.remoteId,reason:'writeback-failed',
        issueId:candidate.remoteId,issueKey:candidate.remoteKey}]);
    });
  }

  private async candidate(siteId:string):Promise<Candidate|undefined> {
    const {rows:[row]}=await this.store.db.pool.query<Candidate>(`SELECT b.id AS binding,b.issue_id AS "issueId",b.remote_id AS "remoteId",
        b.remote_key AS "remoteKey",b.sync_revision::text AS revision,b.baseline,
        b.state='field-conflict' AND NOT b.baseline?|ARRAY['held','guarded'] AS legacy,(SELECT to_jsonb(l) FROM (SELECT ${localColumns}) l) AS local
      FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id JOIN peer_project_issue_versions v ON v.binding_id=b.id
      WHERE b.site_id=$1 AND b.sync_ready_at<=statement_timestamp() AND b.remote_id IS NOT NULL AND NOT ${withheld}
      ORDER BY b.sync_ready_at,b.id LIMIT 1`,[siteId]);
    return row;
  }

  private async localTimes(issueId:string,fields:readonly WritableField[]) {
    const revisions=await taskcupFieldRevisions(this.store.db.pool,issueId,fields);
    return Object.fromEntries(Object.entries(revisions).map(([field,revision])=>[field,revision.updatedAt]));
  }

  private async settle(tx:ProjectWrite,actor:Actor,pass:Pass,candidate:Candidate,plan:WritebackPlan,remote:Available,
    refused?:readonly WritableField[]) {
    const {client}=tx;
    const {rows:[now]}=await client.query<Local>(`SELECT ${localColumns} FROM issues i
      JOIN peer_sync_bindings b ON b.issue_id=i.id JOIN peer_project_issue_versions v ON v.binding_id=b.id
      WHERE b.id=$1 FOR UPDATE OF i,b`,[candidate.binding]);
    if (!now) {
      await this.release(tx,pass);
      return;
    }
    const unchanged=now.version===candidate.local.version;
    const sent=localFingerprints(candidate.local),received=remoteFingerprints(remote,candidate.baseline);
    const baseline=candidate.baseline!;
    for (const field of plan.outbound) acknowledge(baseline,field,sent[field],received[field]);
    for (const field of plan.superseded??[]) supersede(baseline,field);
    if (plan.outbound.includes('description')) baseline.files=documentFiles(candidate.local.document);
    if (unchanged) refreshHeldValues(baseline,received,remote);
    for (const field of refused??[]) (baseline.held??={})[field]={local:sent[field],remote:received[field]};
    for (const field of plan.moved??[]) (baseline.held??={})[field]={local:sent[field],place:remote.places?.[field]??'',remote:received[field]};
    await client.query('UPDATE peer_sync_bindings SET baseline=$2,sync_failures=0 WHERE id=$1',[candidate.binding,JSON.stringify(baseline)]);
    if (plan.outbound.length) await client.query(outdateVersion,[candidate.binding]);
    // A write the source took answers the earlier refusals and failures, whether or not other Taskcup edits stay protected.
    if (!refused && !baseline.held) await client.query(`DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=$2 AND reason IN ('write-denied','writeback-failed')`,
      [pass.siteId,candidate.remoteId]);
    if (plan.conflicts.length) await recordIssueChanges(tx,{id:candidate.issueId,projectId:pass.projectId},actor.id,
      plan.conflicts.map(({field,winner})=>({field:'peerSync.conflict',before:field,after:winner})));
    if (plan.kept) await this.keep(tx,actor,pass,candidate,{...plan,inbound:[...plan.inbound,...plan.superseded??[]]},remote,baseline,unchanged);
    else if (unchanged) {
      // The source copy is now the agreed state: writing it brings source-side edits and keeps Taskcup values elsewhere.
      await client.query(`UPDATE peer_project_issue_versions v SET local_hash=${projectLocalHash},local_remainder_hash=${projectRemainderHash}
        FROM issues i WHERE v.binding_id=$1 AND i.id=$2`,[candidate.binding,candidate.issueId]);
      await writeRecords(tx,[remote],items=>this.batch.write(tx,actor,pass,items),
        (row,error)=>reportProblems(tx,pass.siteId,[rejectedRecord(row.id,error)]));
      await client.query("DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=$2 AND reason='conflict'",[pass.siteId,candidate.remoteId]);
      await client.query("UPDATE peer_sync_bindings SET state=$2 WHERE id=$1 AND state IN ('synced','field-conflict')",
        [candidate.binding,heldFields(baseline).length?'field-conflict':'synced']);
    }
    const replaced=plan.conflicts.filter(({winner,hidden})=>hidden && winner==='remote');
    if (replaced.length) await reportProblems(tx,pass.siteId,[{id:candidate.remoteId,reason:'replaced-edit',issueId:candidate.remoteId,issueKey:candidate.remoteKey,
      warnings:replaced.map(({field})=>field+':'+privateValue)}]);
    await client.query("DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=$2 AND reason='held-edit'",[pass.siteId,candidate.remoteId]);
    await reportProblems(tx,pass.siteId,heldProblems({id:candidate.remoteId,key:candidate.remoteKey},baseline,received));
    // A Taskcup edit made during the exchange keeps the binding due for the next turn.
    if (unchanged) await client.query(park,[candidate.binding,candidate.revision]);
    await this.release(tx,pass);
  }

  // The source refused Taskcup values: the fields it took are settled, and each refused one stays local as a held edit, while
  // the other fields keep following the source. The report names each refused field and the cause. The next Taskcup edit or a
  // new credential tries the write again.
  private async refuse(tx:ProjectWrite,actor:Actor,pass:Pass,candidate:Candidate,plan:WritebackPlan,refused:readonly WritableField[],
    remote:Available,reason:string,causes:readonly string[]) {
    await reportProblems(tx,pass.siteId,[{id:candidate.remoteId,reason,issueId:candidate.remoteId,issueKey:candidate.remoteKey,warnings:[...causes]}]);
    await this.settle(tx,actor,pass,candidate,{...plan,
      conflicts:plan.conflicts.filter(({field,winner})=>winner==='remote' || plan.outbound.includes(field))},remote,refused);
  }

  // Taskcup changes the source cannot receive stay local and are reported, as in a one-way transfer. A Taskcup edit
  // made during the exchange is newer than the source copy read before it, so only the next turn merges the two.
  private async keep(tx:ProjectWrite,actor:Actor,pass:Pass,candidate:Candidate,plan:WritebackPlan,remote:Available,baseline:WritebackBaseline,
    unchanged:boolean) {
    if (unchanged) {
      const received=remoteFingerprints(remote,baseline,heldFields(baseline));
      if (plan.inbound.length) {
        const has=(field:WritableField)=>plan.inbound.includes(field);
        await this.issues.update(actor,{id:candidate.issueId,projectId:pass.projectId},{
          ...has('title')&&{title:remote.title},...has('description')&&{description:remote.description.document??remote.description.text},
          ...has('dueDate')&&{dueDate:remote.dueDate??null},descriptionVersion:candidate.local.descriptionVersion,
        },{omitDetails:true,lockPermissions:true});
        const {rows:[updated]}=await tx.client.query<Local>(`SELECT ${localColumns} FROM issues i
          JOIN peer_project_issue_versions v ON v.binding_id=$1 WHERE i.id=$2`,[candidate.binding,candidate.issueId]);
        const local=localFingerprints(updated!);
        for (const field of plan.inbound) baseline.local[field]=local[field];
        if (has('description')) baseline.files=documentFiles(updated!.document);
      }
      baseline.written=baseline.written?.filter(field=>baseline.remote[field]===received[field]);
      // Source values a protected issue does not take count as seen, so the same source copy does not reopen the exchange.
      baseline.remote={...baseline.remote,...received};
      baseline.guarded=true;
      await tx.client.query('UPDATE peer_sync_bindings SET baseline=$2 WHERE id=$1',[candidate.binding,JSON.stringify(baseline)]);
      await this.protect(tx,pass,candidate);
    }
  }

  private async protect(tx:ProjectWrite,pass:Pass,candidate:Candidate) {
    await tx.client.query("UPDATE peer_sync_bindings SET state='field-conflict' WHERE id=$1 AND state<>'field-conflict'",[candidate.binding]);
    await reportProblems(tx,pass.siteId,[{id:candidate.remoteId,reason:'conflict'}]);
  }

  private async release(tx:ProjectWrite,pass:Pass,delayMs=0) {
    await tx.client.query(`UPDATE peer_project_passes SET ready_at=clock_timestamp()+$3::float8*interval '1 millisecond',lease=NULL,lease_until=NULL
      WHERE site_id=$1 AND lease=$2`,[pass.siteId,pass.lease,delayMs]);
  }
}
