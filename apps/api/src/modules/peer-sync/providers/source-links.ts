import type {SourceParent} from '../project-source';
import {carriesSecret} from '../source-url';
import {asanaTaskUrl} from './asana-http';
import {taskId} from './clickup-http';

type Url=string|null;
type SourceLinks={
  remoteLink?:{application:string;url:(base:string,key:string)=>string};
  issueByKey?:(base:string,key:string)=>Url;
  issueById?:(base:string,id:string)=>Url;
  attachment?:(base:string,id:string)=>Url;
  // An issue of another project or repository, where neither its id nor its key alone gives the address.
  externalIssue?:(base:string,issue:SourceParent)=>Url;
};

const jiraKey=/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/u;
const jiraId=/^[1-9][0-9]{0,18}$/u;
const redmineId=/^[1-9]\d{0,9}$/u;
const under=(base:string,path:string)=>new URL(path,base.replace(/\/?$/u,'/')).href;
// `owner/repository#7`, the way GitHub and GitLab refer to an issue of another repository.
const reference=/^([\w.-]+(?:\/[\w.-]+)+)#([1-9]\d{0,9})$/u;
const referenced=(base:string,key:string,path:string)=>{
  const [,repository,number]=reference.exec(key)??[];
  return repository?under(base,repository+path+number):null;
};
const githubWeb=(api:string)=>api.replace(/^https:\/\/api\.github\.com\/?$/u,'https://github.com').replace(/\/api\/v3\/?$/u,'');
const browse=(application:string)=>({application,url:(base:string,key:string)=>base+'/browse/'+encodeURIComponent(key)});

const sourceLinks=new Map<string,SourceLinks>(Object.entries({
  taskcup:{remoteLink:browse('com.taskcup.issues')},
  'jira-data-center':{remoteLink:browse('com.atlassian.jira')},
  'jira-cloud':{
    remoteLink:browse('com.atlassian.jira'),
    issueByKey:(base,key)=>jiraKey.test(key)?new URL('/browse/'+key,base).href:null,
    issueById:(base,id)=>jiraId.test(id)?new URL('/secure/ViewIssue.jspa?id='+id,base).href:null,
    attachment:(base,id)=>jiraId.test(id)?under(base,'rest/api/3/attachment/content/'+id):null,
  },
  github:{externalIssue:(base,{key})=>referenced(githubWeb(base),key,'/issues/')},
  gitlab:{externalIssue:(base,{key})=>referenced(base,key,'/-/issues/')},
  'azure-devops':{externalIssue:(base,{id})=>/^[1-9]\d{0,9}$/u.test(id)?under(base,'_workitems/edit/'+id):null},
  linear:{issueByKey:(base,key)=>base+'/issue/'+encodeURIComponent(key)},
  youtrack:{issueByKey:(base,key)=>jiraKey.test(key)?under(base,'issue/'+key):null},
  redmine:{
    issueById:(base,id)=>redmineId.test(id)?under(base,'issues/'+id):null,
    attachment:(base,id)=>redmineId.test(id)?under(base,'attachments/'+id):null,
  },
  asana:{issueById:(base,id)=>asanaTaskUrl(base,id)},
  // Tasks open in the web application, not on the address of the API.
  clickup:{issueById:(_base,id)=>taskId.safeParse(id).success?'https://app.clickup.com/t/'+id:null},
} satisfies Record<string,SourceLinks>));

export function linksFor(provider:string):SourceLinks {
  return sourceLinks.get(provider)??{};
}

// The address of an issue outside the transferred project, null when nothing known about it makes one that opens.
export function externalIssueUrl(provider:string,base:string,issue:SourceParent):Url {
  const {externalIssue,issueByKey,issueById,remoteLink}=linksFor(provider);
  if (issue.url && !carriesSecret(issue.url)) return issue.url;
  return externalIssue?.(base,issue)??issueByKey?.(base,issue.key)??issueById?.(base,issue.id)??remoteLink?.url(base,issue.key)??null;
}

export function attachmentSource(provider:string,base:string,id:string) {
  const sourceUrl=linksFor(provider).attachment?.(base,id);
  return sourceUrl?{sourceUrl}:{};
}
