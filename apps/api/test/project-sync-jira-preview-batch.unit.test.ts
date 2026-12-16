import assert from 'node:assert/strict';
import {test} from 'node:test';
import {detailPage} from '../src/modules/peer-sync/providers/jira-project-details';
import {previewIssueDetails} from '../src/modules/peer-sync/project-preview-counts';
import {searchIssues} from '../src/modules/peer-sync/providers/jira-project-issues';
import type {ProjectSource} from '../src/modules/peer-sync/project-source';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';

const project={id:'1234',name:'Warehouse',key:'SHOP'};
const context={projectKey:project.key,previewDetails:true};
const stamp='2025-03-04T05:06:07.000Z';
const author={accountId:'member',displayName:'Warehouse worker',active:true};
const kind={id:'10000',name:'Task'};
const status={id:'10000',name:'To Do'};
const comment=(id:number)=>({id:String(id),author,created:stamp,updated:stamp,properties:[],
  body:{type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'Отгрузка заказа'}]}]}});
const comments=(issue:number)=>Array.from({length:5},(_,i)=>comment(100_000+issue*5+i));
const issue=(id:number,incomplete=false)=>({id:String(id),key:'SHOP-'+id,fields:{project,security:null,summary:'Склад '+id,
  description:null,created:stamp,updated:stamp,reporter:author,creator:author,assignee:null,
  status,issuetype:kind,priority:null,parent:null,labels:[],comment:{startAt:0,total:5,comments:comments(id).slice(0,incomplete?4:5)},
  worklog:{total:0},attachment:[id*2,id*2+1].map(n=>({id:String(n),filename:'scan-'+n+'.pdf',mimeType:'application/pdf',
    created:stamp,author,size:4096})),issuelinks:[]}});

function jira(total:number,privateId?:string,incompleteId?:number,closedId?:number) {
  const calls={clock:0,search:0,issueBulk:0,commentBulk:0,issueGet:0,commentGet:0};
  const json=(data:unknown)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(data))});
  const transport={
    site:{baseUrl:'https://warehouse.example'},
    readPage:async (path:string)=>{
      if (path==='/serverInfo') {calls.clock++;return json({serverTime:stamp});}
      const url=new URL(path,'https://warehouse.example');
      const detail=/^\/issue\/(\d+)(\/comment)?$/.exec(url.pathname);
      if (detail) {
        const id=Number(detail[1]);
        if (detail[2]) {calls.commentGet++;return json({startAt:0,total:5,comments:comments(id)});}
        calls.issueGet++;
        return json(issue(id));
      }
      calls.search++;
      const start=Number(url.searchParams.get('nextPageToken')??'0');
      const next=start+100;
      return json({issues:Array.from({length:Math.min(100,total-start)},(_,i)=>issue(start+i+1,start+i+1===incompleteId)),
        isLast:next>=total,...next<total&&{nextPageToken:String(next)}});
    },
    readPostPage:async (path:string,body:{ids?:number[];issueIdsOrKeys?:string[]})=>{
      if (path==='/issue/bulkfetch') {
        calls.issueBulk++;
        return json({issues:body.issueIdsOrKeys!.map(id=>{
          const row=issue(Number(id));
          return Number(id)===closedId?{...row,fields:{...row.fields,security:{id:'1'}}}:row;
        })});
      }
      assert.equal(path,'/comment/list?expand=properties');
      calls.commentBulk++;
      return json({isLast:true,startAt:0,total:body.ids!.length,values:body.ids!.map(id=>{
        const row=comment(id);
        return row.id===privateId?{...row,properties:[{key:'sd.public.comment',value:{internal:true}}]}:row;
      })});
    },
  } as unknown as PeerTransport;
  return {transport,calls};
}

test('20,000 Jira issues with five comments and two files use batched complete preview fragments',async t=>{
  async function measure(previewDetails:boolean) {
    const {transport,calls}=jira(20_000);
    const source={details:(...args:Parameters<ProjectSource['details']>)=>detailPage(transport,...args)} as ProjectSource;
    let page:string|null=null,watermark:string|null=null,issues=0,commentCount=0,files=0;
    do {
      const next=await searchIssues(transport,project,{page,watermark},{...context,previewDetails},false);
      for (const row of next.items) {
        assert.equal(row.availability,'available');
        if (row.availability!=='available') continue;
        const {counts}=await previewIssueDetails(source,project,row,Number.MAX_SAFE_INTEGER);
        issues++;
        commentCount+=counts.comments;
        files+=counts.attachments;
      }
      page=next.next;
      watermark=next.watermark;
    } while (page!==null);
    t.diagnostic(JSON.stringify({case:previewDetails?'batched':'per-issue',calls,issues,comments:commentCount,files}));
    assert.deepEqual({issues,commentCount,files},{issues:20_000,commentCount:100_000,files:40_000});
    return calls;
  }
  assert.deepEqual(await measure(true),{clock:1,search:200,issueBulk:200,commentBulk:2_000,issueGet:0,commentGet:0});
  assert.deepEqual(await measure(false),{clock:1,search:200,issueBulk:0,commentBulk:0,issueGet:40_000,commentGet:40_000});
});

test('Jira preview backfills partial lists and excludes closed issues and private comments',async()=>{
  const {transport}=jira(3,'100005',2,3);
  const page=await searchIssues(transport,project,{page:null,watermark:null},context,false);
  const [first,second,third]=page.items;
  assert.ok(first?.availability==='available');
  assert.equal(first?.previewItems?.comment?.filter(item=>item.restricted).length,1);
  assert.equal(first?.previewItems?.attachment?.every(item=>item.restricted),true);
  assert.ok(second?.availability==='available');
  assert.equal(second?.previewItems,undefined,'an incomplete search fragment must use the dedicated endpoints');
  assert.equal(third?.availability,'restricted');
});
