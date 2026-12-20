import {Inject,Injectable} from '@nestjs/common';
import {canonicalJson,issueRemoteLinkInputSchema,type Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {RemoteLinks} from '../issue-extras';
import type {ProjectDestination} from './project-batch';
import {writeRecords} from './project-records';
import {rejectedRecord,reportProblems} from './project-reports';
import type {SourceIssue,SourceIssueIdentity,SourceParent} from './project-source';
import {externalIssueUrl} from './providers/source-links';
import {fitLine} from './source-line';

export type ParentChange={issueId:string;issue:SourceIssueIdentity;fresh:boolean;externalParent?:SourceParent};
export type UnchangedIssue={issueId:string;issue:Extract<SourceIssue,{availability:'available'}>};
type Shown={title?:string;url?:string};
type Known={id:string;key:string;provider:string;base:string;link:string|null;version:number|null;object:Shown|null;
  receipt:{parent:string;link:string;version:number}|null};

const shortKey=(key:string)=>key.length<=255?key:key.slice(0,113)+'…'+key.slice(-141);
// Every earlier version titled the link with the key of the parent and gave it the address Jira would open.
const earlierObject=(base:string,key:string)=>({title:shortKey(key),url:new URL('/browse/'+encodeURIComponent(key),base).href});
const same=(left:unknown,right:unknown)=>canonicalJson(left)===canonicalJson(right);

const dead=({object,base,provider}:Known,parent:SourceParent)=>
  object!==null && same(object,earlierObject(base,parent.key)) && externalIssueUrl(provider,base,parent)!==object.url;

// Earlier versions left no receipt: their links are known by the title and the address they all had. During an upgrade such a
// version may also write over a link that has one.
function untouched(link:Known,parent:SourceParent|undefined) {
  const {object,receipt}=link;
  if (receipt) return receipt.link===link.link && receipt.version===link.version || Boolean(parent && dead(link,parent));
  return !link.link || Boolean(object?.title) && same(object,earlierObject(link.base,object!.title!));
}

// A link to a parent outside the transferred project, one per issue. A link edited or deleted in Taskcup belongs to its readers:
// the transfer no longer changes it.
@Injectable()
export class ProjectParentLinks {
  constructor(@Inject(RemoteLinks) private readonly remote:RemoteLinks) {}

  async write(tx:Transaction,actor:Actor,target:ProjectDestination,saved:ParentChange[],unchanged:UnchangedIssue[]) {
    const rows=saved.filter(row=>row.externalParent || !row.fresh);
    const outside=unchanged.filter(({issue})=>issue.parent);
    const known=await this.known(tx,target,[...rows,...outside].map(row=>row.issueId));
    const changes=rows.filter(row=>row.externalParent || known.get(row.issueId)?.link || known.get(row.issueId)?.receipt);
    await writeRecords(tx,[...changes,...outside.flatMap(row=>this.correction(known.get(row.issueId),row))],async group=>{
      for (const row of group) await this.save(tx,actor,target,row,known.get(row.issueId)!);
      return group.length;
    },({issue},error)=>reportProblems(tx,target.siteId,[
      {...rejectedRecord(issue.id,error,JSON.stringify([issue.id,'link','parent'])),issueId:issue.id,issueKey:issue.key},
    ]));
  }

  private async known(tx:Transaction,target:ProjectDestination,issueIds:string[]) {
    if (!issueIds.length) return new Map<string,Known>();
    const {rows}=await tx.client.query<Known>(`SELECT i.id,p.key||'-'||i.number AS key,s.provider,s.base_url AS base,l.id AS link,l.version,
        l.data->'object' AS object,CASE WHEN r.issue_id IS NOT NULL THEN jsonb_build_object('parent',r.parent_id,'link',r.link_id,'version',r.link_version) END AS receipt
      FROM issues i JOIN projects p ON p.id=i.project_id JOIN peer_sites s ON s.id=$1 AND s.project_id=p.id
      LEFT JOIN issue_remote_links l ON l.issue_id=i.id AND l.global_id=$3
      LEFT JOIN peer_project_parent_links r ON r.site_id=$1 AND r.issue_id=i.id WHERE i.id=ANY($2)`,[target.siteId,issueIds,this.globalId(target)]);
    return new Map(rows.map(row=>[row.id,row]));
  }

  private readonly globalId=(target:ProjectDestination)=>'peer-project-parent:'+target.siteId;

  // The issue itself did not change since an earlier version gave its parent an address nothing opens.
  private correction(link:Known|undefined,{issueId,issue}:UnchangedIssue):ParentChange[] {
    const parent=issue.parent!;
    return link && dead(link,parent)?[{issueId,issue,fresh:false,externalParent:parent}]:[];
  }

  private async save(tx:Transaction,actor:Actor,target:ProjectDestination,{issueId,issue,externalParent:parent}:ParentChange,link:Known) {
    if (!untouched(link,parent)) {
      if (parent && link.receipt && link.receipt.parent!==parent.id)
        await reportProblems(tx,target.siteId,[{id:JSON.stringify([issue.id,'link','parent']),reason:'conflict',issueId:issue.id,issueKey:issue.key}]);
      return;
    }
    const url=parent && externalIssueUrl(link.provider,link.base,parent);
    if (parent && url) return this.put(tx,actor,target,issueId,link.key,parent,url);
    if (link.link) await this.remote.remove(actor,link.key,{id:link.link});
    await tx.client.query('DELETE FROM peer_project_parent_links WHERE site_id=$1 AND issue_id=$2',[target.siteId,issueId]);
    if (parent) await reportProblems(tx,target.siteId,[{id:issue.id,reason:'external-parent',issueId:issue.id,issueKey:issue.key,
      values:[parent.key,...parent.title?[parent.title]:[]]}]);
  }

  private async put(tx:Transaction,actor:Actor,target:ProjectDestination,issueId:string,key:string,parent:SourceParent,url:string) {
    const title=parent.title && fitLine(parent.title,255) || shortKey(parent.key);
    const {link}=await this.remote.upsert(actor,key,issueRemoteLinkInputSchema.parse({globalId:this.globalId(target),relationship:'Parent',object:{title,url}}));
    await tx.client.query(`INSERT INTO peer_project_parent_links(site_id,issue_id,parent_id,link_id,link_version)
      SELECT $1,$2,$3,l.id,l.version FROM issue_remote_links l WHERE l.id=$4
      ON CONFLICT(site_id,issue_id) DO UPDATE SET parent_id=excluded.parent_id,link_id=excluded.link_id,link_version=excluded.link_version`,
    [target.siteId,issueId,parent.id,link.id]);
  }
}
