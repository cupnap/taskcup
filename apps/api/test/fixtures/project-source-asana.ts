import type {TestContext} from 'node:test';
import {localSourceServer} from './project-source-jira';

export const docs='https://developers.asana.com/reference/';
export const workspace={gid:'1200000000000001',resource_type:'workspace',name:'Warehouse'};
export const project={gid:'1200000000000100',resource_type:'project',name:'Winter Shipping'};
const returns={gid:'1200000000000110',resource_type:'project',name:'Returns'};
export const sourceProject={id:project.gid,key:'WS0100',name:project.name};
export const mira={gid:'1200000000000011',resource_type:'user',name:'Mira Stone',email:'mira@example.test'};
export const oleg={gid:'1200000000000012',resource_type:'user',name:'Oleg Petrov',email:'oleg@example.test'};
export const backlog={gid:'1200000000000201',resource_type:'section',name:'Backlog'};
const progress={gid:'1200000000000202',resource_type:'section',name:'In progress'};
const priority={gid:'1200000000000701',resource_type:'custom_field',name:'Priority',resource_subtype:'enum',
  enum_options:[{gid:'1200000000000711',resource_type:'enum_option',name:'High',enabled:true,color:'red'},
    {gid:'1200000000000712',resource_type:'enum_option',name:'Low',enabled:true,color:'green'}]};
const dock={gid:'1200000000000702',resource_type:'custom_field',name:'Dock',resource_subtype:'text'};
const pallets={gid:'1200000000000703',resource_type:'custom_field',name:'Pallets',resource_subtype:'number'};
export const created='2025-01-17T11:24:31.123Z';
const compact=(task:{gid:string;name:string})=>({gid:task.gid,resource_type:'task',name:task.name,resource_subtype:'default_task'});
const membership=(section:typeof backlog)=>({project,section});
const definition=({gid,resource_type,name,resource_subtype}:{gid:string;resource_type:string;name:string;resource_subtype:string})=>
  ({gid,resource_type,name,resource_subtype,type:resource_subtype});
const values=(level:'High'|'Low',dockName:string|null,total:number|null)=>[
  {...definition(priority),enum_value:priority.enum_options.find(option=>option.name===level),display_value:level},
  {...definition(dock),text_value:dockName,display_value:dockName},
  {...definition(pallets),number_value:total,display_value:total===null?null:String(total)},
];
const base={resource_type:'task',resource_subtype:'default_task',completed:false,completed_at:null,created_at:created,modified_at:created,
  due_on:null,due_at:null,start_on:null,assignee:null,created_by:oleg,parent:null,memberships:[],tags:[],
  custom_fields:[],dependencies:[],num_subtasks:0,actual_time_minutes:null,notes:'',html_notes:'<body></body>'};
export const file={gid:'1200000000000601',resource_type:'attachment',name:'waybill.txt',resource_subtype:'asana',created_at:created,size:5,
  host:'asana',permanent_url:'https://app.asana.com/app/asana/-/get_asset?asset_id=1200000000000601',view_url:null};
const drive={gid:'1200000000000602',resource_type:'attachment',name:'Loading plan',resource_subtype:'gdrive',created_at:created,
  host:'gdrive',permanent_url:'https://app.asana.com/app/asana/-/get_asset?asset_id=1200000000000602',view_url:'https://drive.google.com/file/d/plan'};
// view_url is null when the host gives no address; permanent_url opens the file through Asana.
const box={gid:'1200000000000603',resource_type:'attachment',name:'Customs scan',resource_subtype:'box',created_at:created,
  host:'box',permanent_url:'https://app.asana.com/app/asana/-/get_asset?asset_id=1200000000000603',view_url:null};
export const count={...base,gid:'1200000000000301',name:'Count winter stock',assignee:mira,
  notes:'Ask @Mira Stone\nCheck the waybill',
  html_notes:`<body>Ask <a href="https://app.asana.com/0/profile/${mira.gid}" data-asana-gid="${mira.gid}" data-asana-accessible="true" data-asana-type="user" data-asana-dynamic="true">@Mira Stone</a>\n`+
    `<strong>Check</strong> the <img data-asana-gid="${file.gid}" data-asana-type="attachment" data-asana-accessible="true" `+
    `data-src-width="40" data-src-height="40" data-thumbnail-url="https://app.asana.com/thumb" src="https://app.asana.com/full" data-asana-deleted="false"></body>`,
  due_on:'2025-02-01',start_on:'2025-01-20',memberships:[membership(backlog),{project:returns,section:{gid:'1200000000000211',resource_type:'section',name:'Untitled section'}}],
  tags:[{gid:'1200000000000801',resource_type:'tag',name:'stock'}],custom_fields:values('High','Dock C',12),num_subtasks:1,actual_time_minutes:90};
