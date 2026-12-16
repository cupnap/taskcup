import {writeRecords} from './project-records';
import {rejectedRecord,reportProblems} from './project-reports';
import {Inject,Injectable} from '@nestjs/common';
import {issueRemoteLinkInputSchema,type Actor} from '@taskcup/shared';
import {ApiError,type Transaction} from '../../core';
import {RemoteLinks} from '../issue-extras';
import {IssueLinks} from '../issues';
import type {ProjectDestination} from './project-batch';
import type {SourceIssue,SourceIssueIdentity} from './project-source';

function relatedProject(owner:string,candidate:string) {
  return `${candidate}.site_id=${owner}.site_id OR (${candidate}.source_site_id IS NOT NULL AND (
    ${candidate}.source_site_id=${owner}.source_site_id OR
    ${candidate}.source_resource_id IS NOT NULL AND ${candidate}.source_resource_id=${owner}.source_resource_id OR
    ${candidate}.source_resource_id IS NULL AND ${owner}.source_resource_id IS NULL AND EXISTS(
      SELECT FROM peer_sites a JOIN peer_sites b ON a.provider=b.provider AND a.base_url=b.base_url
      WHERE a.id=${owner}.site_id AND b.id=${candidate}.site_id)))`;
}

function endpoint(issue:string,owner:string) {
  return `SELECT p.key||'-'||i.number AS key
    FROM peer_project_passes candidate
    CROSS JOIN LATERAL (SELECT b.issue_id FROM peer_sync_bindings b
      WHERE b.site_id=candidate.site_id AND b.remote_id=${issue} AND b.state='synced' LIMIT 1) b
    JOIN peer_sites s ON s.id=candidate.site_id JOIN projects p ON p.id=s.project_id
    CROSS JOIN LATERAL (SELECT i.number,i.project_id,i.deleted_at,i.archived_at,i.security_level_id
      FROM issues i WHERE i.id=b.issue_id LIMIT 1) i
    WHERE i.project_id=p.id AND i.deleted_at IS NULL AND i.archived_at IS NULL
      AND i.security_level_id IS NULL AND NOT p.archived
      AND (${relatedProject(owner,'candidate')})
    ORDER BY (candidate.site_id=${owner}.site_id) DESC,candidate.site_id LIMIT 1`;
}

type PendingLink={siteId:string;source:string;target:string;fromKey:string|null;toKey:string|null;kind:string;withdrawing:boolean;link:string|null};

type Available=Extract<SourceIssue,{availability:'available'}>;
export async function stageProjectRelations(tx:Transaction,target:Pick<ProjectDestination,'siteId'>,issues:Available[]) {
  const edges=issues.flatMap(issue=>issue.links.map(link=>({from:link.inward?link.other.id:issue.id,to:link.inward?issue.id:link.other.id,
    type:link.type.name,owner:issue.id})));
  const saved=issues.map(issue=>issue.id);
  if (!saved.length) return;
  await tx.client.query(`UPDATE peer_project_waiting_children SET ready=true WHERE site_id=$1 AND parent_id=ANY($2) AND NOT ready`,
    [target.siteId,saved]);
  const paired=(id:string)=>`EXISTS(${endpoint(id,'owner')})`;
  await tx.client.query(`UPDATE peer_project_links e SET ready=true
    FROM peer_project_passes owner,peer_project_passes arrived
    WHERE e.site_id=owner.site_id AND arrived.site_id=$1 AND (${relatedProject('owner','arrived')})
      AND NOT e.ready AND NOT e.applied AND
      ((e.remote_from=ANY($2) AND ${paired('e.remote_to')}) OR (e.remote_to=ANY($2) AND ${paired('e.remote_from')}))`,[target.siteId,saved]);
  const source=JSON.stringify(edges);
  await tx.client.query(`WITH current AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($3::jsonb) AS e("from" text,"to" text,type text))
    UPDATE peer_project_links l SET withdrawing=true,ready=true WHERE site_id=$1 AND reported_by=ANY($2) AND NOT withdrawing
    AND NOT EXISTS(SELECT FROM current WHERE ("from","to",type)=(l.remote_from,l.remote_to,l.link_type))`,[target.siteId,saved,source]);
  if (!edges.length) return;
  await tx.client.query(`INSERT INTO peer_project_links(site_id,remote_from,remote_to,link_type,reported_by,ready)
    SELECT DISTINCT ON ("from","to",type) $1,"from","to",type,e.owner,${paired('e."from"')} AND ${paired('e."to"')} FROM jsonb_to_recordset($2::jsonb) e("from" text,"to" text,type text,owner text)
    JOIN peer_project_passes owner ON owner.site_id=$1 ORDER BY "from","to",type,e.owner ON CONFLICT(site_id,remote_from,remote_to,link_type) DO UPDATE
    SET withdrawing=false,ready=NOT peer_project_links.applied WHERE peer_project_links.withdrawing`,[target.siteId,source]);
  await tx.client.query(`INSERT INTO peer_project_reports(site_id,remote_id,reason)
    SELECT site_id,reported_by,'conflict' FROM peer_project_links WHERE site_id=$1 AND reported_by=ANY($2)
    AND owned AND local_link IS NULL AND NOT withdrawing ON CONFLICT DO NOTHING`,[target.siteId,saved]);
}

