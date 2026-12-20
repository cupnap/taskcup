import type {TestContext} from 'node:test';
import {localSourceServer} from './project-source-jira';

// Response shapes follow https://developer.clickup.com/reference (v2): Get Authorized Workspaces, Get Spaces, Get Folders,
// Get Folderless Lists, Get List, Get Accessible Custom Fields, Get Custom Task Types, Get Filtered Team Tasks, Get Task,
// Get Task Comments, Get Threaded Comments, Get tracked time (legacy) and Get Authorized User.
export const token='pk_183_FIXTURE';
export const team='9001',space='790',listId='1501';
export const remoteProject=team+'-'+space;
export const alex={id:183,username:'Alex Johnson',email:'alex@example.test',color:'#827718',initials:'AJ',profilePicture:null};
const member={...alex,role:1};
const base=1735725600000;
export const ids={story:'86a1b2c3d',subtask:'86a1b2c3e',other:'86a1b2c3f',nested:'86a1b2c3g'};
export const fieldIds={points:'5dc86497-098d-4bb0-87d6-cf28e43812e7',environment:'c2b8d5b6-6a83-4b5c-8ef4-0d6d2a1f9e10'};
const statuses=[{status:'to do',orderindex:0,color:'#d3d3d3',type:'open'},{status:'in progress',orderindex:1,color:'#4194f6',type:'custom'},
  {status:'complete',orderindex:2,color:'#6bc950',type:'closed'}];
const fieldDefinitions=[
  {id:fieldIds.points,name:'Story Points',type:'number',type_config:{},date_created:'1566400407303',hide_from_guests:false,required:false},
  {id:fieldIds.environment,name:'Environment',type:'drop_down',type_config:{default:0,placeholder:null,options:[
    {id:'0f52b1a5-1b4b-47a4-9b36-1a0d4b1f8a01',name:'Staging',color:'#04A9F4',orderindex:0},
    {id:'9b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',name:'Production',color:'#3397dd',orderindex:1}]},
  date_created:'1566400407303',hide_from_guests:false,required:false},
];
const status=(name:string)=>({id:'p790_'+name.replace(/\W/gu,''),...statuses.find(row=>row.status===name)!});
export const checklist={id:'595495f8-4557-41b7-a527-f808664816a0',task_id:ids.story,name:'Before shipping',date_created:'1567780450202',
  orderindex:0,creator:183,resolved:1,unresolved:1,items:[
    {id:'21e08dc8-e491-47f9-a4d9-0d8b5df6a1c3',name:'Weigh boxes',orderindex:0,assignee:null,group_assignee:null,resolved:true,parent:null,
      date_created:'1567780450202',children:[]},
    {id:'2a2c0b3b-7d4e-4c1a-9a43-3b0c1f2e5d6a',name:'Print labels',orderindex:1,assignee:null,group_assignee:null,resolved:false,parent:null,
      date_created:'1567780450202',children:[]}]};
export const attachment={id:'e4e8a4c1-0f1c-4b0a-9fd2-1e8c9b0a1d23.txt',date:base+5000,title:'waybill.txt',type:1,source:1,version:0,
  extension:'txt',thumbnail_small:'',thumbnail_medium:'',thumbnail_large:'',is_folder:false,mimetype:'text/plain',hidden:false,
  parent_id:ids.story,size:5,total_comments:0,resolved_comments:0,user:alex,deleted:false,orientation:'',url:'',url_w_query:'',url_w_host:'',
  email_data:{}};
export const comment={id:'90120111',comment:[{text:'Checked '},{text:'shelf 4',attributes:{bold:true}},{text:'\n'}],comment_text:'Checked shelf 4\n',
  user:alex,resolved:false,assignee:null,assigned_by:null,reactions:[],date:String(base+6000),reply_count:'1'};
export const reply={id:'90120112',comment:[{text:'Confirmed'}],comment_text:'Confirmed',user:alex,resolved:false,assignee:null,assigned_by:null,
  reactions:[],date:String(base+7000)};
export const mira={id:184,username:'Mira Lang',email:'mira@example.test',color:'#1b5e20',initials:'ML',profilePicture:null};
export const interval={id:'318',start:String(base+8000),end:String(base+5408000),time:'5400000',source:'clickup',date_added:String(base+5408000)};
export const helperInterval={...interval,id:'319',start:String(base+9000000),end:String(base+10800000),time:'1800000',date_added:String(base+10800000)};
// The reference does not say whether a time entry keeps the id of its legacy interval: here one does and one does not.
const entry=(id:string,person:typeof alex,row:typeof interval,description:string)=>({id,task:{id:ids.story,name:'Count warehouse stock',
  status:{status:'in progress',color:'#4194f6',type:'custom',orderindex:1},custom_type:null},wid:team,user:person,billable:false,start:row.start,end:row.end,
  duration:row.time,description,tags:[],source:'clickup',at:row.date_added,task_location:{list_id:listId,folder_id:'457',space_id:space},
  task_url:'https://app.clickup.com/t/'+ids.story});