export const ship={...base,gid:'1200000000000302',name:'Ship pallets',resource_subtype:'milestone',completed:true,completed_at:created,
  memberships:[membership(progress)],custom_fields:values('Low',null,null),dependencies:[{gid:count.gid,resource_type:'task'}]};
export const label={...base,gid:'1200000000000303',name:'Label boxes',parent:compact(count),num_subtasks:1};
export const tape={...base,gid:'1200000000000304',name:'Buy tape',parent:compact(label),completed:true,completed_at:created};
const comment={gid:'1200000000000401',resource_type:'story',created_at:created,created_by:mira,
  resource_subtype:'comment_added',type:'comment',text:'Counted 42',html_text:'<body>Counted <em>42</em></body>',is_edited:false};
const entry={gid:'1200000000000501',resource_type:'time_tracking_entry',duration_minutes:90,entered_on:'2025-01-17',
  created_by:mira,attributable_to:{gid:project.gid,resource_type:'project',name:project.name}};
const bytes='cargo';

const messages=new Map([[401,'Not Authorized'],[402,'Payment Required'],[403,'Forbidden'],
  [429,'You have made too many requests recently. Please, be chill.']]);
type Row=Record<string,unknown>;
const isRow=(value:unknown):value is Row=>typeof value==='object' && value!==null && !Array.isArray(value);

// The API returns gid with each record and only the requested fields. Nested paths select inside a referenced record.
function select(value:unknown,paths:string[]):unknown {
  if (Array.isArray(value)) return value.map(item=>select(item,paths));
  if (!isRow(value) || !paths.length) return value;
  const result:Row={gid:value.gid};
  const groups=new Map<string,string[]>();
  for (const path of paths) {
    const [head,...rest]=path.split('.');
    groups.set(head!,[...groups.get(head!)??[],...rest.length?[rest.join('.')]:[]]);
  }
  for (const [key,nested] of groups) if (Object.hasOwn(value,key)) result[key]=select(value[key],nested);
  return result;
}

export type AsanaState={
  stories:Row[];tasks:Row[];subtasks:Map<string,Row[]>;log:Row[];issued:Set<string>;failure:{status:number;retryAfter?:string}|null;budget?:number;maxPage:number;
  requests:{path:string;query:URLSearchParams;authorization:string|undefined}[];downloads:(string|undefined)[];
  accessLevel:'admin'|'editor'|'commenter'|'viewer'|null;writeDenied:boolean;writes:{method:string;path:string;body:unknown}[];closedFields:Set<string>;
};

