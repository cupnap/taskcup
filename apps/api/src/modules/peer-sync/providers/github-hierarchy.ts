import {z} from 'zod';
import type {SourceType} from '../project-environment';
import {SourceFailure} from '../project-source';
import type {GitHubClient} from './github-http';
import {issueNumber,isPullRequest,type GitHubIssue} from './github-shapes';
import {read} from './source-http';

// GitHub nests sub-issues up to eight levels. Taskcup keeps epic, standard and subtask levels,
// so deeper sub-issues attach to their nearest ancestor on the standard level.
const maxDepth=8;
export const epicType={id:'epic',name:'Epic',level:'epic'} satisfies SourceType;
export const subIssueType={id:'sub-issue',name:'Sub-issue',level:'subtask'} satisfies SourceType;
export const plainIssueType={id:'issue',name:'Issue',level:'standard'} satisfies SourceType;
export const issueTypeId=(id:number)=>'type-'+id;

type Node={parent:number|null;children:number};
const ancestorShape=z.object({number:issueNumber,parent_issue_url:z.string().url().nullish(),
  sub_issues_summary:z.object({total:z.number().int().nonnegative()}).optional()});

export function parentNumber(url:string|null|undefined,repositoryPath:string) {
  if (!url) return null;
  let parsed:URL;
  try {parsed=new URL(url);} catch {return null;}
  const match=/^(.*\/repos\/[^/]+\/[^/]+)\/issues\/([1-9]\d{0,9})$/u.exec(decodeURIComponent(parsed.pathname));
  if (!match || !match[1]!.toLowerCase().endsWith(decodeURIComponent(repositoryPath).toLowerCase())) return null;
  return Number(match[2]);
}

export class GitHubHierarchy {
  private readonly nodes=new Map<number,Node>();
  constructor(private readonly client:GitHubClient,private readonly repositoryPath:string) {}

  remember(issue:Pick<GitHubIssue,'number'|'parent_issue_url'|'sub_issues_summary'>) {
    this.nodes.set(issue.number,{parent:parentNumber(issue.parent_issue_url,this.repositoryPath),children:issue.sub_issues_summary?.total??0});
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

  private async chain(number:number) {
    const chain=[number];
    let current=await this.node(number);
    while (current.parent!==null) {
      if (chain.includes(current.parent) || chain.length>maxDepth) throw new SourceFailure('invalid-response');
      chain.push(current.parent);
      current=await this.node(current.parent);
    }
    return chain.reverse();
  }

  // Returns the Taskcup level and the parent number on the level above it.
  async place(number:number):Promise<{level:'epic'|'standard'|'subtask';parent:number|null}> {
    const chain=await this.chain(number);
    const depth=chain.length-1;
    if (depth===0) return {level:(await this.node(number)).children>0?'epic':'standard',parent:null};
    if (depth===1) return {level:'standard',parent:chain[0]!};
    return {level:'subtask',parent:chain[1]!};
  }
}
