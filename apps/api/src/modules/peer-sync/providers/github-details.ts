import {z} from 'zod';
import {parseRecords} from '../project-records';
import type {SourceIssueIdentity,SourceItem,SourcePage,SourceProject} from '../project-source';
import {githubPageSize,pageNumber,type GitHubClient} from './github-http';
import {issueId} from './github-issues';
import {commentShape,person} from './github-shapes';
import {githubText} from './github-text';
import {read} from './source-http';

const commentId=z.string().regex(/^[1-9]\d{0,18}$/u);

function belongs(url:string,path:string,number:number) {
  try {return decodeURIComponent(new URL(url).pathname).toLowerCase().endsWith(decodeURIComponent(path+'/issues/'+number).toLowerCase());}
  catch {return false;}
}

// GitHub has no worklogs or issue attachments: files are links inside Markdown and stay in the text.
export async function githubDetails(client:GitHubClient,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  cursor:string|null):Promise<SourcePage<SourceItem>> {
  if (kind!=='comment') return {items:[],next:null};
  const repo=await client.repository(project),number=issueId(issue.id);
  const page=pageNumber(cursor);
  const params=new URLSearchParams({per_page:String(githubPageSize),page:String(page)});
  const reply=await client.get(repo.path+'/issues/'+number+'/comments?'+params,cursor!==null);
  const rows=read(z.array(z.unknown()).max(githubPageSize),reply.body);
  const parsed=parseRecords<SourceItem>(rows,raw=>{
    const comment=read(commentShape,raw);
    if (!belongs(comment.issue_url,repo.path,number)) throw new Error('Comment of another issue');
    return {kind:'comment',id:String(comment.id),created:comment.created_at,updated:comment.updated_at,
      author:comment.user?person(comment.user):null,restricted:false,body:githubText(comment.body)};
  });
  return {...parsed,next:reply.next && rows.length?String(page+1):null};
}

export async function githubHiddenComments(client:GitHubClient,project:SourceProject,issue:SourceIssueIdentity,kind:'comment'|'worklog',ids:string[]) {
  if (kind!=='comment') return new Set(ids);
  const repo=await client.repository(project),number=issueId(issue.id);
  const hidden=new Set<string>();
  for (const id of ids) {
    if (!commentId.safeParse(id).success) {hidden.add(id);continue;}
    const reply=await client.find(repo.path+'/issues/comments/'+id);
    if (!reply || !belongs(read(commentShape,reply.body).issue_url,repo.path,number)) hidden.add(id);
  }
  if (hidden.size) await client.get(repo.path+'/issues/'+number);
  return hidden;
}
