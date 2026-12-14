import {Inject,Injectable} from '@nestjs/common';
import {createHash} from 'node:crypto';
import {idSchema} from '@taskcup/shared';
import type {Actor,IssueLink,Page,PeerSyncLinkMapping} from '@taskcup/shared';
import {type Transaction} from '../../core';
import {IssueActivity,IssueAttachments,IssueLinks,maxUploadBytes,recordIssueChanges,type FoundIssue} from '../issues';
import {Worklogs} from '../worklog';
import {attributeAuthor,peerAuthorSchema} from './attribution';
import {readModeration} from './comment-moderation';
import {commentsWithOrigins,receiveComment} from './comment-origins';
import {fingerprint} from './field-merge';
import {itemOrigin,itemReceiptId,receiveItem,rememberNativeItem,type OriginKind} from './item-origins';
import {itemVersions} from './item-versions';
import {RemoteConflict,RemoteRejected,RemoteUnavailable,
  type PeerAttachment,type PeerComment,type PeerIssueLink,type PeerRemote,type PeerWorklog,type RemoteIssue,type WorklogValues} from './remote';
import {PeerSyncStore,type Config,type StoredBinding} from './sync-store';

type Context={actor:Actor;issue:FoundIssue};
type Current=<T>(work:(tx:Transaction,current:Context)=>Promise<T>)=>Promise<T>;
type Origin='taskcup'|'remote'|'shared';
type Link={moderation_receipt?:string|null;local_id:string;remote_id:string;origin:Origin;local_hash:string;remote_hash:string};
type ItemKind='comment'|'attachment'|'worklog'|'link';
type LinkedPeer={localId:string;localKey:string;remoteId:string;remoteKey:string};
const remoteLinkKey=(type:string,inward:boolean,target:string)=>type+':'+inward+':'+target;
const itemSafetyRecheck=60*60*1000;
const worklogFields=({seconds,startedAt,comment}:WorklogValues)=>({seconds,startedAt,comment});
const worklogHash=(entry:WorklogValues)=>fingerprint(worklogFields(entry));

const byId=<T extends {id:string}>(values:readonly T[])=>new Map(values.map(value=>[value.id,value]));
const bytesHash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
type SourcedItem={id:string;source?:string|null;restricted?:boolean;marker?:unknown};
const localSource=(item:SourcedItem)=>item.source??item.id;
function remoteMatches<T extends SourcedItem & {source?:string}>(items:Map<string,T>,remote:PeerRemote,issue:RemoteIssue,kind:OriginKind) {
  const visible=[...items.values()].filter(item=>!item.restricted);
  const sources=new Map(visible.map(item=>[remote.itemSource(issue,kind,item),item]));
  const markers=new Map(visible.filter(item=>item.marker).map(item=>[item.marker,item]));
  return (source:string,request?:string)=>{
    const item=sources.get(source)??markers.get(request);
    return item && items.has(item.id)?item:undefined;
  };
}
function synchronizedOrigin(left:SourcedItem,right:SourcedItem|undefined,remoteId:string,request?:string):Origin {
  if (left.source===remoteId) return 'remote';
  if (!left.source || !right || (request!==undefined && right.marker===request)) return 'taskcup';
  return right.source?'shared':'remote';
}

async function collect<T>(read:(query:{limit:100;cursor?:string})=>Promise<Page<T>>) {
  const items:T[]=[];
  let cursor:string|null=null;
  do {
    const next=await read({limit:100,...cursor&&{cursor}});
    items.push(...next.items);
    cursor=next.nextCursor;
  } while (cursor);
  return items;
}

