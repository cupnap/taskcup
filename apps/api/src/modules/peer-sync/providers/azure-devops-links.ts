import {z} from 'zod';
import {fingerprint} from '../field-merge';
import type {SourceIssue,SourceLinkProblem,SourceWebLink} from '../project-source';
import type {WorkItem} from './azure-devops-records';

type Link=Extract<SourceIssue,{availability:'available'}>['links'][number];
type Relation=NonNullable<WorkItem['relations']>[number];

const workItemPath=/\/_apis\/wit\/workItems\/(\d{1,10})$/iu;
export function linkedWorkItem(url:string) {
  try {
    const id=Number(workItemPath.exec(new URL(url).pathname)?.[1]);
    return Number.isInteger(id) && id>0 && id<=2147483647?String(id):undefined;
  } catch {return;}
}

// https://learn.microsoft.com/en-us/azure/devops/boards/queries/link-type-reference: Forward names the far end of the link.
// "Duplicate" points at the copy, so the copy is the one that duplicates; "Successor" points at the work that waits.
const types=new Map<string,{name:string;swap?:true;symmetric?:true}>([['System.LinkTypes.Related',{name:'relates',symmetric:true}],
  ['System.LinkTypes.Duplicate',{name:'duplicates',swap:true}],['System.LinkTypes.Dependency',{name:'blocks'}]]);
const remoteWork='System.LinkTypes.Remote.';

export function workItemLinks(item:WorkItem):{type:Link['type'];inward:boolean;other:string}[] {
  return (item.relations??[]).flatMap(row=>{
    if (row.rel.startsWith('System.LinkTypes.Hierarchy-') || row.rel.startsWith(remoteWork)) return [];
    const other=linkedWorkItem(row.url);
    if (!other) return [];
    const id=row.rel.replace(/-(?:Forward|Reverse)$/u,''),type=types.get(id);
    // Both ends list a symmetric link: the lower id starts it, so the two records are one link.
    const inward=type?.symmetric?Number(other)<item.id:row.rel.endsWith('-Reverse')!==Boolean(type?.swap);
    return [{type:{id,name:type?.name??id.slice(id.lastIndexOf('.')+1)},inward,other}];
  });
}

// The artifact id of a pull request in git/pull-requests/get-pull-request: project, repository and number, split by an encoded slash.
const gitArtifact=/^vstfs:\/\/\/Git\/(Commit|PullRequestId)\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:%2F|\/)([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:%2F|\/)([0-9a-f]{40}|\d{1,10})$/iu;
const attributes=z.object({id:z.number().int().optional().catch(undefined),name:z.string().optional().catch(undefined),comment:z.string().optional().catch(undefined)});

// Addresses are built from identifiers inside the connected organization; nothing in the artifact can name another host.
function gitPage(url:string,base:string) {
  const [,kind,project,repository,id]=gitArtifact.exec(url)??[];
  if (!kind || !id || (kind.toLowerCase()==='commit')!==(id.length===40)) return;
  const repositoryPage=base+'/'+project+'/_git/'+repository;
  return id.length===40?{url:repositoryPage+'/commit/'+id,title:'Commit '+id.slice(0,8)}:{url:repositoryPage+'/pullrequest/'+id,title:'Pull Request '+id};
}

const artifactKind=(url:string)=>(/^vstfs:\/\/\/[a-z]+\/([a-z0-9_-]{1,64})\//iu.exec(url)?.[1]??'artifact').toLowerCase();

function webLink(row:Relation,base:string):SourceWebLink|undefined {
  const {id,name,comment}=attributes.parse(row.attributes??{}),note=comment?.trim();
  const identity=id===undefined?fingerprint(row.url):String(id);
  if (row.rel==='Hyperlink') return {id:identity,url:row.url,title:note||row.url};
  const page=gitPage(row.url,base);
  return page && {id:identity,url:page.url,title:page.title+(note?': '+note:''),...name && {summary:name}};
}

// Links of a work item besides other work items: pages to open, and the kinds of those without one.
export function azureWebLinks(item:WorkItem,base:string) {
  const links:SourceWebLink[]=[],lost=new Set<string>();
  for (const row of item.relations??[]) {
    if (row.rel.startsWith(remoteWork)) lost.add('remote-work-item');
    if (row.rel!=='Hyperlink' && row.rel!=='ArtifactLink') continue;
    const link=webLink(row,base);
    if (link) links.push(link);
    else lost.add(artifactKind(row.url));
  }
  const linkProblems:SourceLinkProblem[]=lost.size?[{reason:'web-link',warnings:[...lost]}]:[];
  return {links,...linkProblems.length>0 && {linkProblems}};
}
