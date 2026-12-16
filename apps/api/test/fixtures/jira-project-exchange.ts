import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import {environmentResponse} from './project-source-environment';
import {issue,localSourceServer,project} from './project-source-jira';

const origin='https://warehouse.example';
export async function exchangeFixture(t:TestContext) {
  const tenant=randomUUID();
  const state={summary:'Count warehouse stock',updated:issue.fields.created,puts:[] as string[],resources:0,beforePut:async()=>{}};
  const sourceIssue=()=>({...issue,fields:{...issue.fields,summary:state.summary,updated:state.updated,comment:{total:0},
    attachment:[],worklog:{total:0},labels:[],description:null,duedate:null}});
  const base=await localSourceServer(t,(req,res)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
    if (url.pathname==='/oauth/token') {json({access_token:'read-grant',token_type:'bearer',expires_in:3600});return;}
    if (url.pathname==='/oauth/token/accessible-resources') {
      state.resources++;
      json([{id:tenant,url:origin,name:project.name,scopes:['read:jira-work']}]);
      return;
    }
    const tenantPrefix='/ex/jira/'+tenant;
    if (url.pathname.startsWith(tenantPrefix+'/rest/')) {
      const fixture=environmentResponse(url.pathname.slice(tenantPrefix.length),sourceIssue().fields);
      if (fixture!==undefined) {json(fixture);return;}
    }
    const prefix=tenantPrefix+'/rest/api/3/';
    if (!url.pathname.startsWith(prefix)) {res.writeHead(404).end();return;}
    const path=url.pathname.slice(prefix.length);
    if (path==='serverInfo') json({serverTime:new Date().toISOString()});
    else if (path==='project/search') json({startAt:0,maxResults:50,total:1,isLast:true,values:[project]});
    else if (path==='search/jql') json({isLast:true,issues:[sourceIssue()]});
    else if (path==='issue/'+issue.id && req.method==='PUT') {
      let body='';
      req.on('data',chunk=>{body+=String(chunk);});
      req.on('end',async()=>{
        await state.beforePut();
        const fields=(JSON.parse(body) as {fields:{summary?:string}}).fields;
        if (fields.summary!==undefined) state.summary=fields.summary;
        state.updated=new Date().toISOString();
        state.puts.push(req.headers.authorization??'');
        res.writeHead(204).end();
      });
    } else if (path==='issue/'+issue.id) json(sourceIssue());
    else if (path==='issue/'+issue.id+'/changelog') json({startAt:0,maxResults:50,total:0,values:[]});
    else res.writeHead(404).end();
  });
  return {tenant,origin,base,state};
}