@Injectable()
export class PeerSyncItems {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore,
    @Inject(IssueActivity) private readonly activity:IssueActivity,@Inject(IssueAttachments) private readonly files:IssueAttachments,
    @Inject(Worklogs) private readonly time:Worklogs,@Inject(IssueLinks) private readonly relations:IssueLinks) {}

  async reconcile(binding:StoredBinding,remote:PeerRemote,target:RemoteIssue,config:Config,current:Current) {
    if (!config.syncComments && !config.syncAttachments && !config.syncWorklogs && !config.linkMappings?.length) return;
    const {context,local}=await current(async (tx,value)=>({context:value,local:await itemVersions(tx.client,value.issue.id)}));
    const enabled={comment:config.syncComments,attachment:config.syncAttachments,worklog:config.syncWorklogs};
    for (const kind of ['comment','attachment','worklog'] as const) {
      if (!enabled[kind]) continue;
      const previous=binding.itemCursors[kind];
      const remoteVersion=target.itemVersions?.[kind];
      const localVersion=local[kind]??'0';
      if (remoteVersion!==undefined && previous?.local===localVersion && previous.remote===remoteVersion &&
          previous.configuration===config.version && previous.checkedAt>Date.now()-itemSafetyRecheck) continue;
      if (kind==='comment') await this.comments(binding.id,context,remote,target,config,current);
      if (kind==='attachment') await this.attachments(binding.id,context,remote,target,current);
      if (kind==='worklog') await this.worklogs(binding.id,context,remote,target,config,current);
      if (remoteVersion!==undefined) await current(tx=>tx.client.query(`
        UPDATE peer_sync_bindings SET item_cursors=jsonb_set(item_cursors,ARRAY[$2],$3::jsonb) WHERE id=$1`,
      [binding.id,kind,JSON.stringify({local:localVersion,remote:remoteVersion,configuration:config.version,checkedAt:Date.now()})]));
    }
    if (config.linkMappings?.length) await this.issueLinks(binding,context,remote,target,config.linkMappings,current);
  }

  private async recordSource(tx:Transaction,table:'peer_sync_comment_receipts'|'peer_sync_worklog_receipts',column:'comment_id'|'worklog_id',
    issueId:string,actorId:string,requestId:string,localId:string,sourceId:string) {
    if (!idSchema.safeParse(sourceId).success) return;
    await tx.client.query(`INSERT INTO ${table}(issue_id,actor_id,request_id,${column},source_id) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT DO NOTHING`,[issueId,actorId,requestId,localId,sourceId]);
  }

  private async links(binding:string,kind:ItemKind) {
    const {rows}=await this.store.db.pool.query<Link>(`
      SELECT local_id,remote_id,origin,local_hash,remote_hash,moderation_receipt FROM peer_sync_items WHERE binding_id=$1 AND kind=$2`,[binding,kind]);
    return rows;
  }

  private async pair(tx:Transaction,binding:string,kind:ItemKind,origin:Origin,left:string,right:string,localHash:string,remoteHash:string,receipt?:string) {
    await tx.client.query(`INSERT INTO peer_sync_items(binding_id,kind,origin,local_id,remote_id,local_hash,remote_hash,moderation_receipt)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(binding_id,kind,local_id) DO UPDATE SET
        local_hash=excluded.local_hash,remote_hash=excluded.remote_hash,
        moderation_receipt=coalesce(excluded.moderation_receipt,peer_sync_items.moderation_receipt)
        WHERE peer_sync_items.remote_id=excluded.remote_id`,
    [binding,kind,origin,left,right,localHash,remoteHash,receipt]);
  }

  private async comments(binding:string,{actor,issue}:Context,remote:PeerRemote,target:RemoteIssue,config:Config,current:Current) {
    const copies=await this.links(binding,'comment');
    const snapshot=await this.store.db.transaction(tx=>collect(query=>commentsWithOrigins(tx,this.activity,actor,issue.key,query)));
    const local=byId(snapshot
      .map(comment=>({...comment,timestamp:Date.parse(comment.editedAt??comment.createdAt)})));
    const destination=byId(await remote.comments(target));
    const receipts=copies.flatMap(pair=>{
      const receipt=destination.get(pair.remote_id)?.moderationReceipt;
      return receipt && receipt!==pair.moderation_receipt?[{id:pair.remote_id,receipt}]:[];
    });
    if (receipts.length) await current(tx=>tx.client.query(`
      UPDATE peer_sync_items i SET moderation_receipt=r.receipt
      FROM jsonb_to_recordset($2::jsonb) r(id text,receipt text)
      WHERE i.binding_id=$1 AND i.kind='comment' AND i.remote_id=r.id`,[binding,JSON.stringify(receipts)]));
    for (const pair of copies) {
      const left=local.get(pair.local_id),right=destination.get(pair.remote_id);
      local.delete(pair.local_id);
      destination.delete(pair.remote_id);
      if (left && right && !right.restricted) await this.mergeComment(binding,left,right,pair,remote,target,current);
      // A Jira comment can disappear when its audience changes. Remove only a synchronized copy.
      if (pair.origin==='remote' && left && (!right || right.restricted))
        await current((tx,{actor,issue})=>remote.isTaskcup
          ?this.activity.removePeerComment(tx,actor,issue.key,left.id,left.version)
          :this.activity.removeComment(actor,issue.key,left.id));
      if (pair.origin==='taskcup' && !left && right && !right.restricted)
        await remote.withdrawComment(target,right);
    }
    const recoveredMatch=remoteMatches(destination,remote,target,'comment');
    for (const left of local.values()) {
      const requestId=itemReceiptId(binding,left.id);
      const source=localSource(left);
      const recovered=recoveredMatch(source,requestId);
      if (!recovered && !left.source) await current(tx=>rememberNativeItem(tx,'comment',issue.id,left.id));
      const author=peerAuthorSchema.safeParse({name:left.externalAuthor?.name??left.author.name}).data;
      const remoteId=recovered?.id??await remote.addComment(target,left.body,requestId,author,source,left.redactedAt,left.withheld);
      const origin=synchronizedOrigin(left,recovered,remoteId,requestId);
      const remoteHash=fingerprint(recovered?.body??remote.mirroredText(left.body));
      const localHash=fingerprint(left.body);
      if (recovered && remote.isTaskcup && (left.redactedAt!==recovered.redactedAt || Boolean(left.withheld)!==Boolean(recovered.withheld))) {
        await this.mergeComment(binding,left,recovered,{origin,local_id:left.id,remote_id:remoteId,local_hash:localHash,remote_hash:remoteHash},
          remote,target,current);
      } else {
        await current(tx=>this.pair(tx,binding,'comment',origin,left.id,remoteId,localHash,remoteHash,recovered?.moderationReceipt));
      }
      destination.delete(remoteId);
    }
    for (const right of destination.values()) {
      if (right.restricted || !right.body.trim()) continue;
      await current(async (tx,{actor,issue})=>{
        const source=remote.itemSource(target,'comment',right);
        const created=await receiveComment(tx,issue.id,source,async()=>{
          const author=await attributeAuthor(tx,this.store.access,issue,right.author,config);
          return this.activity.addCommentToIssue(tx,actor,{issueId:issue.id,projectId:issue.projectId},right.body,undefined,undefined,{author,redactedAt:right.redactedAt,withheld:right.withheld});
        });
        const text='body' in created?created.body:right.body;
        await this.pair(tx,binding,'comment',created.id===source?'taskcup':'remote',created.id,right.id,fingerprint(text),fingerprint(right.body),
          right.moderationReceipt);
        if (created.id!==source) await this.recordSource(tx,'peer_sync_comment_receipts','comment_id',issue.id,actor.id,
          itemReceiptId(binding,right.id),created.id,source);
      });
    }
  }

  async pushModeration(binding:StoredBinding,projectId:string,current:<T>(work:(tx:Transaction,actor:Actor)=>Promise<T>)=>Promise<T>,
    destination:()=>Promise<{remote:PeerRemote;target:RemoteIssue}>) {
    const links=await this.links(binding.id,'comment');
    if (!links.length) return;
    const inspect=(ids:string[])=>current((tx,actor)=>readModeration(this.store,tx,actor,projectId,binding.issueId,ids));
    const changes=await inspect(links.map(l=>l.local_id));
    if (!changes.length) return;
    const pairs=new Map(links.map(link=>[link.local_id,link]));
    const {remote,target}=await destination();
    const copies=byId(await remote.comments(target));
    for (const change of changes) {
      const pair=pairs.get(change.id)!;
      const copy=copies.get(pair.remote_id);
      if (!copy || copy.restricted) continue;
      if (change.operation==='remove') {
        if (pair.origin==='taskcup') await remote.withdrawComment(target,copy);
      } else if (!copy.redactedAt || copy.redactedAt<change.redactedAt || copy.redactedAt===change.redactedAt && copy.withheld && !change.withheld) {
        // Destination reads and token refreshes may have taken time. Recheck the source
        // revision and audience before sending the replacement outside the transaction.
        const [latest]=await inspect([change.id]);
        if (!latest || latest.operation!=='redact' || latest.redactedAt!==change.redactedAt ||
          latest.withheld!==change.withheld || latest.body!==change.body) throw new RemoteConflict();
        await remote.redactComment(target,copy,change.body,change.redactedAt,change.withheld);
        const hash=fingerprint(change.body);
        await current(tx=>this.pair(tx,binding.id,'comment',pair.origin,change.id,copy.id,hash,hash));
      }
    }
  }

  async pullModeration(binding:StoredBinding,config:Config,remote:PeerRemote,current:Current) {
    if (!binding.remoteId || !binding.remoteKey) return;
    const links=await this.links(binding.id,'comment');
    const pairs=new Map(links.map(link=>[link.remote_id,link]));
    const projects=[...new Set([...config.remoteProjects??[],...config.creation?[config.creation.project]:[]])];
    if (binding.legacyRemoteId===binding.remoteId || binding.legacyRemoteKey===binding.remoteKey)
      projects.push(binding.remoteKey.split('-')[0]!);
    if (!projects.length) return;
    const copies=links.map(link=>link.moderation_receipt?{id:link.remote_id,receipt:link.moderation_receipt}
      :{id:link.remote_id,previousHash:link.remote_hash});
    for (let offset=0;offset<copies.length;offset+=25) {
      const batch=copies.slice(offset,offset+25);
      const requested=new Set(batch.map(item=>item.id));
      const changes=await remote.commentModeration(projects,binding.remoteId,batch);
      await current(async(tx,{actor,issue})=>{
        for (const change of changes) {
          if (!requested.has(change.id)) throw new RemoteRejected('Unknown comment in moderation response');
          const pair=pairs.get(change.id)!;
          const {rows:[copy]}=await tx.client.query<{version:number;revision:string|null;withheld:boolean}>(`
            SELECT body_version AS version,to_char(coalesce(redacted_source_at,redacted_at) AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS revision,redaction_withheld AS withheld FROM issue_comments WHERE issue_id=$1 AND id=$2`,
          [issue.id,pair.local_id]);
          if (!copy) continue;
          if (change.operation==='remove') {
            if (pair.origin==='remote') await this.activity.removePeerComment(tx,actor,issue.key,pair.local_id,copy.version);
          } else if (!copy.revision || copy.revision<change.redactedAt || copy.revision===change.redactedAt && copy.withheld && !change.withheld) {
            await this.activity.redactCommentFromPeer(tx,actor,issue.key,pair.local_id,{...change,version:copy.version});
            const hash=fingerprint(change.body);
            // An older pull has only its original content fingerprint to prove
            // prior receipt if moderation happens again before access returns.
            await this.pair(tx,binding.id,'comment',pair.origin,pair.local_id,pair.remote_id,hash,
              pair.moderation_receipt?hash:pair.remote_hash);
          }
        }
      });
    }
  }

  private async mergeComment(binding:string,left:PeerComment & {version:number},right:PeerComment,pair:Link,
    remote:PeerRemote,target:RemoteIssue,current:Current) {
    const lhs=fingerprint(left.body),rhs=fingerprint(right.body);
    if (remote.isTaskcup && (left.redactedAt!==right.redactedAt || Boolean(left.withheld)!==Boolean(right.withheld))) {
      if (left.redactedAt && (!right.redactedAt || left.redactedAt>right.redactedAt || left.redactedAt===right.redactedAt && right.withheld)) {
        await remote.redactComment(target,right,left.body,left.redactedAt,left.withheld);
        await current(tx=>this.pair(tx,binding,'comment',pair.origin,left.id,right.id,lhs,fingerprint(remote.mirroredText(left.body))));
      } else if (right.redactedAt) {
        const {redactedAt}=right;
        await current(async (tx,{actor,issue})=>{
          await this.activity.redactCommentFromPeer(tx,actor,issue.key,left.id,{body:right.body,version:left.version,redactedAt,withheld:right.withheld});
          await this.pair(tx,binding,'comment',pair.origin,left.id,right.id,rhs,rhs);
        });
      }
      return;
    }
    if (lhs===pair.local_hash && rhs===pair.remote_hash) return;
    if (lhs===rhs) {
      await current(tx=>this.pair(tx,binding,'comment',pair.origin,left.id,right.id,lhs,rhs));
      return;
    }
    const localChanged=lhs!==pair.local_hash,remoteChanged=rhs!==pair.remote_hash;
    const localWins=localChanged && (!remoteChanged || Date.now()-left.timestamp<=remote.age(right.timestamp));
    if (localWins) await remote.editComment(target,right,left.body);
    await current(async (tx,{actor,issue})=>{
      const updated=localWins ? left : await this.activity.editComment(actor,issue.key,left.id,{body:right.body,version:left.version});
      await this.pair(tx,binding,'comment',pair.origin,left.id,right.id,
        fingerprint(updated.body),localWins?fingerprint(remote.mirroredText(left.body)):rhs);
      if (localChanged && remoteChanged)
        await recordIssueChanges(tx,issue,actor.id,[{field:'peerSync.conflict',before:'comment',after:localWins?'taskcup':'remote'}]);
    });
  }

  private async worklogs(binding:string,{actor,issue}:Context,remote:PeerRemote,target:RemoteIssue,config:Config,current:Current) {
    const copies=await this.links(binding,'worklog');
    const local=byId(await this.store.db.transaction(tx=>collect(query=>
      this.time.list(actor,{id:issue.id},query,'started',undefined,{connection:tx.client,publicOrigin:itemOrigin('worklog','w')}))));
    const destination=byId(await remote.worklogs(target));
    for (const pair of copies) {
      const left=local.get(pair.local_id),right=destination.get(pair.remote_id);
      local.delete(pair.local_id);
      destination.delete(pair.remote_id);
      if (left && right && !right.restricted) {
        await this.mergeWorklog(binding,left,right,pair,remote,target,current);
      } else if (pair.origin==='remote' && left) {
        await current((_tx,{actor,issue})=>this.time.remove(actor,{id:issue.id},left.id,{mode:'leave'}));
      } else if (pair.origin==='taskcup' && !left && right && !right.restricted) {
        await remote.removeWorklog(target,right.id);
      }
    }
    const recoveredMatch=remoteMatches(destination,remote,target,'worklog');
    for (const left of local.values()) {
      const requestId=itemReceiptId(binding,left.id);
      const source=localSource(left);
      const recovered=recoveredMatch(source,requestId);
      if (!recovered && !left.source) await current(tx=>rememberNativeItem(tx,'worklog',issue.id,left.id));
      const author=peerAuthorSchema.safeParse({name:left.externalAuthor?.name??left.author.name}).data;
      const remoteId=recovered?.id??await remote.addWorklog(target,worklogFields(left),requestId,author,source);
      const remoteHash=worklogHash(recovered??{...left,comment:remote.mirroredText(left.comment)});
      await current(tx=>this.pair(tx,binding,'worklog',synchronizedOrigin(left,recovered,remoteId,requestId),left.id,remoteId,
        worklogHash(left),remoteHash));
      destination.delete(remoteId);
    }
    for (const right of destination.values()) {
      if (right.restricted) continue;
      await current(async (tx,{actor,issue})=>{
        const source=remote.itemSource(target,'worklog',right);
        const created=await receiveItem(tx,'worklog',issue.id,source,async()=>{
          const author=await attributeAuthor(tx,this.store.access,issue,right.author,config);
          return this.time.add(actor,{id:issue.id},{...worklogFields(right),visibility:null,adjustment:{mode:'leave'}},undefined,{transaction:tx,author});
        });
        await this.pair(tx,binding,'worklog',created.id===source?'taskcup':'remote',created.id,right.id,
          worklogHash('seconds' in created?created:right),worklogHash(right));
        if (created.id!==source) await this.recordSource(tx,'peer_sync_worklog_receipts','worklog_id',issue.id,actor.id,
          itemReceiptId(binding,right.id),created.id,source);
      });
    }
  }

  private async mergeWorklog(binding:string,left:WorklogValues & {id:string;updatedAt:string},right:PeerWorklog,pair:Link,
    remote:PeerRemote,target:RemoteIssue,current:Current) {
    const localHash=worklogHash(left),remoteHash=worklogHash(right);
    const localChanged=localHash!==pair.local_hash,remoteChanged=remoteHash!==pair.remote_hash;
    if (!localChanged && !remoteChanged) return;
    const localWins=localChanged && (!remoteChanged || Date.now()-Date.parse(left.updatedAt)<=remote.age(right.timestamp));
    if (localHash!==remoteHash && localWins) await remote.editWorklog(target,right.id,worklogFields(left));
    await current(async (tx,{actor,issue})=>{
      const edited=localHash===remoteHash || localWins?left:await this.time.edit(actor,{id:issue.id},left.id,{
        ...worklogFields(right),adjustment:{mode:'leave'},
      });
      await this.pair(tx,binding,'worklog',pair.origin,left.id,right.id,worklogHash(edited),
        localWins?worklogHash({...left,comment:remote.mirroredText(left.comment)}):remoteHash);
      if (localChanged && remoteChanged && localHash!==remoteHash)
        await recordIssueChanges(tx,issue,actor.id,[{field:'peerSync.conflict',before:'worklog',after:localWins?'taskcup':'remote'}]);
    });
  }

  private async issueLinks(binding:StoredBinding,{actor,issue}:Context,remote:PeerRemote,target:RemoteIssue,
    mappings:PeerSyncLinkMapping[],current:Current) {
    const local=await collect(query=>this.relations.list(actor,issue.key,query));
    const external=await remote.issueLinks(target);
    const peers=await current(async tx=>{
      const peers=await this.linkedPeers(tx,binding,actor,local,external);
      if (!binding.lastSyncedAt) {
        const owners=peers.filter(peer=>peer.localId<issue.id).map(peer=>peer.localId);
        if (owners.length) await tx.client.query(`
          UPDATE peer_sync_bindings SET sync_ready_at=least(sync_ready_at,now()),sync_revision=sync_revision+1
          WHERE site_id=$1 AND issue_id=ANY($2::uuid[]) AND sync_ready_at IS NOT NULL`,[binding.siteId,owners]);
      }
      return peers.filter(peer=>peer.localId>issue.id);
    });
    const localPeers=new Map(peers.map(peer=>[peer.localId,peer]));
    const remotePeers=new Map(peers.map(peer=>[peer.remoteId,peer]));
    const ours=byId(local.filter(link=>localPeers.has(link.issue.id) && mappings.some(mapping=>mapping.localType===link.type)));
    const theirs=byId(external.filter(link=>remotePeers.has(link.other.id) &&
      mappings.some(mapping=>mapping.remoteType===link.type && mapping.inward===link.inward)));
    const copies=await this.links(binding.id,'link');
    const pair=(localId:string,remoteId:string,origin:Origin)=>current(tx=>this.pair(tx,binding.id,'link',origin,localId,remoteId,'',''));
    for (const copy of copies) {
      const left=ours.get(copy.local_id),right=theirs.get(copy.remote_id);
      ours.delete(copy.local_id);
      theirs.delete(copy.remote_id);
      if (copy.origin==='remote' && left && !right)
        await current((_tx,{actor,issue})=>this.relations.remove(actor,issue.key,left.id));
      if (copy.origin==='taskcup' && !left && right) {
        await this.checkLinkPeer(current,remotePeers.get(right.other.id)!);
        await remote.removeIssueLink(target,right.id);
      }
    }
    const remoteIndex=new Map([...theirs.values()].map(link=>[remoteLinkKey(link.type,link.inward,link.other.id),link]));
    for (const left of ours.values()) {
      const mapping=mappings.find(value=>value.localType===left.type)!;
      const peer=localPeers.get(left.issue.id)!;
      const existing=remoteIndex.get(remoteLinkKey(mapping.remoteType,mapping.inward,peer.remoteId));
      await this.checkLinkPeer(current,peer);
      const id=existing?.id??await remote.addIssueLink(target,mapping,{id:peer.remoteId,key:peer.remoteKey});
      await pair(left.id,id,existing?'shared':'taskcup');
      theirs.delete(id);
    }
    for (const right of theirs.values()) {
      const mapping=mappings.find(value=>value.remoteType===right.type && value.inward===right.inward)!;
      const peer=remotePeers.get(right.other.id)!;
      await this.checkLinkPeer(current,peer);
      await current(async (tx,{actor,issue})=>{
        const created=await this.relations.create(actor,issue.key,{type:mapping.localType,targetKey:peer.localKey});
        await this.pair(tx,binding.id,'link','remote',created.id,right.id,'','');
      });
    }
  }

  private async linkedPeers(tx:Transaction,binding:StoredBinding,actor:Actor,local:IssueLink[],remote:PeerIssueLink[]) {
    if (!local.length && !remote.length) return [];
    const visible=this.store.access.visibleIssues(actor);
    const start=visible.values.length;
    const {rows}=await tx.client.query<LinkedPeer>(`
      SELECT i.id AS "localId",concat(p.key,'-',i.number) AS "localKey",b.remote_id AS "remoteId",b.remote_key AS "remoteKey"
      FROM peer_sync_bindings b JOIN (${visible.sql}) i ON i.id=b.issue_id AND i.security_level_id IS NULL
      JOIN projects p ON p.id=i.project_id
      WHERE b.site_id=$${start+1} AND b.state='synced' AND b.remote_id IS NOT NULL AND b.remote_key IS NOT NULL
        AND i.id<>$${start+2} AND (i.id=ANY($${start+3}::uuid[]) OR b.remote_id=ANY($${start+4}::text[]))`,
    [...visible.values,binding.siteId,binding.issueId,local.map(link=>link.issue.id),remote.map(link=>link.other.id)]);
    return rows;
  }

  private checkLinkPeer(current:Current,peer:LinkedPeer) {
    return current(async (tx,{actor})=>{
      if (!await this.store.unrestricted(tx.client,peer.localId) || !await this.store.reader.canRead(actor,peer.localId,null,false,tx.client))
        throw new RemoteConflict();
    });
  }

  private async attachments(binding:string,{actor,issue}:Context,remote:PeerRemote,target:RemoteIssue,current:Current) {
    const copies=await this.links(binding,'attachment');
    const local=byId(await this.store.db.transaction(tx=>collect(query=>
      this.files.list(actor,issue.key,query,{connection:tx.client,origin:itemOrigin('attachment','a')}))));
    const refreshed=await remote.readIssue(target.key,target.id);
    if (refreshed.restricted) throw new RemoteUnavailable();
    const destination=byId(await remote.attachments(refreshed));
    for (const pair of copies) {
      const left=local.get(pair.local_id),right=destination.get(pair.remote_id);
      local.delete(pair.local_id);
      destination.delete(pair.remote_id);
      if (pair.origin==='remote' && left && !right)
        await current((_tx,{actor,issue})=>this.files.remove(actor,issue.key,left.id));
      if (pair.origin==='taskcup' && !left && right) await remote.removeAttachment(target,right.id);
    }
    const recoveredMatch=remoteMatches(destination,remote,target,'attachment');
    for (const left of local.values()) {
      this.attachmentSize(left);
      const stream=await this.files.readRange(actor,issue.key,left.id,{offset:0,limit:left.size});
      const chunks:Buffer[]=[];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
      const bytes=Buffer.concat(chunks);
      if (bytes.length!==left.size) throw new RemoteConflict();
      const digest=bytesHash(bytes);
      const source=localSource(left);
      const bySource=recoveredMatch(source);
      const recovered=bySource??await this.matchAttachment(destination,left,digest,remote,target);
      if (!recovered && !left.source) await current(tx=>rememberNativeItem(tx,'attachment',issue.id,left.id));
      const remoteId=recovered?.id??await remote.addAttachment(target,left,bytes,source);
      const origin=recovered && !bySource?'shared':synchronizedOrigin(left,recovered,remoteId);
      await current(tx=>this.pair(tx,binding,'attachment',origin,left.id,remoteId,digest,digest));
      destination.delete(remoteId);
    }
    for (const right of destination.values()) {
      this.attachmentSize(right);
      const content=await remote.download(target,right);
      const digest=bytesHash(content);
      await this.files.withBuffers([{name:right.name,content}],select=>current(async (tx,{actor,issue})=>{
        const source=remote.itemSource(target,'attachment',right);
        const added=await receiveItem(tx,'attachment',issue.id,source,async()=>{
          const staged=await select(tx);
          if (staged.skipped.length) throw new RemoteRejected('Taskcup attachment policy rejected the remote file');
          const [inserted]=await staged.add(actor,issue.id);
          return inserted!;
        });
        await this.pair(tx,binding,'attachment',added.id===source?'taskcup':'remote',added.id,right.id,digest,digest);
      }));
    }
  }

  private attachmentSize(attachment:PeerAttachment) {
    if (attachment.size>maxUploadBytes()) throw new RemoteRejected('Peer attachment exceeds the configured upload limit');
  }

  private async matchAttachment(candidates:Map<string,PeerAttachment>,file:PeerAttachment,digest:string,remote:PeerRemote,target:RemoteIssue) {
    for (const candidate of candidates.values()) {
      if (candidate.name!==file.name || candidate.size!==file.size) continue;
      if (bytesHash(await remote.download(target,candidate))===digest) return candidate;
    }
  }
}
