import assert from 'node:assert/strict';
import {test} from 'node:test';
import {jiraHistory} from '../src/modules/peer-sync/providers/jira-project-history';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';

const docs='https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/';
const project={id:'10000',key:'EX',name:'Orders'},issues=[{id:'10002',key:'EX-1'},{id:'10003',key:'EX-2'}];
const author={accountId:'712020:archived',active:false,displayName:'Warehouse operator'};
const edit={field:'Résumé',fieldId:'summary',fieldtype:'jira',fromString:'Ancien',toString:'Nouveau'};
const changes={issueChangeLogs:issues.map(i=>({issueId:i.id,changeHistories:[{id:'10001',created:1492070429,author,
  items:[edit,{...edit,fieldId:'comment'},{...edit,fieldId:'customfield_10'}]}]})),nextPageToken:'UxAQBFRF'};
const visibility={issues:issues.map((i,n)=>({...i,fields:{project,security:n?{id:'3'}:null,summary:'changed',comment:{total:1}}})),issueErrors:[]};
test(docs+'#api-rest-api-3-changelog-bulkfetch-post pages visible fields and drops restricted issues and private comment edits',async()=>{
  const requests:{path:string;data:Record<string,unknown>}[]=[];
  const transport={readPostPage:async(path:string,data:Record<string,unknown>)=>{
    requests.push({path,data});
    const result=path==='/issue/bulkfetch'?visibility:data.nextPageToken?{issueChangeLogs:[]}:changes;
    return {status:200,headers:{},body:Buffer.from(JSON.stringify(result))};
  }} as unknown as PeerTransport;
  const env={fields:[{id:'customfield_10',name:'Hidden text',kind:'text' as const,global:false}]};
  const page=await jiraHistory(transport,project,issues,null,env);
  assert.deepEqual(page.items,[{id:'10001',issueId:'10002',created:new Date(1492070429000).toISOString(),
    author:{id:author.accountId,name:author.displayName,active:false},changes:[{field:'title',from:'Ancien',to:'Nouveau',fromId:null,toId:null}]}]);
  assert.equal(page.next,'UxAQBFRF');
  assert.equal((await jiraHistory(transport,project,issues,page.next,env)).next,null);
  assert.deepEqual(requests.filter(r=>r.path==='/changelog/bulkfetch').map(r=>r.data.nextPageToken),[undefined,'UxAQBFRF']);
  assert.equal(requests.filter(r=>r.path==='/issue/bulkfetch').length,2);
});
test(docs+'#api-rest-api-3-changelog-bulkfetch-post retains Retry-After and refuses a repeated cursor',async()=>{
  let limited=true;
  const transport={readPostPage:async()=>({headers:{'retry-after':'22'},status:limited?429:200,body:Buffer.from(JSON.stringify(changes))})} as unknown as PeerTransport;
  await assert.rejects(jiraHistory(transport,project,issues,null,{}),e=>e instanceof SourceFailure && e.retryAfterMs===22000);
  limited=false;
  await assert.rejects(jiraHistory(transport,project,issues,'UxAQBFRF',{}),e=>e instanceof SourceFailure && e.reason==='invalid-cursor');
});

test(docs+'#api-rest-api-3-changelog-bulkfetch-post skips unreadable plugin payloads before decoding their old values',async()=>{
  const unsupported={fieldId:'closed-app',from:{private:'unreadable'},to:[],toString:{private:'unreadable'}};
  const source={issueChangeLogs:[{issueId:'10002',changeHistories:[{id:'10002',created:1492070429,author:null,items:[unsupported,edit]}]}]};
  const transport={readPostPage:async(path:string)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(
    path==='/issue/bulkfetch'?visibility:source))})} as unknown as PeerTransport;
  const page=await jiraHistory(transport,project,issues,null,{});
  assert.deepEqual(page.items[0]?.changes,[{field:'title',from:'Ancien',to:'Nouveau',fromId:null,toId:null}]);
});

test('Jira history treats omitted change values as null and validates explicit values',async()=>{
  const changes={issueChangeLogs:[{issueId:'10002',changeHistories:[{id:'10082',created:1492070429,author:null,items:[
    {field:'assignee',fieldtype:'jira',fieldId:'assignee',from:'1234',fromString:'Warehouse operator',tmpFromAccountId:'1234'},
    {field:'duedate',fieldtype:'jira',fieldId:'duedate',to:'2026-01-01',toString:'2026-01-01'},
  ]},{id:'10083',created:1492070430,author:null,items:[{fieldId:'duedate',toString:42}]}]}]} as const;
  const visible={issues:[{...issues[0],fields:{project,security:null,assignee:null,duedate:'2026-01-01'}}]};
  const transport={readPostPage:async(path:string)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(
    path==='/issue/bulkfetch'?visible:changes))})} as unknown as PeerTransport;
  const page=await jiraHistory(transport,project,issues,null,{});
  assert.deepEqual(page.items[0]?.changes,[
    {field:'assignee',from:'Warehouse operator',to:null,fromId:'1234',toId:null},
    {field:'dueDate',from:null,to:'2026-01-01',fromId:null,toId:'2026-01-01'},
  ]);
  assert.deepEqual(page.problems,[{id:JSON.stringify(['10002','history','10083']),reason:'invalid-record',warnings:['INVALID_INPUT']}]);
});
