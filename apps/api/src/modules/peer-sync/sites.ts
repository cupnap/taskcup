import {Inject,Injectable} from '@nestjs/common';
import {createHash} from 'node:crypto';
import {
  type Actor,type PeerSite,type PeerSiteEdit,type PeerSiteInput,type PeerSiteLink,type PeerSiteOAuth,
  issueRemoteLinkInputSchema,peerPairProviders,searchPageSchema,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,parse,wakeWorkOnCommit,type Transaction} from '../../core';
import {byName,queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {RemoteLinks,registerRemoteLinkPresenter} from '../issue-extras';
import {cutoverPending,recordForcedDisconnect} from './project-cutover';
import {countUnsentIssues} from './project-unsent';
import {projectSourceKeys} from './providers/project-keys';
import {linksFor} from './providers/source-links';
import {availableTaskcupPeerSql} from '../oauth';
import {peerSyncWork,resumeStoppedPairs} from './schedule';

export const managePeerSites='peer-sync.manage';
export const viewPeerSites='peer-sync.view';

const missing=()=>new ApiError(404,'NOT_FOUND','Resource not found');
const stale=()=>new ApiError(409,'PEER_SITE_STALE','The connected site changed. Reload it before editing.');
export const availablePeerSite=(peerAlias:string)=>`(s.enabled AND (s.provider<>'taskcup' OR (${peerAlias}.enabled AND ${peerAlias}.deleted_at IS NULL)))`;
const available=availablePeerSite('p');
const fields=`s.id,s.name,s.provider,coalesce(s.base_url,p.origin) AS "baseUrl",s.enabled,s.version,${available} AS available`;
const relation='peer_sites s LEFT JOIN oauth_peers p ON p.id=s.oauth_peer_id';

registerRemoteLinkPresenter(async ({client},issue,links)=>{
  const peerUrls=links.flatMap(link=>link.globalId?.startsWith('peer-site:')?[link.object.url]:[]);
  if (!peerUrls.length) return [...links];
  const {rows}=await client.query<{url:string;key:string;title:string;status:string|null}>(`
    SELECT coalesce(s.base_url,p.origin)||'/browse/'||b.remote_key AS url,b.remote_key AS key,
      b.remote_snapshot->>'title' AS title,b.remote_snapshot->>'status' AS status
    FROM peer_sync_bindings b JOIN peer_sync_configurations c ON c.site_id=b.site_id
    JOIN peer_sites s ON s.id=b.site_id LEFT JOIN oauth_peers p ON p.id=s.oauth_peer_id
    WHERE b.issue_id=$1 AND s.project_id=$2 AND c.enabled AND ${available} AND NOT s.sync_access_revoked
      AND b.state='synced' AND b.remote_snapshot IS NOT NULL AND b.last_synced_at>statement_timestamp()-interval '7 hours'
      AND coalesce(s.base_url,p.origin)||'/browse/'||b.remote_key=ANY($3::text[])`,[issue.id,issue.projectId,peerUrls]);
  const byUrl=new Map(rows.map(({url,...peer})=>[url,peer]));
  return links.map(link=>{
    const peer=link.globalId?.startsWith('peer-site:')?byUrl.get(link.object.url):undefined;
    return peer?{...link,peer}:link;
  });
});

@Injectable()
export class PeerSites {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(RemoteLinks) private readonly links:RemoteLinks) {}

  list(projectId:string,input:unknown,onlyAvailable:boolean) {
    const page=parse(searchPageSchema,input);
    return queryPage<PeerSite>(this.db,{
      sql:`SELECT ${fields},(s.provider=ANY($3::text[]) AND EXISTS(SELECT FROM peer_sync_configurations c WHERE c.site_id=s.id)) AS "projectSync",
        (s.provider=ANY($3::text[]) AND NOT EXISTS(SELECT FROM peer_sync_configurations c WHERE c.site_id=s.id AND c.authorization_state='configured')) AS "projectSyncSetup" FROM ${relation} WHERE s.project_id=$1
        AND ($2::text IS NULL OR strpos(lower(s.name),lower($2))>0) ${onlyAvailable?`AND ${available} AND s.provider=ANY($4::text[])`:''}`,
      values:[projectId,page.q,projectSourceKeys,...onlyAvailable?[peerPairProviders]:[]],cursorContext:`peer-sync.site:${projectId}:${onlyAvailable}:${page.q??''}`,
    },page,byName);
  }

  oauthPeers(input:unknown) {
    const page=parse(searchPageSchema,input);
    return queryPage<PeerSiteOAuth>(this.db,{
      sql:`SELECT id,name,origin FROM (${availableTaskcupPeerSql}) p WHERE $1::text IS NULL OR strpos(lower(name),lower($1))>0`,
      values:[page.q],
    },page,byName);
  }

  private async authorize(tx:Transaction,actor:Actor,projectId:string) {
    await this.access.lockPermissionChanges(tx.client,'shared');
    await this.access.requireProject(actor,managePeerSites,projectId,tx.client,undefined,'write');
    await requireLiveMutationToken(tx.client,actor,projectId);
  }

  private async peer(client:PoolClient,id:string) {
    const {rows:[row]}=await client.query<PeerSiteOAuth>(availableTaskcupPeerSql+' AND id=$1 FOR SHARE',[id]);
    if (!row) throw missing();
    return row;
  }

  private async read(client:PoolClient,projectId:string,siteId:string,forWrite=false) {
    const {rows:[row]}=await client.query<PeerSite & {oauthPeerId:string|null}>(
      `SELECT ${fields},s.oauth_peer_id AS "oauthPeerId" FROM ${relation} WHERE s.project_id=$1 AND s.id=$2
        FOR ${forWrite?'UPDATE':'SHARE'} OF s`,[projectId,siteId]);
    if (!row) throw missing();
    const {oauthPeerId,...site}=row;
    return {site,oauthPeerId};
  }

  create(actor:Actor,projectId:string,data:PeerSiteInput) {
    return this.db.transaction(async tx=>{
      await this.authorize(tx,actor,projectId);
      const {client}=tx;
      const oauthId=data.provider==='taskcup'?(await this.peer(client,data.oauthPeerId)).id:null;
      const {rows:[created]}=await client.query<{id:string}>(`INSERT INTO peer_sites(project_id,name,provider,base_url,oauth_peer_id)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
      [projectId,data.name,data.provider,data.provider==='taskcup'?null:data.baseUrl,oauthId]);
      if (!created) throw new ApiError(409,'PEER_SITE_EXISTS','This site is already connected to the project');
      tx.publish({type:'peer-sync.site.changed',payload:{projectId,siteId:created.id,operation:'created'}});
      return (await this.read(client,projectId,created.id)).site;
    });
  }

  edit(actor:Actor,projectId:string,siteId:string,data:PeerSiteEdit) {
    return this.db.transaction(async tx=>{
      await this.authorize(tx,actor,projectId);
      const {client}=tx;
      const {site,oauthPeerId}=await this.read(client,projectId,siteId,true);
      if (data.version!==site.version) throw stale();
      const name=data.name??site.name,enabled=data.enabled??site.enabled;
      if (site.name===name && site.enabled===enabled) return site;
      if (enabled && !site.enabled && oauthPeerId) await this.peer(client,oauthPeerId);
      if (site.version===2147483647) throw stale();
      await client.query(`UPDATE peer_sites SET name=$2,enabled=$3,version=version+1,
        sync_poll_at=CASE WHEN $3 AND NOT enabled THEN statement_timestamp()+interval '30 seconds' ELSE sync_poll_at END
        WHERE id=$1`,[site.id,name,enabled]);
      if (enabled && !site.enabled) {
        await resumeStoppedPairs(client,site.id);
        wakeWorkOnCommit(client,peerSyncWork);
      }
      tx.publish({type:'peer-sync.site.changed',payload:{projectId,siteId:site.id,operation:'updated'}});
      return (await this.read(client,projectId,siteId)).site;
    });
  }

  private async sourcePasses(client:PoolClient,siteId:string,lock=false) {
    const {rows}=await client.query<{siteId:string;projectId:string}>(`SELECT p.site_id AS "siteId",s.project_id AS "projectId"
      FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id WHERE p.source_site_id=$1
      ORDER BY p.site_id ${lock?'FOR UPDATE OF p':''}`,[siteId]);
    return rows;
  }

  private async canForceRemoval(tx:Transaction,actor:Actor,projectId:string,passes:{projectId:string}[]) {
    const destinations=new Set(passes.map(pass=>pass.projectId));
    if (!destinations.size) destinations.add(projectId);
    for (const id of destinations) {
      if (!await this.access.can(actor,managePeerSites,{projectId:id},tx.client,'write')) return false;
      if (!await this.access.can(actor,'project.update',{projectId:id},tx.client,'write')) return false;
    }
    return true;
  }

  async removal(actor:Actor,projectId:string,siteId:string) {
    const {sites,...removal}=await this.db.transaction(async tx=>{
      await this.authorize(tx,actor,projectId);
      await this.read(tx.client,projectId,siteId);
      const passes=await this.sourcePasses(tx.client,siteId);
      const {total}=await cutoverPending(tx.client,passes.map(pass=>pass.siteId),true);
      return {sites:passes.map(pass=>pass.siteId),pending:total,canForce:await this.canForceRemoval(tx,actor,projectId,passes)};
    });
    const unsentIssues=await countUnsentIssues(this.db.pool,sites);
    return {...removal,...unsentIssues && {unsentIssues}};
  }

  remove(actor:Actor,projectId:string,siteId:string,version:number,force=false) {
    return this.db.transaction(async tx=>{
      await this.authorize(tx,actor,projectId);
      const {site}=await this.read(tx.client,projectId,siteId,true);
      if (version!==site.version) throw stale();
      const passes=await this.sourcePasses(tx.client,siteId,true);
      if (force && !await this.canForceRemoval(tx,actor,projectId,passes))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      const ids=passes.map(pass=>pass.siteId);
      await cutoverPending(tx.client,ids,force);
      const {bySite}=await cutoverPending(tx.client,ids,true,true);
      for (const pass of passes) {
        const pending=bySite.get(pass.siteId);
        if (pending) await recordForcedDisconnect(tx,actor,pass.projectId,pass.siteId,pending);
      }
      await tx.client.query('DELETE FROM peer_sites WHERE id=$1',[site.id]);
      tx.publish({type:'peer-sync.site.changed',payload:{projectId,siteId:site.id,operation:'deleted'}});
    });
  }

  link(actor:Actor,issueKey:string,{siteId,remoteKey}:PeerSiteLink) {
    return this.links.upsert(actor,issueKey,async ({client},issue)=>{
      // Resolve the destination only after the core issue/link write checks and under the same transaction.
      await this.access.requireProject(actor,viewPeerSites,issue.projectId,client,undefined,'read');
      const {site,oauthPeerId}=await this.read(client,issue.projectId,siteId);
      const remote=linksFor(site.provider).remoteLink;
      if (!site.available || !remote) throw missing();
      if (oauthPeerId) await this.peer(client,oauthPeerId);
      const url=remote.url(site.baseUrl,remoteKey);
      const globalId='peer-site:'+createHash('sha256').update(url).digest('hex');
      // The link exposes the key supplied by the editor. The remote site's own authentication gates its details.
      const title=remoteKey.length<=255?remoteKey:remoteKey.slice(0,113)+'…'+remoteKey.slice(-141);
      return parse(issueRemoteLinkInputSchema,{
        globalId,application:{name:site.name,type:remote.application},
        object:{url,title},
      });
    });
  }
}
