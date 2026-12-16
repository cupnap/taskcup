import assert from 'node:assert/strict';
import {test} from 'node:test';
import {previewProject} from '../src/modules/peer-sync/project-preview';
import {jiraEnvironment} from '../src/modules/peer-sync/providers/jira-project-environment';
import {jiraHistory} from '../src/modules/peer-sync/providers/jira-project-history';
import {searchIssues} from '../src/modules/peer-sync/providers/jira-project-issues';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import type {ProjectSource} from '../src/modules/peer-sync/project-source';
import {issue,project} from './fixtures/project-source-jira';
import {PassSource} from './fixtures/project-sync-pass';

for (const size of [1000,20_000]) test('https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/ bulk request count for '+size+' issues',async t=>{
  const calls=new Map<string,number>();
  const note=(path:string)=>calls.set(path,(calls.get(path)??0)+1);
  const fields={...issue.fields,worklog:{total:0},comment:{total:0},attachment:[],...Object.fromEntries(Array.from({length:10},(_,i)=>['customfield_'+i,i]))};
  const item=(n:number)=>({id:String(n),key:'SHOP-'+n,fields});
  const reply=(value:unknown)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(value))});
  const transport={site:{baseUrl:'https://warehouse.example'},readPage:async(path:string)=>{
    const url=new URL(path,'https://warehouse.example'),endpoint=url.pathname;
    note(endpoint);
    if (endpoint==='/serverInfo') return reply({serverTime:'2025-01-20T11:00:00Z'});
    if (path==='/issuetype/project?projectId=10000') return reply([]);
    if (endpoint==='/project/10000/statuses') return reply([]);
    if (endpoint==='/field/search') return reply({startAt:0,isLast:true,values:Array.from({length:10},(_,i)=>({
      id:'customfield_'+i,name:'Measurement '+i,schema:{type:'number',custom:'com.atlassian.jira.plugin.system.customfieldtypes:float'}}))});
    if (endpoint.endsWith('/component')||endpoint.endsWith('/version')) return reply({startAt:0,isLast:true,values:[]});
    assert.equal(endpoint,'/search/jql');
    const start=Number(url.searchParams.get('nextPageToken')??0),limit=Math.min(100,Number(url.searchParams.get('maxResults')));
    const issues=Array.from({length:Math.min(limit,size-start)},(_,i)=>item(start+i+1));
    return reply({issues,isLast:start+limit>=size,...start+limit<size&&{nextPageToken:String(start+limit)}});
  },readAgilePage:async()=>{note('/board');return reply({startAt:0,isLast:true,values:[]});},
  readPostPage:async(path:string,body:{issueIdsOrKeys:string[]})=>{
    note(path);
    if (path==='/issue/bulkfetch') return reply({issues:body.issueIdsOrKeys.map(id=>item(Number(id))),issueErrors:[]});
    assert.equal(path,'/changelog/bulkfetch');
    return reply({issueChangeLogs:body.issueIdsOrKeys.map(issueId=>({issueId,changeHistories:Array.from({length:10},(_,i)=>({
      id:issueId+'-'+i,created:1492070429,author:null,items:[{fieldId:'summary',fromString:'Old',toString:'New'}]}))}))});
  }} as unknown as PeerTransport;
  const source:ProjectSource=Object.assign(new PassSource(0),{capabilities:{changes:'cursor' as const,writeBack:false,webhooks:false,issueParticipants:true},
    environment:jiraEnvironment.bind(null,transport),history:jiraHistory.bind(null,transport),
    issues:(...args:Parameters<ProjectSource['issues']>)=>searchIssues(transport,...args,false)});
  const result=await previewProject(source,project,[],false);
  assert.equal(result.counts.issues,size);
  assert.equal(result.counts.fields,10);
  assert.equal(result.counts.history,size*10);
  const total=[...calls.values()].reduce((a,b)=>a+b,0);
  assert.equal(total,7+3*Math.ceil(size/100));
  t.diagnostic(size+' issues, '+total+' requests: '+JSON.stringify(Object.fromEntries(calls)));
});
