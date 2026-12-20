import {Inject,Injectable} from '@nestjs/common';
import {issueRemoteLinkInputSchema,type Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {RemoteLinks} from '../issue-extras';
import {fingerprint} from './field-merge';
import type {Detail} from './project-detail-reading';
import {writeRecords} from './project-records';
import {rejectedRecord} from './project-reports';
import type {RecordProblem,SourcePage,SourceWebLink} from './project-source';
import {fitLine} from './source-line';
import {addressOnly,carriesSecret,withoutSecrets} from './source-url';

type Receipt={remote:string;link:string;version:number;hash:string;current:number|null};
type LinkPage=Pick<SourcePage<unknown>,'links'|'problems'|'next'>;

const receiptColumns=`w.remote_id AS remote,w.link_id AS link,w.link_version AS version,w.source_hash AS hash,l.version AS current
  FROM peer_project_web_links w LEFT JOIN issue_remote_links l ON l.id=w.link_id WHERE w.binding_id=$1`;

// Links the source attaches to an issue, such as a pull request or a file in cloud storage, as web links of the issue.
// A link edited or deleted in Taskcup belongs to its readers: the source no longer changes it, even if it drops the link and
// brings it back. A link that carries access is not stored.
@Injectable()
export class ProjectWebLinks {
  constructor(@Inject(RemoteLinks) private readonly remote:RemoteLinks) {}

  async write(tx:Transaction,actor:Actor,siteId:string,detail:Detail,page:LinkPage):Promise<{changed:number;problems:RecordProblem[]}> {
    if (detail.kind!=='attachment' || detail.withdrawing) return {changed:0,problems:[]};
    const offered=[...new Map((page.links??[]).map(link=>[link.id,link])).values()];
    const links=offered.filter(link=>!carriesSecret(link.url));
    const lost=new Map<string,RecordProblem>(offered.filter(link=>!links.includes(link))
      .map(({id,title,url})=>[id,{id,reason:'secret-link',values:[title,addressOnly(url)]}]));
    const {rows}=links.length?await tx.client.query<Receipt>(`SELECT ${receiptColumns} AND w.remote_id=ANY($2)`,
      [detail.binding,links.map(link=>link.id)]):{rows:[]};
    const receipts=new Map(rows.map(row=>[row.remote,row]));
    // A record that could not be read is still in the source, so its link stays.
    await tx.client.query('UPDATE peer_project_web_links SET reading_id=$2 WHERE binding_id=$1 AND remote_id=ANY($3)',
      [detail.binding,detail.reading,[...links,...page.problems??[]].map(row=>row.id)]);
    // Links the source dropped leave first: they count towards the limit of an issue.
    const removed=page.next===null?await this.withdraw(tx,actor,detail,lost):0;
    const saved=await writeRecords(tx,links,async group=>{
      let count=0;
      for (const link of group) {
        const receipt=receipts.get(link.id),hash=fingerprint(link);
        if (receipt && (receipt.current===null || receipt.hash===hash)) continue;
        if (receipt && receipt.current!==receipt.version) {lost.set(link.id,{id:link.id,reason:'conflict'});continue;}
        await this.save(tx,actor,siteId,detail,link,hash);
        count++;
      }
      return count;
    },async(link,error)=>{
      lost.set(link.id,{...rejectedRecord(link.id,error),reason:'link-attachment',values:[link.title,addressOnly(link.url)]});
    });
    return {changed:removed+saved,problems:[...lost.values()].map(problem=>({...problem,id:JSON.stringify([detail.id,detail.kind,problem.id])}))};
  }

  private async save(tx:Transaction,actor:Actor,siteId:string,detail:Detail,source:SourceWebLink,hash:string) {
    const title=fitLine(withoutSecrets(source.title),255)||fitLine(source.url,255);
    const summary=source.summary && fitLine(withoutSecrets(source.summary),2000);
    const {link}=await this.remote.upsert(actor,detail.localKey,issueRemoteLinkInputSchema.parse({
      globalId:'peer-project-link:'+siteId+':'+source.id,object:{title,url:source.url,...summary&&{summary}}}));
    await tx.client.query(`INSERT INTO peer_project_web_links(binding_id,remote_id,link_id,link_version,source_hash,reading_id)
      SELECT $1,$2,l.id,l.version,$4,$5 FROM issue_remote_links l WHERE l.id=$3
      ON CONFLICT(binding_id,remote_id) DO UPDATE SET link_id=excluded.link_id,link_version=excluded.link_version,source_hash=excluded.source_hash`,
    [detail.binding,source.id,link.id,hash,detail.reading]);
  }

  private async withdraw(tx:Transaction,actor:Actor,detail:Detail,lost:Map<string,RecordProblem>) {
    const {rows}=await tx.client.query<Receipt>(`SELECT ${receiptColumns} AND w.reading_id<>$2`,[detail.binding,detail.reading]);
    return writeRecords(tx,rows,async group=>{
      const untouched=group.filter(row=>row.current===row.version);
      for (const row of untouched) await this.remote.remove(actor,detail.localKey,{id:row.link},undefined,withoutSecrets);
      await tx.client.query('DELETE FROM peer_project_web_links WHERE binding_id=$1 AND remote_id=ANY($2)',[detail.binding,untouched.map(row=>row.remote)]);
      return untouched.length;
    },async({remote},error)=>{lost.set(remote,rejectedRecord(remote,error));});
  }
}
