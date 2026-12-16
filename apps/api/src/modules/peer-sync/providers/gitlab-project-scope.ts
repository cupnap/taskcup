import {SourceFailure,type SourcePage,type SourceProject} from '../project-source';
import {invalid,read} from './source-http';
import {gitlabProjectId,pageNumber,type GitLabClient} from './gitlab-project-http';
import {projectShape,userShape} from './gitlab-project-shapes';
import type {SourcePerson} from '../project-source';

export type GitLabProject={id:string;path:string;webUrl:string};

// A GitLab path supplies a stable readable key in the default site key format: a letter and up to nine letters or digits.
export function gitlabProjectKey(path:string) {
  const key=path.toUpperCase().replace(/[^A-Z0-9]+/gu,'');
  const lettered=/^[A-Z]/u.test(key) && key.length>1?key:'P'+key;
  return lettered.padEnd(2,'0').slice(0,10);
}

export function gitlabIssueKey(project:Pick<SourceProject,'key'>,iid:number|string) {
  return project.key+'-'+String(iid);
}

export function gitlabIid(project:Pick<SourceProject,'key'>,key:string) {
  const prefix=project.key+'-';
  const iid=key.startsWith(prefix)?key.slice(prefix.length):'';
  if (!/^[1-9]\d{0,9}$/u.test(iid) || Number(iid)>2147483647) throw new SourceFailure('unavailable');
  return Number(iid);
}

// The key of a linked issue in another project of the same instance follows that project's own path.
export function linkedIssueKey(webUrl:string,iid:number) {
  const path=/\/([^/]+)\/-\/(?:issues|work_items)\/\d+\/?$/u.exec(new URL(webUrl,'https://gitlab.invalid').pathname)?.[1];
  return path?gitlabProjectKey(decodeURIComponent(path))+'-'+String(iid):String(iid);
}

export function projectPath(id:string) {
  return '/projects/'+read(gitlabProjectId,id);
}

export async function listProjects(client:GitLabClient,cursor:string|null):Promise<SourcePage<SourceProject>> {
  const params=new URLSearchParams({membership:'true',simple:'true',order_by:'id',sort:'asc'});
  const page=await client.page('/projects',params,pageNumber(cursor));
  return {items:page.rows.map(raw=>{
    const project=read(projectShape,raw);
    return {id:String(project.id),key:gitlabProjectKey(project.path),name:project.name_with_namespace?.trim()||project.name};
  }),next:page.next===null?null:String(page.next)};
}

export function projectDirectory(client:GitLabClient) {
  const known=new Map<string,Promise<GitLabProject>>();
  return (project:Pick<SourceProject,'id'>)=>{
    let found=known.get(project.id);
    if (!found) {
      found=client.get(projectPath(project.id)).then(raw=>{
        const row=read(projectShape,raw);
        if (String(row.id)!==project.id) throw invalid();
        return {id:project.id,path:row.path_with_namespace,webUrl:row.web_url.replace(/\/+$/u,'')};
      });
      found.catch(()=>known.delete(project.id));
      known.set(project.id,found);
    }
    return found;
  };
}

// https://docs.gitlab.com/api/members/ — direct and inherited members of the project.
export async function projectMembers(client:GitLabClient,project:SourceProject,cursor:string|null):Promise<SourcePage<SourcePerson>> {
  const page=await client.page(projectPath(project.id)+'/members/all',new URLSearchParams(),pageNumber(cursor));
  return {items:page.rows.map(raw=>read(userShape,raw)),next:page.next===null?null:String(page.next)};
}