export function task(id:string,offset:number,fields:Record<string,unknown>) {
  return {id,custom_id:null,custom_item_id:0,name:'Task '+id,text_content:'',description:'',markdown_description:'',status:status('to do'),
    orderindex:'1.00000000000000000000000000000000',date_created:String(base+offset),date_updated:String(base+offset),date_closed:null,date_done:null,
    archived:false,creator:alex,assignees:[],group_assignees:[],watchers:[],checklists:[],tags:[],parent:null,top_level_parent:null,priority:null,
    due_date:null,start_date:null,points:null,time_estimate:null,time_spent:0,custom_fields:[],dependencies:[],linked_tasks:[],locations:[],
    team_id:team,url:'https://app.clickup.com/t/'+id,sharing:{public:false,public_share_expires_on:null,public_fields:[],token:null,seo_optimized:false},
    permission_level:'create',list:{id:listId,name:'Sprint Backlog',access:true},project:{id:'457',name:'Mobile',hidden:false,access:true},
    folder:{id:'457',name:'Mobile',hidden:false,access:true},space:{id:space},...fields};
}

// A task created in bulk; its list record carries a checklist without items, like Get Filtered Team Tasks does.
export function bulkTask(index:number,withChecklist=true) {
  const id='86b'+String(index).padStart(6,'0');
  const list={...checklist,id:'7c0e0000-0000-4000-8000-'+String(index).padStart(12,'0'),task_id:id};
  return {row:task(id,index*1000-1_000_000,{checklists:withChecklist?[{...list,items:[]}]:[]}),full:task(id,index*1000-1_000_000,{
    checklists:withChecklist?[list]:[],attachments:[]})};
}
type BulkTask=ReturnType<typeof bulkTask>;
// https://developer.clickup.com/docs/attachments: a file linked from Google Drive is listed next to uploads.
export const driveLink={...attachment,id:'b81f0a7e-2c43-4d8e-9a65-0f3c1d2e4b5a',title:'Budget.xlsx',extension:'xlsx',mimetype:null,
  type:2,source:2,size:0,url:'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view'};
// A linked folder has no size of its own.
export const driveFolder={...driveLink,id:'c92a1b8f-3d54-4e9f-8b76-1a4d2e3f5c6b',title:'Contracts',extension:null,is_folder:true,size:null,
  url:'https://drive.google.com/drive/folders/1ZyXwVuTsRqPoNmLkJiHgFeDcBa'};