@Injectable()
export class ProjectRelations {
  constructor(@Inject(IssueLinks) private readonly links:IssueLinks,@Inject(RemoteLinks) private readonly remote:RemoteLinks) {}

  async externalParents(tx:Transaction,actor:Actor,target:ProjectDestination,
    saved:{issueId:string;issue:SourceIssueIdentity;fresh:boolean;externalParent?:string}[]) {
    const candidates=saved.filter(row=>row.externalParent || !row.fresh);
    if (!candidates.length) return;
    // One import-owned link per local issue. Reparenting must never remove a manually added link to the same URL.
    const globalId='peer-project-parent:'+target.siteId;
    const {rows}=await tx.client.query<{id:string;key:string;base:string;link:string|null}>(`
      SELECT i.id,p.key||'-'||i.number AS key,s.base_url AS base,l.id AS link FROM issues i
      JOIN projects p ON p.id=i.project_id JOIN peer_sites s ON s.id=$1 AND s.project_id=p.id
      LEFT JOIN issue_remote_links l ON l.issue_id=i.id AND l.global_id=$3 WHERE i.id=ANY($2)`,
    [target.siteId,candidates.map(row=>row.issueId),globalId]);
    const local=new Map(rows.map(row=>[row.id,row]));
    const changed=candidates.filter(row=>row.externalParent || local.get(row.issueId)?.link);
    await writeRecords(tx,changed,async group=>{
      for (const {issueId,externalParent} of group) {
        const {key,base,link}=local.get(issueId)!;
        if (externalParent) {
          const title=externalParent.length<=255?externalParent:externalParent.slice(0,113)+'…'+externalParent.slice(-141);
          await this.remote.upsert(actor,key,issueRemoteLinkInputSchema.parse({globalId,relationship:'Parent',
            object:{title,url:new URL('/browse/'+encodeURIComponent(externalParent),base).href}}));
        } else if (link) await this.remote.remove(actor,key,{id:link});
      }
      return group.length;
    },({issue},error)=>reportProblems(tx,target.siteId,[
      {...rejectedRecord(issue.id,error,JSON.stringify([issue.id,'link','parent'])),issueId:issue.id,issueKey:issue.key},
    ]));
  }

  async readyChildren(tx:Transaction,target:ProjectDestination,limit=50) {
    const {rows}=await tx.client.query<SourceIssueIdentity>(`SELECT w.remote_id AS id,w.issue->>'key' AS key FROM peer_project_waiting_children w
      WHERE w.site_id=$1 AND w.ready ORDER BY w.remote_id LIMIT $2`,[target.siteId,limit]);
    return rows;
  }