export async function asanaProjectFixture(t:TestContext) {
  const state:AsanaState={stories:[{...comment}],tasks:[count,ship,label,tape],subtasks:new Map([[count.gid,[label]],[label.gid,[tape]]]),log:[],issued:new Set(),
    failure:null,maxPage:100,requests:[],downloads:[],accessLevel:'editor',writeDenied:false,writes:[],closedFields:new Set()};
  const issue=()=>{
    const token='sync-'+state.log.length;
    state.issued.add(token);
    return token;
  };
  const cdn=await localSourceServer(t,(req,res)=>{
    state.downloads.push(req.headers.authorization);
    res.writeHead(200,{'content-type':'text/plain','content-length':bytes.length}).end(bytes);
  });
  const site=await localSourceServer(t,(req,res)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    const path=url.pathname.slice('/api/1.0'.length),query=url.searchParams;
    state.requests.push({path,query,authorization:req.headers.authorization});
    const send=(status:number,body:unknown,headers:Record<string,string>={})=>
      res.writeHead(status,{'content-type':'application/json; charset=UTF-8',...headers}).end(JSON.stringify(body));
    const error=(status:number,message:string,headers?:Record<string,string>)=>send(status,{errors:[{message,help:'For more information on API status codes and how to handle them, read the docs on errors: https://developers.asana.com/docs/errors'}]},headers);
    if (state.budget!==undefined && state.budget--<=0) return error(429,messages.get(429)!,{'Retry-After':'17'});
    if (state.failure) return error(state.failure.status,messages.get(state.failure.status)??'Server Error',
      state.failure.retryAfter?{'Retry-After':state.failure.retryAfter}:{});
    if (req.headers.authorization!=='Bearer fixture-token') return error(401,'Not Authorized');
    const fields=(query.get('opt_fields')??'').split(',').filter(Boolean);
    const data=(value:unknown)=>send(200,{data:select(value,fields)});
    const page=(rows:unknown[])=>{
      const limit=Number(query.get('limit')??'');
      if (!Number.isInteger(limit) || limit<1 || limit>100) return error(400,'limit: Must be between 1 and 100');
      const offset=query.get('offset');
      const start=offset===null?0:Number(/^eyJ0(\d+)$/u.exec(offset)?.[1]??NaN);
      if (!Number.isInteger(start)) return error(400,'offset: Your pagination token is invalid.');
      const size=Math.min(limit,state.maxPage),next=start+size<rows.length?'eyJ0'+(start+size):null;
      const nextPath=next&&url.pathname+'?'+new URLSearchParams({...Object.fromEntries(query),offset:next});
      send(200,{data:select(rows.slice(start,start+size),fields),next_page:next?{offset:next,path:nextPath,uri:site+nextPath}:null});
    };
    const task=state.tasks.find(row=>path==='/tasks/'+row.gid);
    if (task && req.method==='PUT') {
      if (state.writeDenied) return error(403,'Forbidden');
      let raw='';
      req.on('data',chunk=>{raw+=String(chunk);});
      req.on('end',()=>{
        const body=JSON.parse(raw) as {data:{name?:string;html_notes?:string;due_on?:string|null;due_at?:string|null}};
        state.writes.push({method:req.method!,path,body});
        const {name,html_notes,due_on,due_at}=body.data;
        const updated={...task,...name!==undefined&&{name},...html_notes!==undefined&&{html_notes,notes:html_notes.replace(/<[^>]*>/gu,'')},
          ...due_on!==undefined&&{due_on,due_at:null},...due_at!==undefined&&{due_at,due_on:due_at===null?null:due_at.slice(0,10)},
          modified_at:'2025-01-19T08:00:00.000Z'};
        state.tasks=state.tasks.map(row=>row.gid===task.gid?updated:row);
        data(updated);
      });
      return;
    }
    if (path==='/users/me') return data({...mira,workspaces:[{gid:workspace.gid,resource_type:'workspace',name:workspace.name}]});
    if (path==='/memberships' && query.get('parent')===project.gid && query.get('member')===mira.gid)
      return page(state.accessLevel===null?[]:[{gid:'1200000000000901',resource_type:'membership',resource_subtype:'project_membership',
        parent:project,member:{gid:mira.gid,resource_type:'user',name:mira.name},access_level:state.accessLevel}]);
    if (path==='/workspaces') return page([workspace]);
    if (path==='/workspaces/'+workspace.gid+'/projects') return page([project,returns]);
    if (path==='/projects/'+project.gid+'/sections') return page([backlog,progress]);
    if (path==='/projects/'+project.gid+'/custom_field_settings') return page([priority,dock,pallets].filter(field=>!state.closedFields.has(field.gid)).map((field,index)=>({
      gid:'12000000000009'+String(index).padStart(2,'0'),resource_type:'custom_field_setting',is_important:true,project,custom_field:field})));
    if (path==='/tasks' && query.get('project')===project.gid) {
      const since=query.get('modified_since');
      return page(state.tasks.filter(row=>(row.memberships as {project:{gid:string}}[]).some(entry=>entry.project.gid===project.gid)
        && (since===null || Date.parse(String(row.modified_at))>=Date.parse(since))));
    }
    if (task) return data(task);
    const owner=/^\/tasks\/(\d+)\/(subtasks|stories|time_tracking_entries)$/u.exec(path);
    if (owner && state.tasks.some(row=>row.gid===owner[1])) {
      if (owner[2]==='subtasks') return page(state.subtasks.get(owner[1]!)??[]);
      if (owner[2]==='stories') return page(owner[1]===count.gid?state.stories:[]);
      return page(owner[1]===count.gid?[entry]:[]);
    }
    if (path==='/attachments' && state.tasks.some(row=>row.gid===query.get('parent'))) return page(query.get('parent')===count.gid?[file,drive,box]:[]);
    if (path==='/attachments/'+file.gid)
      return data({...file,parent:compact(count),download_url:cdn+'/assets/'+file.gid+'?X-Amz-Expires=120&X-Amz-Signature=fixture'});
    if (path==='/events' && query.get('resource')===project.gid) {
      const token=query.get('sync')??'';
      if (!state.issued.has(token)) return send(412,{errors:[{message:'Sync token invalid or too old. If you are attempting to keep resources in sync, you must fetch the full dataset for this query now and use the new sync token for the next sync.'}],sync:issue()});
      const seen=Number(token.slice('sync-'.length));
      return send(200,{data:state.log.slice(seen),sync:issue(),has_more:false});
    }
    error(404,'project: Not a recognized ID: '+path);
  });
  return {state,base:site};
}

export function replaceTask(state:AsanaState,task:Row) {
  state.tasks=state.tasks.map(row=>row.gid===task.gid?task:row);
  state.log.push(taskChanged(task));
}

function taskChanged(task:Row) {
  return {user:{gid:mira.gid,resource_type:'user',name:mira.name},created_at:'2025-01-18T09:00:00.000Z',type:'task',action:'changed',
    resource:{gid:task.gid,resource_type:'task',name:task.name},parent:null,change:{field:'name',action:'changed'}};
}
