import {asanaTaskUrl} from './asana-http';

type Url=string|null;
type SourceLinks={
  remoteLink?:{application:string;url:(base:string,key:string)=>string};
  issueByKey?:(base:string,key:string)=>Url;
  issueById?:(base:string,id:string)=>Url;
  attachment?:(base:string,id:string)=>Url;
};

const jiraKey=/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/u;
const jiraId=/^[1-9][0-9]{0,18}$/u;
const redmineId=/^[1-9]\d{0,9}$/u;
const under=(base:string,path:string)=>new URL(path,base.replace(/\/?$/u,'/')).href;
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
  linear:{issueByKey:(base,key)=>base+'/issue/'+encodeURIComponent(key)},
  youtrack:{issueByKey:(base,key)=>jiraKey.test(key)?under(base,'issue/'+key):null},
  redmine:{
    issueById:(base,id)=>redmineId.test(id)?under(base,'issues/'+id):null,
    attachment:(base,id)=>redmineId.test(id)?under(base,'attachments/'+id):null,
  },
  asana:{issueById:(base,id)=>asanaTaskUrl(base,id)},
} satisfies Record<string,SourceLinks>));

export function linksFor(provider:string):SourceLinks {
  return sourceLinks.get(provider)??{};
}

export function attachmentSource(provider:string,base:string,id:string) {
  const sourceUrl=linksFor(provider).attachment?.(base,id);
  return sourceUrl?{sourceUrl}:{};
}