  async materialize(tx:Transaction,actor:Actor,target:Pick<ProjectDestination,'siteId'>,ownSiteOnly=false) {
    const {rows}=await tx.client.query<PendingLink>(`
      WITH owners AS MATERIALIZED (
        SELECT owner.site_id FROM peer_project_passes current JOIN peer_project_passes owner ON (${relatedProject('owner','current')})
        WHERE current.site_id=$1 AND (owner.site_id=$1 OR (NOT $2 AND owner.state='running'))
        ORDER BY owner.site_id FOR SHARE OF owner SKIP LOCKED
      ), ready_edges AS MATERIALIZED (
        SELECT e.* FROM owners CROSS JOIN LATERAL (
          SELECT e.* FROM peer_project_links e WHERE e.site_id=owners.site_id AND e.ready
          ORDER BY remote_from,remote_to,link_type LIMIT 50 FOR UPDATE OF e SKIP LOCKED
        ) e ORDER BY (e.site_id=$1) DESC,e.site_id,remote_from,remote_to,link_type LIMIT 50
      )
      SELECT e.site_id AS "siteId",e.remote_from AS source,e.remote_to AS target,a.key AS "fromKey",b.key AS "toKey",
        e.link_type AS kind,e.withdrawing,e.local_link AS link
      FROM ready_edges e JOIN peer_project_passes owner ON owner.site_id=e.site_id
      LEFT JOIN LATERAL (${endpoint('e.remote_from','owner')}) a ON true
      LEFT JOIN LATERAL (${endpoint('e.remote_to','owner')}) b ON true`,[target.siteId,ownSiteOnly]);
    return writeRecords(tx,rows,group=>this.applyLinks(tx,actor,group),async(edge,error)=>{
      await reportProblems(tx,edge.siteId,[
        {...rejectedRecord(edge.source,error,JSON.stringify([edge.source,'link',edge.target])),issueId:edge.source},
      ]);
      await tx.client.query(`UPDATE peer_project_links SET ready=false
        WHERE site_id=$1 AND remote_from=$2 AND remote_to=$3 AND link_type=$4`,[edge.siteId,edge.source,edge.target,edge.kind]);
    });
  }

  private async applyLinks(tx:Transaction,actor:Actor,rows:PendingLink[]) {
    let changed=0;
    for (const edge of rows) {
      const identity=[edge.siteId,edge.source,edge.target,edge.kind];
      if (edge.withdrawing) {
        if (edge.link && (edge.fromKey || edge.toKey)) {
          await this.links.remove(actor,(edge.fromKey??edge.toKey)!,edge.link);
          changed++;
        } else if (edge.link) {
          await reportProblems(tx,edge.siteId,[{id:edge.source,reason:'conflict'}]);
          await tx.client.query('UPDATE peer_project_links SET ready=false WHERE site_id=$1 AND remote_from=$2 AND remote_to=$3 AND link_type=$4',identity);
          continue;
        }
        await tx.client.query('DELETE FROM peer_project_links WHERE site_id=$1 AND remote_from=$2 AND remote_to=$3 AND link_type=$4',identity);
        continue;
      }
      if (!edge.fromKey || !edge.toKey) {
        await tx.client.query('UPDATE peer_project_links SET ready=false WHERE site_id=$1 AND remote_from=$2 AND remote_to=$3 AND link_type=$4',
          identity);
        continue;
      }
      let type;
      try {type=await this.links.restType(tx,{name:edge.kind},false);}
      catch (error) {
        if (!(error instanceof ApiError) || error.getStatus()!==404) throw error;
        await reportProblems(tx,edge.siteId,[{id:edge.source,reason:'unsupported-link'}]);
      }
      let localId:string|null=null;
      if (type) try {
        localId=(await this.links.create(actor,edge.fromKey,{type,targetKey:edge.toKey})).id;
        changed++;
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if ([403,404].includes(error.getStatus())) type=undefined;
        else if (error.getStatus()!==409 || (error.getResponse() as {error:{code:string}}).error.code!=='CONFLICT') throw error;
      }
      await tx.client.query(`UPDATE peer_project_links SET applied=$6,ready=false,local_link=$5,owned=$5::uuid IS NOT NULL
        WHERE site_id=$1 AND remote_from=$2 AND remote_to=$3 AND link_type=$4`,[...identity,localId,Boolean(type)]);
    }
    return changed;
  }
}
