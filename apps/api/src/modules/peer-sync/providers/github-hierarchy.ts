import {z} from 'zod';
import type {SourceType} from '../project-environment';
import {SourceFailure,type SourceIssueIdentity} from '../project-source';
import type {GitHubClient} from './github-http';
import {issueNumber,isPullRequest,type GitHubIssue} from './github-shapes';
import {read} from './source-http';

// GitHub nests sub-issues several levels deep. Taskcup keeps epic, standard and subtask levels,
// so deeper sub-issues attach to their nearest ancestor on the standard level.
export const epicType={id:'epic',name:'Epic',level:'epic'} satisfies SourceType;
export const subIssueType={id:'sub-issue',name:'Sub-issue',level:'subtask'} satisfies SourceType;
export const plainIssueType={id:'issue',name:'Issue',level:'standard'} satisfies SourceType;
export const issueTypeId=(id:number)=>'type-'+id;

type Node={parent:number|null;outside:SourceIssueIdentity|null;children:number};
const ancestorShape=z.object({number:issueNumber,parent_issue_url:z.string().url().nullish(),
  sub_issues_summary:z.object({total:z.number().int().nonnegative()}).optional()});

// A parent in another repository is known by its reference, as GitHub writes it: owner/repository#7.
function parentOf(url:string|null|undefined,repositoryPath:string):Pick<Node,'parent'|'outside'> {
  const none={parent:null,outside:null};
  if (!url) return none;
  let parsed:URL;
  try {parsed=new URL(url);} catch {return none;}
  const match=/\/repos\/([^/]+\/[^/]+)\/issues\/([1-9]\d{0,9})$/u.exec(decodeURIComponent(parsed.pathname));
  if (!match) return none;
  const [,repository,number]=match as unknown as [string,string,string];
  if (decodeURIComponent(repositoryPath).toLowerCase()==='/repos/'+repository.toLowerCase()) return {parent:Number(number),outside:null};
  const key=repository+'#'+number;
  return {parent:null,outside:{id:key,key}};
}

export type GitHubPlace={level:'epic'|'standard'|'subtask';parent:number|null;outside?:SourceIssueIdentity;
  // The parents lead back to the issue, which stands on its own. The direct one is kept as a link.
  loop?:{parent:number}};

export class GitHubHierarchy {
  private readonly nodes=new Map<number,Node>();
  constructor(private readonly client:GitHubClient,private readonly repositoryPath:string) {}

  remember(issue:Pick<GitHubIssue,'number'|'parent_issue_url'|'sub_issues_summary'>) {
    this.nodes.set(issue.number,{...parentOf(issue.parent_issue_url,this.repositoryPath),children:issue.sub_issues_summary?.total??0});
  }

  private async node(number:number) {
    const known=this.nodes.get(number);
    if (known) return known;
    const raw=(await this.client.get(this.repositoryPath+'/issues/'+number)).body;
    if (isPullRequest(raw)) throw new SourceFailure('invalid-response');
    const row=read(ancestorShape,raw);
    if (row.number!==number) throw new SourceFailure('invalid-response');
    this.remember(row);
    return this.nodes.get(number)!;
  }

  // From the issue up to the top. Parents that form a loop end at the first one met twice, which then is the top.
  private async chain(number:number) {
    const chain=[number];
    let current=await this.node(number);
    while (current.parent!==null) {
      const met=chain.indexOf(current.parent);
      if (met>=0) return chain.slice(0,met+1).reverse();
      chain.push(current.parent);
      current=await this.node(current.parent);
    }
    return chain.reverse();
  }

  // Returns the Taskcup level and the parent number on the level above it.
  async place(number:number):Promise<GitHubPlace> {
    const chain=await this.chain(number);
    const depth=chain.length-1;
    if (depth===0) {
      const {parent,outside,children}=await this.node(number);
      return {level:children>0?'epic':'standard',parent:null,...outside&&{outside},...parent!==null&&{loop:{parent}}};
    }
    if (depth===1) return {level:'standard',parent:chain[0]!};
    return {level:'subtask',parent:chain[1]!};
  }
}
