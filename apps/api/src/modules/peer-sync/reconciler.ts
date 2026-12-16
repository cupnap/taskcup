import {restrictImportedPair} from './project-visibility';
import {assertPairDirection,observeInboundEdit,refreshProjectBaseline,wakeOpenedIssues,wakeSourceWriteback,withProjectPairFence} from './project-direction';
import {Inject,Injectable,Logger,type OnModuleInit} from '@nestjs/common';
import type {DeliveredEvent,PeerSyncState} from '@taskcup/shared';
import {ApiError,EventBus,type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {TransferWorker} from '../../core/transfer-worker';
import {Issues,recordIssueChanges} from '../issues';
import {fingerprint,reconcileFields} from './field-merge';
import {patchVersionFields,revisionsForPatch,taskcupFieldRevisions,taskcupWriteVersion,type RemoteFieldRevisions} from './field-versions';
import {JiraOAuth,PeerAuthenticationError} from './jira-oauth';
import {CutoverConflict,confirmedSuccessors} from './legacy-exports';
import {mappedValue,readTaskcupMapped} from './mapped-fields';
import {resolveRelationshipMappings} from './relationship-mappings';
import {PeerRemote,RemoteConflict,RemoteCreatePending,RemoteRejected,RemoteUnavailable,type RemoteIssue} from './remote';
import {pollRemoteChanges} from './remote-changes';
import {remoteInScope} from './remote-scope';
import {claimSyncWork,finishSyncWork,nextSyncWork,peerSyncWork,type SyncOutcome,type SyncWork} from './schedule';
import {PeerSyncItems} from './sync-items';
import {PeerSyncStore,type Baseline,type Config,type StoredBinding,type SyncSite} from './sync-store';
import {changeTypes} from './changes-feed';
import {applyTaskcupFields} from './taskcup-fields';

class LocalUnavailable extends Error {}
const logger=new Logger('PeerReconciler');
const localChanges=new Set<DeliveredEvent['type']>(changeTypes);
const pollMs=125;
type PairWork=SyncWork & {subjectId:string};
const sameVersion=(left:RemoteIssue,right:RemoteIssue)=>left.updatedAt===right.updatedAt && left.writeVersion===right.writeVersion;

@Injectable()
export class PeerReconciler extends TransferWorker implements OnModuleInit {
  private readonly activeWork=new Set<Promise<void>>();
  private unsubscribe?:()=>void;

  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore,@Inject(JiraOAuth) private readonly oauth:JiraOAuth,
    @Inject(Issues) private readonly issues:Issues,@Inject(PeerSyncItems) private readonly items:PeerSyncItems,
    @Inject(EventBus) private readonly events:EventBus) {
    super({busyMs:0,idleMs:pollMs,maxIdleMs:2000,retryMs:1000,wakeOn:{db:store.db,queue:peerSyncWork}});
  }

  onModuleInit() {
    this.unsubscribe=this.events.subscribe(async (event,signal)=>{
      signal.throwIfAborted();
      if (event.type==='peer-sync.configuration.changed' || event.type==='peer-sync.site.changed' ||
        event.type==='peer-sync.binding.changed') {
        this.wake();
        return;
      }
      if (event.type==='issue.created' || event.type==='issue.updated')
        await this.store.evaluateRules(event.payload.projectId,event.payload.issueId);
      if (event.type==='issue.updated') await observeInboundEdit(this.store.db,event.payload.issueId);
      if (event.type==='permissions.changed') await wakeOpenedIssues(this.store.db,event.payload.projectId);
      if (!localChanges.has(event.type) || !('issueId' in event.payload) || !event.payload.issueId) return;
      const {issueId}=event.payload;
      const {rowCount}=await this.store.db.pool.query(`
        UPDATE peer_sync_bindings SET sync_ready_at=statement_timestamp(),sync_revision=sync_revision+1
        WHERE issue_id=$1 AND sync_ready_at IS NOT NULL`,[issueId]);
      if (!rowCount) return;
      this.wake();
      await wakeSourceWriteback(this.store.db,issueId);
    },{mode:'durable',name:'peer-sync.issue-changes'});
  }

  protected async transferBatch() {
    if (this.activeWork.size>=2) return false;
    const waitMs=await nextSyncWork(this.store.db);
    if (waitMs==null) return false;
    if (waitMs>0) return {idleUntil:Math.max(pollMs,waitMs)};
    const job=await claimSyncWork(this.store.db);
    if (!job) return {idleUntil:pollMs};
    const work=this.run(job).catch(()=>logger.warn('Could not record peer synchronization outcome'))
      .finally(()=>{
        this.activeWork.delete(work);
        this.wake();
      });
    this.activeWork.add(work);
    return true;
  }

  protected transferFailed() {logger.warn('Could not claim peer synchronization');}

  override async onModuleDestroy() {
    this.unsubscribe?.();
    await super.onModuleDestroy();
    await Promise.all(this.activeWork);
  }

  private async run(job:SyncWork) {
    const signal=AbortSignal.any([this.transferSignal,AbortSignal.timeout(60_000)]);
    let outcome:SyncOutcome;
    try {
      outcome=job.subjectId?await this.reconcile({...job,subjectId:job.subjectId},signal)
        :await pollRemoteChanges(this.store,this.oauth,job,signal);
    } catch (error) {
      outcome=this.transferSignal.aborted?'interrupted':error instanceof RemoteConflict?'conflict'
        :error instanceof RemoteCreatePending?'creation-pending':'retry';
    }
    await finishSyncWork(this.store.db,job,outcome);
  }

  private async load(tx:Transaction,job:PairWork,lock:'share'|'update'='share') {
    const {client}=tx;
    const site=await this.store.site(client,job.projectId,job.siteId,lock);
    const config=await this.store.configuration(client,site.id);
    if (!config) return;
    const binding=await this.store.binding(client,site.id,job.subjectId,true);
    return {site,config,binding};
  }

  private async currentPrincipal(tx:Transaction,site:SyncSite,config:Config,binding:StoredBinding) {
    await lockIssueConfiguration(tx.client);
    await lockProjectIssueConfiguration(tx.client,site.projectId);
    await this.store.access.lockPermissionChanges(tx.client,'shared');
    const existing=await this.store.site(tx.client,site.projectId,site.id,'share');
    const current=await this.store.configuration(tx.client,site.id);
    if (!await assertPairDirection(tx.client,site.id)) throw new LocalUnavailable();
    if (!existing.available || !current?.enabled || existing.version!==site.version || current.version!==config.version)
      throw new LocalUnavailable();
    const pair=await this.store.binding(tx.client,site.id,binding.id,true);
    if (pair.version!==binding.version) throw new LocalUnavailable();
    return this.store.principal(tx.client,config.actorId,true);
  }

  private async current(tx:Transaction,site:SyncSite,config:Config,binding:StoredBinding) {
    const actor=await this.currentPrincipal(tx,site,config,binding);
    const issue=await this.store.reader.find(actor,{id:binding.issueId},tx.client,true);
    if (issue.projectId!==site.projectId || issue.archived || !(await this.store.unrestricted(tx.client,issue.id)))
      throw new LocalUnavailable();
    return {actor,issue};
  }

  private async pushWithdrawals(site:SyncSite,config:Config,binding:StoredBinding,signal:AbortSignal) {
    if (site.provider!=='taskcup' || !config.syncComments || !binding.remoteKey || !binding.remoteId) return;
    const current=<T>(work:(tx:Transaction,actor:Awaited<ReturnType<PeerReconciler['currentPrincipal']>>)=>Promise<T>)=>
      this.store.db.transaction(async tx=>work(tx,await this.currentPrincipal(tx,site,config,binding)));
    const {remoteKey,remoteId}=binding;
    await this.items.pushModeration(binding,site.projectId,current,async()=>{
      const credential=await current(tx=>this.store.credentials(tx.client,site.id));
      const remote=await PeerRemote.connect(this.store,this.oauth,site,config,credential,signal,
        ()=>current(async()=>{signal.throwIfAborted();}));
      const target=await remote.readIssue(remoteKey,remoteId);
      if (target.restricted || !remoteInScope(config,target) && binding.legacyRemoteId!==target.id) throw new RemoteUnavailable();
      return {remote,target};
    });
  }

  private reconcile(job:PairWork,signal:AbortSignal):Promise<SyncOutcome> {
    return withProjectPairFence<SyncOutcome>(this.store.db,job.siteId,()=>this.reconcilePair(job,signal),'interrupted');
  }

  private async reconcilePair(job:PairWork,signal:AbortSignal):Promise<SyncOutcome> {
    const state=await this.store.db.transaction(tx=>this.load(tx,job)).catch((error:unknown)=>{
      if (error instanceof ApiError && error.getStatus()===404) return;
      throw error;
    });
    if (!state) return 'stopped';
    const {site,config,binding}=state;
    let outcome:PeerSyncState;
    let remoteSnapshot:RemoteIssue|undefined;
    let siteWideRevocation=false,issueUnavailable=false;
    try {
      if (!site.available || !config.enabled) throw new LocalUnavailable();
      const withCurrent=<T>(work:(tx:Transaction,active:Awaited<ReturnType<PeerReconciler['current']>>)=>Promise<T>)=>
        this.store.db.transaction(async tx=>work(tx,await this.current(tx,site,config,binding)));
      const mappings=config.fieldMappings??[];
      const source=await withCurrent(async (tx,active)=>({...active,
        credential:await this.store.credentials(tx.client,site.id),
        writeVersion:await taskcupWriteVersion(tx.client,active.issue.id),
        mapped:mappings.length?await readTaskcupMapped(tx.client,this.store.access,active.actor,active.issue,mappings.map(field=>field.localField)):undefined,
      })).catch(async(error:unknown)=>{
        if (error instanceof LocalUnavailable || error instanceof ApiError && error.getStatus()===404)
          await this.pushWithdrawals(site,config,binding,signal);
        throw error;
      });
      let exportedVersion:string|undefined;
      const check=()=>withCurrent(async (tx,{issue})=>{
        signal.throwIfAborted();
        if (exportedVersion && await taskcupWriteVersion(tx.client,issue.id)!==exportedVersion) throw new RemoteConflict();
      });
      const remote=await PeerRemote.connect(this.store,this.oauth,site,config,source.credential,signal,check);
      let remoteKey=binding.remoteKey,remoteId=binding.remoteId;
      if (!remoteKey) {
        if (!config.creation) throw new LocalUnavailable();
        const typeMapping=mappings.find(mapping=>mapping.localField==='typeId');
        const mappedType=typeMapping?.values.length?mappedValue(source.issue.typeId,typeMapping,'remote'):undefined;
        const creation={...config.creation,type:typeof mappedType==='string'?mappedType:config.creation.type};
        const counterpart=await remote.createIssue(binding,creation,source.issue,()=>withCurrent(async tx=>{
          await tx.client.query('UPDATE peer_sync_bindings SET create_submitted_at=now() WHERE id=$1',[binding.id]);
        }));
        remoteKey=counterpart.key;
        remoteId=counterpart.id;
      }
      const destination=await remote.readIssue(remoteKey,remoteId,mappings).catch(async(error:unknown)=>{
        if (error instanceof RemoteUnavailable && binding.remoteId) issueUnavailable=true;
        if (error instanceof RemoteUnavailable && remote.isTaskcup && config.syncComments)
          await this.items.pullModeration(binding,config,remote,withCurrent);
        throw error;
      });
      const legacyKey=site.provider==='taskcup' && binding.legacyRemoteKey?.toUpperCase()===destination.key.toUpperCase();
      const legacyPair=site.provider==='taskcup' && (binding.legacyRemoteId===destination.id || legacyKey);
      issueUnavailable=destination.restricted;
      if (destination.restricted || (!remoteInScope(config,destination) && !legacyPair)) throw new RemoteUnavailable();
      remoteSnapshot=destination;
      const aliases=mappings.some(mapping=>['assigneeId','parentId'].includes(mapping.localField))
        ?await withCurrent((tx,{actor,issue})=>resolveRelationshipMappings(tx,this.store,site,config,actor,issue,source.mapped,destination))
        :undefined;
      const draft=reconcileFields(binding,config,source.issue,destination,source.mapped,aliases);
      let remoteRevisions:RemoteFieldRevisions|undefined;
      const compareFields=draft.revisionsNeeded;
      const remoteFields=[...new Set([...compareFields,...destination.writeVersion?patchVersionFields(draft.inbound):[]])];
      if (remoteFields.length) {
        remoteRevisions=await remote.fieldRevisions(destination,remoteFields,mappings,remote.isTaskcup && Object.keys(draft.checkpoints).length?binding.legacyObservedAt??null:undefined);
        const confirmed=await remote.readIssue(destination.key,destination.id,mappings);
        if (confirmed.restricted || !sameVersion(confirmed,destination) ||
          fingerprint(confirmed.fields)!==fingerprint(destination.fields)) throw new RemoteConflict();
      }
      const prepared=await withCurrent(async (tx,{actor,issue})=>{
        if (await taskcupWriteVersion(tx.client,issue.id)!==source.writeVersion) throw new RemoteConflict();
        const localFields=[...new Set([...compareFields,...destination.writeVersion?patchVersionFields(draft.outbound):[]])];
        const localRevisions=localFields.length?await taskcupFieldRevisions(tx.client,issue.id,localFields):{};
        let plan=compareFields.length && remoteRevisions
          ?reconcileFields(binding,config,source.issue,destination,source.mapped,aliases,{local:localRevisions,remote:remoteRevisions})
          :draft;
        if (binding.legacyBaseline && remoteRevisions?.kind==='taskcup') {
          const successors=await confirmedSuccessors(tx.client,issue.id,binding.lastSyncedAt,binding.legacyObservedAt??null,
            draft.checkpoints,remoteRevisions,plan.inbound);
          if (successors.size) plan=reconcileFields(binding,config,source.issue,destination,source.mapped,aliases,
            {local:localRevisions,remote:remoteRevisions,successors});
        }
        const exporting=Object.keys(plan.outbound).length>0;
        const revisions=destination.writeVersion && exporting
          ?revisionsForPatch(plan.outbound,localRevisions,{id:issue.id,updatedAt:Date.parse(issue.createdAt)}):{};
        if (binding.remoteId!==destination.id || binding.remoteKey!==destination.key) {
          const {rowCount}=await tx.client.query(`
            UPDATE peer_sync_bindings b SET remote_id=$2,remote_key=$3 WHERE id=$1
            AND NOT EXISTS(SELECT 1 FROM peer_sync_bindings other WHERE other.site_id=b.site_id AND other.id<>b.id
              AND (other.remote_id=$2 OR other.remote_key=$3))`,[binding.id,destination.id,destination.key]);
          if (!rowCount) throw new RemoteRejected('This peer issue is already synchronized');
        }
        if (legacyKey) await tx.client.query(`
          UPDATE peer_sync_legacy_pair_scope SET remote_id=$2,remote_key=NULL WHERE binding_id=$1`,
        [binding.id,destination.id]);
        const importing=Object.keys(plan.inbound).length>0;
        if (importing) {
          const origins=remoteRevisions?.kind==='taskcup'?revisionsForPatch(plan.inbound,remoteRevisions.values,
            {id:destination.id,updatedAt:destination.createdAt??destination.updatedAt}):{};
          await applyTaskcupFields(tx,this.issues,actor,{id:issue.id,projectId:issue.projectId},plan.inbound,origins,async locked=>{
            if (locked.updatedAt!==issue.updatedAt) throw new RemoteConflict();
          });
        }
        await this.saveBaseline(tx,binding.id,exporting?plan.pending:plan.baseline);
        if (importing && !exporting) await refreshProjectBaseline(tx,binding.id,issue.id);
        if (plan.conflicts.length) await recordIssueChanges(tx,issue,actor.id,plan.conflicts.map(({field,winner})=>
          ({field:'peerSync.conflict',before:field,after:winner})));
        return {plan,exporting,version:importing?await taskcupWriteVersion(tx.client,issue.id):source.writeVersion,revisions};
      });
      const {plan,exporting}=prepared;
      exportedVersion=prepared.version;
      if (exporting) {
        const refreshed=await remote.readIssue(destination.key,destination.id,mappings);
        if (refreshed.restricted) {issueUnavailable=true;throw new RemoteUnavailable();}
        if (!sameVersion(refreshed,destination)) throw new RemoteConflict();
        await remote.update(refreshed,plan.outbound,mappings,prepared.revisions,binding.issueId);
        if (plan.outbound.title!==undefined || plan.outbound.status!==undefined) {
          remoteSnapshot=await remote.readIssue(destination.key,destination.id);
          if (remoteSnapshot.restricted) {issueUnavailable=true;throw new RemoteUnavailable();}
        }
        if (plan.outbound.description!==undefined)
          plan.baseline.remote.description=fingerprint(remote.mirroredText(plan.outbound.description));
        await withCurrent(async (tx,{issue})=>{
          if (await taskcupWriteVersion(tx.client,issue.id)!==prepared.version) throw new RemoteConflict();
          await this.saveBaseline(tx,binding.id,plan.baseline);
          await refreshProjectBaseline(tx,binding.id,issue.id);
        });
      }
      if (binding.legacyBaseline) await withCurrent(tx=>tx.client.query(
        'UPDATE peer_sync_bindings SET legacy_field_baseline=NULL WHERE id=$1',[binding.id]));
      await this.items.reconcile(binding,remote,destination,config,withCurrent);
      outcome='synced';
    } catch (error) {
      if (signal.aborted && signal.reason instanceof Error && signal.reason.name==='AbortError') throw signal.reason;
      outcome=this.outcome(error);
      siteWideRevocation=error instanceof PeerAuthenticationError && error.siteWide;
    }
    return this.finishPair(job,{site,config},{outcome,remoteSnapshot,siteWideRevocation,issueUnavailable});
  }

  private async finishPair(job:PairWork,{site,config}:{site:SyncSite;config:Config},
    {outcome,remoteSnapshot,siteWideRevocation,issueUnavailable}:{
      outcome:PeerSyncState;remoteSnapshot?:RemoteIssue;siteWideRevocation:boolean;issueUnavailable:boolean;
    }):Promise<SyncOutcome> {
    const nextDelay=await this.store.db.transaction(async tx=>{
      const current=await this.load(tx,job,'update');
      if (!current) return;
      if (current.site.version!==site.version || current.config.version!==config.version) {
        await this.store.recordState(tx,current.site,current.binding,'pending');
        return 'conflict' as const;
      }
      if (issueUnavailable) await restrictImportedPair(tx,current.site,current.binding);
      await this.store.recordState(tx,current.site,current.binding,outcome);
      if (siteWideRevocation) await this.store.revokeSiteAccess(tx,site);
      if (outcome==='synced' && remoteSnapshot)
        await tx.client.query(`UPDATE peer_sync_bindings SET remote_observed_at=$2,remote_snapshot=$3
          WHERE id=$1 AND (remote_observed_at,remote_snapshot) IS DISTINCT FROM ($2::timestamptz,$3::jsonb)`,
        [current.binding.id,new Date(remoteSnapshot.updatedAt),JSON.stringify({
          title:remoteSnapshot.fields.title,status:remoteSnapshot.statusName??null,reporter:remoteSnapshot.reporterName,
        })]);
      // A reciprocal worker may be finishing its legacy export. Give it one
      // immediate retry, then wait for a change or the normal stopped-pair poll.
      if (outcome==='field-conflict' && current.binding.state!==outcome) return 'conflict' as const;
      return outcome==='synced'?'synced' as const:siteWideRevocation?'auth-blocked' as const:'stopped' as const;
    }).catch((error:unknown)=>{
      if (!(error instanceof ApiError) || error.getStatus()!==404) throw error;
    });
    return nextDelay??'stopped';
  }

  private async saveBaseline(tx:Transaction,bindingId:string,baseline:Baseline) {
    await tx.client.query(`UPDATE peer_sync_bindings SET
      legacy_field_baseline=CASE WHEN legacy_field_baseline='{}'::jsonb THEN baseline ELSE legacy_field_baseline END,
      baseline=$2 WHERE id=$1 AND baseline IS DISTINCT FROM $2::jsonb`,
      [bindingId,JSON.stringify(baseline)]);
  }

  private outcome(error:unknown):PeerSyncState {
    if (error instanceof CutoverConflict) return 'field-conflict';
    if (error instanceof PeerAuthenticationError) return error.siteWide?'authorization-required':'remote-unavailable';
    if (error instanceof RemoteUnavailable) return 'remote-unavailable';
    if (error instanceof LocalUnavailable || (error instanceof ApiError && [403,404].includes(error.getStatus())))
      return 'local-unavailable';
    if (error instanceof RemoteRejected || (error instanceof ApiError && [400,413,422].includes(error.getStatus())))
      return 'failed';
    throw error;
  }
}
