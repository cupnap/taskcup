import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {once} from 'node:events';
import type {TestContext} from 'node:test';
import type {AddressInfo} from 'node:net';

export const project={id:'10000',key:'SHOP',name:'Warehouse'};
export const person={accountId:'712020:archived',displayName:'Former warehouse planner',active:false};
export const created='2025-01-17T11:24:31.123+0000';
export const served='Sat, 18 Jan 2025 15:30:45 GMT';
const doc={version:1,type:'doc',content:[]};
export const upload={id:'10021',filename:'waybill.txt',mimeType:'text/plain',created,size:5,author:person};
const fields={project,summary:'Пересчитать запас',description:doc,created,updated:created,creator:person,reporter:null,assignee:null,
  security:null,issuetype:{id:'10001',name:'Task'},status:{id:'1',name:'Open'},priority:null,labels:['stock'],
  parent:null,comment:{total:2,comments:[]},worklog:{total:1,worklogs:[]},attachment:[upload],issuelinks:[]};
export const taskType={...fields.issuetype,untranslatedName:'Task',hierarchyLevel:0,subtask:false};
export const publicFile={...upload,id:'10034'};
export const publicIssue={id:'10017',key:'SHOP-17',fields:{...fields,attachment:[publicFile],comment:{total:0,comments:[]}}};
export const issue={id:'10015',key:'SHOP-15',fields};
const restricted={id:'10016',key:'SHOP-16',fields:{project,security:{id:'17'},summary:'Restricted title'}};
export const comments=[{id:'10019',author:{...person,emailAddress:''},created,updated:created,body:doc},
  {id:'10020',author:person,created,updated:created,body:doc,visibility:{type:'role',value:'Service agents',identifier:'10110'}}];
export const worklog={id:'10002',author:person,created,started:created,updated:created,timeSpentSeconds:90,comment:doc};

export async function localSourceServer(t:TestContext,serve:(req:IncomingMessage,res:ServerResponse)=>void) {
  const server=createServer(serve);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
}

export async function jiraProjectFixture(t:TestContext,extra?:(path:string)=>unknown) {
  const state={status:200,cut:false,restrictAfterDownload:false,sealed:false,cdnHeaders:[] as (string|undefined)[],queries:[] as URLSearchParams[],omitSecurity:false};
  const cdn=await localSourceServer(t,(req,res)=>{
    state.cdnHeaders.push(req.headers.authorization);
    if (state.restrictAfterDownload) state.sealed=true;
    res.writeHead(200,{'content-length':5}).write('cargo'.slice(0,2));
    if (state.cut) setImmediate(()=>res.destroy());
    else res.end('rgo');
  });
  const base=await localSourceServer(t,(req,res)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    res.setHeader('Date',served);
    if (state.status!==200) {res.writeHead(state.status,{'Retry-After':'17'}).end();return;}
    const path=url.pathname.slice('/rest/api/3'.length);
    const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
    const additional=extra?.(url.pathname);
    if (additional!==undefined) return json(additional);
    if (path==='/issuetype/project' && url.searchParams.get('projectId')===project.id) return json([taskType]);
    if (path==='/project/10000/statuses') return json([{id:'10001',name:'Task',subtask:false,statuses:[{id:'1',name:'Open',statusCategory:{key:'new'}}]}]);
    if (['/project/10000/version','/project/10000/component','/field/search'].includes(path) || url.pathname==='/rest/agile/1.0/board')
      return json({startAt:0,isLast:true,values:[]});
    if (path==='/project/search') json({startAt:0,maxResults:50,total:1,isLast:true,values:[project]});
    else if (path==='/search/jql') {
      state.queries.push(url.searchParams);
      if (url.searchParams.get('nextPageToken')==='next/1') json({isLast:true,issues:[restricted]});
      else json({isLast:false,nextPageToken:'next/1',issues:[state.omitSecurity?{...issue,fields:{...fields,security:undefined}}:issue]});
    } else if (path==='/issue/'+publicIssue.id) json(state.sealed?{...publicIssue,fields:{...publicIssue.fields,comment:{total:1}}}:publicIssue);
    else if (path==='/issue/'+publicIssue.id+'/comment') json({startAt:0,maxResults:50,total:state.sealed?1:0,comments:state.sealed?[comments[1]]:[]});
    else if (path==='/issue/'+issue.id) json(issue);
    else if (path==='/issue/'+issue.id+'/comment') json({startAt:0,maxResults:50,total:2,comments});
    else if (path==='/issue/'+issue.id+'/worklog') json({startAt:0,maxResults:50,total:1,worklogs:[worklog]});
    else if (comments.some(row=>path==='/issue/'+issue.id+'/comment/'+row.id)) json(comments.find(row=>path.endsWith('/'+row.id)));
    else if (path==='/issue/'+issue.id+'/worklog/'+worklog.id) json(worklog);
    else if (path==='/serverInfo') json({serverTime:new Date(served).toISOString()});
    else if (path==='/attachment/content/'+upload.id || path==='/attachment/content/'+publicFile.id) res.writeHead(303,{location:cdn+'/blob'}).end();
    else res.writeHead(404).end();
  });
  return {state,base};
}
