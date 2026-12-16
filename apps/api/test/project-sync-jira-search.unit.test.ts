import assert from 'node:assert/strict';
import {test} from 'node:test';
import {searchIssues,projectPeople} from '../src/modules/peer-sync/providers/jira-project-issues';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';

const project={id:'1234',name:'Warehouse',key:'SHOP'};
const context={projectKey:project.key};
const watermark=Date.parse('2026-01-02T03:04:05.000Z');
function jira(page:unknown,requests:URL[]=[]){
  return {
    site:{baseUrl:'https://warehouse.example'},
    readPage:async (path:string)=>{
      requests.push(new URL(path,'https://warehouse.example'));
      return {status:200,headers:{},body:Buffer.from(JSON.stringify(path==='/serverInfo'?
        {serverTime:new Date(watermark+60_000).toISOString()}:page))};
    },
  } as unknown as PeerTransport;
}

test('Jira JQL warnings prevent snapshot, delta and participant checkpoint advancement',async()=>{
  const transport=jira({issues:[],isLast:true,warningMessages:['Result set truncated']});
  const checkpoint={page:null,watermark:String(watermark)};
  for (const changes of [false,true]) await assert.rejects(searchIssues(transport,project,checkpoint,context,changes),{reason:'incomplete-search'});
  await assert.rejects(projectPeople(transport,project,null),{reason:'incomplete-search'});
});

test('Jira delta overlaps the previous source watermark by fifteen minutes',async()=>{
  const requests:URL[]=[];
  await searchIssues(jira({issues:[],isLast:true},requests),project,{page:null,watermark:String(watermark)},context,true);
  assert.match(requests[1]!.searchParams.get('jql')!,new RegExp('updated >= '+(watermark-900_000)));
});