export async function clickUpFixture(t:TestContext) {
  const state={comments:[structuredClone(comment)],status:200,title:'Count warehouse stock',updated:base,requests:[] as string[],authorizations:[] as (string|undefined)[],
    queries:[] as URLSearchParams[],downloads:0,files:'',retryAfter:undefined as string|undefined,revoked:false,writeDenied:false,
    writes:[] as {method:string;path:string;body:Record<string,unknown>}[],edits:new Map<string,Record<string,unknown>>(),
    bulk:[] as BulkTask[],closedFields:new Set<string>(),budget:undefined as number|undefined,
    // A new minute begins after a refusal and allows this many requests.
    window:undefined as number|undefined,talk:0,descending:false,links:false,
    // Time of other people is open to workspace owners and admins only.
    admin:true,helper:false,archivedListed:false,archivedLists:[] as {id:string;name:string}[],
    activeLists:[] as {id:string;name:string}[],archivedFields:[] as Record<string,unknown>[],added:[] as ReturnType<typeof task>[]};
  const entries=[entry('318',alex,interval,'Recounted shelf 4'),entry('2004673344540003570',mira,helperInterval,'Moved the pallets')];
  const values=[{...fieldDefinitions[0]!,value:'8'},{...fieldDefinitions[1]!,value:1}];
  const story=(full:boolean)=>task(ids.story,0,{custom_item_id:1300,name:state.title,date_updated:String(state.updated),
    text_content:'Count the stock',description:'Count the stock',markdown_description:'**Count** the stock',status:status('in progress'),
    assignees:[alex],tags:[{name:'stock',tag_fg:'#ffffff',tag_bg:'#7C4DFF',creator:183}],
    priority:{color:'#ffcc00',id:'2',orderindex:'2',priority:'high'},due_date:'1767225600000',time_spent:5400000,
    custom_fields:values.filter(field=>!state.closedFields.has(field.id)),
    linked_tasks:[{task_id:ids.story,link_id:ids.other,date_created:String(base),userid:'183',workspace_id:team}],
    checklists:[full?checklist:{...checklist,items:[]}],...full&&{attachments:[{...attachment,url:state.files+'/files/waybill.txt'},
      ...state.links?[driveLink,driveFolder]:[]]}});
  const dependency={task_id:ids.subtask,depends_on:ids.other,type:1,date_created:String(base),userid:'183',workspace_id:team,chain_id:null};
  const edited=<T extends {id:string}>(row:T)=>({...row,...state.edits.get(row.id)}) as T;
  const tasks=()=>[story(false),
    task(ids.subtask,1000,{parent:ids.story,top_level_parent:ids.story,dependencies:[dependency]}),
    task(ids.other,2000,{status:status('complete'),dependencies:[dependency],
      linked_tasks:[{task_id:ids.other,link_id:ids.story,date_created:String(base),userid:'183',workspace_id:team}]}),
    task(ids.nested,3000,{parent:ids.subtask,top_level_parent:ids.story}),
    ...state.bulk.map(row=>row.row),...state.added,
  ];
  const full=(id:string)=>edited(id===ids.story?story(true):state.bulk.find(row=>row.full.id===id)?.full??{...tasks().find(row=>row.id===id)!,attachments:[]});
  // Newest first, 25 at a time, from the comment named by `start_id`.
  const talk=(after:string|null)=>{
    const all=[...state.comments,...Array.from({length:state.talk},(_,index)=>({...comment,id:String(90120000-index),date:String(base+5000-index)}))];
    const start=after===null?0:all.findIndex(row=>row.id===after)+1;
    return all.slice(start,start+25);
  };
  const files=await localSourceServer(t,(req,res)=>{
    state.downloads++;
    state.authorizations.push(req.headers.authorization);
    res.writeHead(200,{'content-type':'text/plain','content-length':5}).end('cargo');
  });
  state.files=files;
  const origin=await localSourceServer(t,(req,res)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    const path=url.pathname.replace(/^\/api\/v2/u,'');
    state.requests.push(path);
    res.setHeader('Date',new Date().toUTCString());
    const json=(value:unknown,code=200)=>res.writeHead(code,{'content-type':'application/json'}).end(JSON.stringify(value));
    if (state.revoked || req.headers.authorization!==token) return json({err:'Token invalid',ECODE:'OAUTH_025'},401);
    if (state.budget!==undefined && state.budget--<=0) state.status=429;
    if (state.status===429) {
      if (state.budget!==undefined) state.status=200;
      if (state.window!==undefined) state.budget=state.window;
      res.writeHead(429,{'content-type':'application/json','x-ratelimit-limit':'100','x-ratelimit-remaining':'0',
        'x-ratelimit-reset':String(Math.floor(Date.now()/1000)+17),...state.retryAfter&&{'retry-after':state.retryAfter}}).end(JSON.stringify({err:'Rate limit reached',ECODE:'APP_002'}));
      return;
    }
    if (state.status!==200) return json({err:'Team not authorized',ECODE:'OAUTH_027'},state.status);
    if (path==='/user') return json({user:{...alex,week_start_day:0,global_font_support:false,timezone:'Europe/Berlin'}});
    if (path==='/team') return json({teams:[{id:team,name:'Acme',color:'#536cfe',avatar:null,members:[{user:member}]}]});
    if (path==='/team/'+team+'/space') return json({spaces:[{id:space,name:'Product',private:false,statuses,multiple_assignees:true,
      features:{due_dates:{enabled:true},time_tracking:{enabled:true},tags:{enabled:true},checklists:{enabled:true},custom_fields:{enabled:true}}}]});
    const archivedOnly=url.searchParams.get('archived')==='true';
    if (/^\/(?:space|folder)\//u.test(path) && archivedOnly)
      return json(path==='/space/'+space+'/folder'?{folders:[]}:{lists:path==='/folder/457/list'?state.archivedLists:[]});
    if (path==='/space/'+space+'/folder') return json({folders:[{id:'457',name:'Mobile',orderindex:0,override_statuses:false,hidden:false,
      space:{id:space,name:'Product'},task_count:'4',lists:[{id:listId,name:'Sprint Backlog',orderindex:0,status:null,priority:null,assignee:null,
        task_count:4,due_date:null,start_date:null,space:{id:space,name:'Product',access:true},archived:false,override_statuses:null,permission_level:'create'}]}]});
    if (path==='/space/'+space+'/list') return json({lists:state.activeLists});
    const list=/^\/list\/(\d+)(\/task|\/field)?$/u.exec(path);
    if (list && ![listId,...[...state.archivedLists,...state.activeLists].map(row=>row.id)].includes(list[1]!)) return json({err:'List not found',ECODE:'ITEM_013'},404);
    if (list && !list[2]) return json({id:list[1],name:'Sprint Backlog',orderindex:0,content:'',status:null,priority:null,assignee:null,
      task_count:4,due_date:null,start_date:null,folder:{id:'457',name:'Mobile',hidden:false,access:true},space:{id:space,name:'Product',access:true},
      archived:false,override_statuses:false,statuses:!state.archivedLists.some(row=>row.id===list[1])?statuses:[...statuses,{status:'on hold',orderindex:3,color:'#aaaaaa',type:'custom'}],permission_level:'create'});
    if (list?.[2]==='/task') {
      const page=Number(url.searchParams.get('page')??0);
      const rows=tasks().map(edited).filter(row=>row.archived===archivedOnly && (row.list as {id:string}).id===list[1] && (row.space as {id:string}).id===space);
      return json({tasks:rows.slice(page*100,page*100+100),last_page:rows.length<=page*100+100});
    }
    if (path==='/team/'+team+'/time_entries') {
      const people=(url.searchParams.get('assignee')??String(alex.id)).split(',').map(Number);
      if (!state.admin && people.some(id=>id!==alex.id)) return json({err:'Team not authorized',ECODE:'OAUTH_027'},401);
      const from=Number(url.searchParams.get('start_date')),until=Number(url.searchParams.get('end_date'));
      return json({data:entries.filter(row=>people.includes(row.user.id) && row.task.id===url.searchParams.get('task_id') &&
        Number(row.start)>=from && Number(row.start)<=until)});
    }
    if (list?.[2]==='/field') return json({fields:[...fieldDefinitions.filter(field=>!state.closedFields.has(field.id)),
      ...state.archivedLists.some(row=>row.id===list[1])?state.archivedFields:[]]});
    if (path==='/team/'+team+'/custom_item') return json({custom_items:[{id:1300,name:'Bug',name_plural:'Bugs',
      description:'Custom item type for bugs.',avatar:{source:null,value:null}}]});
    if (path==='/team/'+team+'/task') {
      state.queries.push(url.searchParams);
      const field=url.searchParams.get('order_by')==='updated'?'date_updated':'date_created';
      const above=Number(url.searchParams.get(field+'_gt')??-1),below=Number(url.searchParams.get(field+'_lt')??Number.MAX_SAFE_INTEGER);
      const rows=tasks().map(edited).filter(row=>Number(row[field])>above && Number(row[field])<below && url.searchParams.getAll('space_ids[]').includes((row.space as {id:string}).id) &&
          (state.archivedListed || !row.archived))
        .sort((a,b)=>(Number(a[field])-Number(b[field]))*(state.descending?-1:1));
      const page=Number(url.searchParams.get('page')??0);
      return json({tasks:rows.slice(page*100,page*100+100)});
    }
    const match=/^\/task\/([0-9a-z]+)(\/comment|\/time)?$/u.exec(path);
    if (match && (tasks().some(row=>row.id===match[1]))) {
      if (!match[2] && req.method==='PUT') {
        if (state.writeDenied) return json({err:'Team not authorized',ECODE:'OAUTH_027'},401);
        let raw='';
        req.on('data',chunk=>{raw+=String(chunk);});
        req.on('end',()=>{
          const body=JSON.parse(raw) as {name?:string;markdown_content?:string;description?:string;due_date?:number|null;due_date_time?:boolean};
          state.writes.push({method:req.method!,path,body});
          const text=body.markdown_content??body.description;
          state.edits.set(match[1]!,{...state.edits.get(match[1]!),...body.name!==undefined&&{name:body.name},
            ...text!==undefined&&{markdown_description:text,description:text,text_content:text},
            ...body.due_date!==undefined&&{due_date:body.due_date===null?null:String(body.due_date)},date_updated:String(base+9000)});
          json(full(match[1]!));
        });
        return;
      }
      if (!match[2]) return json(full(match[1]!));
      if (match[2]==='/time') return json({data:match[1]===ids.story?[{user:alex,time:5400000,intervals:[interval]},
        ...state.helper?[{user:mira,time:1800000,intervals:[helperInterval]}]:[]]:[]});
      return json({comments:match[1]===ids.story?talk(url.searchParams.get('start_id')):[]});
    }
    const thread=/^\/comment\/(\d+)\/reply$/u.exec(path);
    if (thread) return json({comments:[thread[1]===comment.id?reply:{...reply,id:'8'+thread[1]}]});
    return json({err:'Route not found',ECODE:'APP_001'},404);
  });
  return {state,origin};
}
