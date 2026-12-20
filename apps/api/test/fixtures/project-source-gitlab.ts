import type {IncomingMessage,ServerResponse} from 'node:http';
import type {TestContext} from 'node:test';
import {text} from 'node:stream/consumers';
import {localSourceServer} from './project-source-jira';

// Response bodies follow https://docs.gitlab.com/api/ (projects, issues, notes, issue_links, milestones, iterations,
// members, project_markdown_uploads) and https://docs.gitlab.com/api/graphql/reference/ (WorkItem, Timelog).
export const gitlabDocs='https://docs.gitlab.com/api/';
export const created='2025-01-17T11:24:31.123Z';
export const secret='66dbcd21ec5d24ed6ea225176098d52b';
// An upload deleted from the project answers 404; a proxy in front of the instance can drop the length of another one.
export const missingSecret='9c1185a5c5e9fc54612808977ee8f548',unsizedSecret='c3d4f5a60718293a4b5c6d7e8f901234';
export const privateSecret='0f1e2d3c4b5a69788796a5b4c3d2e1f0';
export const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=','base64');
export const sourceProject={id:'7',key:'WAREHOUSE',name:'Logistics / Warehouse'};

export function gitlabFixtureData(base:string) {
  const web=base+'/logistics/warehouse';
  const planner={id:1,username:'planner',name:'Warehouse Planner',state:'active',locked:false,avatar_url:null,web_url:base+'/planner'};
  const auditor={id:2,username:'auditor',name:'Stock Auditor',state:'blocked',locked:false,avatar_url:null,web_url:base+'/auditor'};
  const namespace={id:5,name:'Logistics',path:'logistics',kind:'group',full_path:'logistics',parent_id:null,avatar_url:null,web_url:base+'/groups/logistics'};
  const project={id:7,description:null,name:'Warehouse',name_with_namespace:'Logistics / Warehouse',path:'warehouse',
    path_with_namespace:'logistics/warehouse',created_at:created,default_branch:'main',tag_list:[],topics:[],
    ssh_url_to_repo:'git@gitlab.example:logistics/warehouse.git',http_url_to_repo:web+'.git',web_url:web,readme_url:null,
    forks_count:0,avatar_url:null,star_count:0,last_activity_at:created,namespace};
  const milestone={id:12,iid:1,project_id:7,title:'Spring stocktake',description:'',state:'active',created_at:created,updated_at:created,
    due_date:'2025-03-31',start_date:'2025-03-01',expired:false,web_url:web+'/-/milestones/1'};
  const iteration={id:53,iid:13,sequence:1,group_id:5,title:null,description:null,state:2,created_at:created,updated_at:created,
    start_date:'2025-01-13',due_date:'2025-01-26',web_url:base+'/groups/logistics/-/iterations/53'};
  // A finished iteration keeps its dates and its issues; its state is 3 and an automatic one has no title.
  const closedIteration={...iteration,id:51,iid:11,sequence:3,state:3,start_date:'2024-12-30',due_date:'2025-01-12',
    web_url:base+'/groups/logistics/-/iterations/51'};
  const issue=(id:number,iid:number,fields:Record<string,unknown>)=>({id,iid,project_id:7,title:'',description:null,state:'opened',
    created_at:created,updated_at:created,closed_at:null,closed_by:null,labels:[],milestone:null,assignees:[],author:planner,
    type:'ISSUE',assignee:null,user_notes_count:0,merge_requests_count:0,upvotes:0,downvotes:0,due_date:null,confidential:false,
    discussion_locked:null,issue_type:'issue',web_url:web+'/-/issues/'+String(iid),
    time_stats:{time_estimate:0,total_time_spent:0,human_time_estimate:null,human_total_time_spent:null},
    task_completion_status:{count:0,completed_count:0},weight:null,blocking_issues_count:0,has_tasks:false,
    _links:{self:base+'/api/v4/projects/7/issues/'+String(iid),notes:base+'/api/v4/projects/7/issues/'+String(iid)+'/notes',
      award_emoji:base+'/api/v4/projects/7/issues/'+String(iid)+'/award_emoji',project:base+'/api/v4/projects/7',closed_as_duplicate_of:null},
    references:{short:'#'+String(iid),relative:'#'+String(iid),full:'logistics/warehouse#'+String(iid)},
    severity:'UNKNOWN',subscribed:false,moved_to_id:null,imported:false,imported_from:'none',service_desk_reply_to:null,
    epic_iid:null,epic:null,iteration:null,health_status:null,...fields});
  const parent=issue(501,1,{title:'Recount pallets',description:'Pallet photo ![scan](/uploads/'+secret+'/scan.png)',labels:['stock','audit'],
    milestone,assignees:[auditor],assignee:auditor,user_notes_count:2,weight:3,iteration,
    time_stats:{time_estimate:7200,total_time_spent:5400,human_time_estimate:'2h',human_total_time_spent:'1h 30m'}});
  const task=issue(502,2,{title:'Weigh the returned pallets',type:'TASK',issue_type:'task',state:'closed',closed_at:created,closed_by:planner});
  const confidential=issue(503,3,{title:'Supplier price dispute',confidential:true});
  const linkFields=(row:Record<string,unknown>,linkType:string)=>({...row,issue_link_id:81,link_type:linkType,link_created_at:created,link_updated_at:created});
  const note=(id:number,body:string,fields:Record<string,unknown>={})=>({id,type:null,body,author:planner,created_at:created,updated_at:created,
    system:false,noteable_id:501,noteable_type:'Issue',project_id:7,resolvable:false,confidential:false,internal:false,
    noteable_iid:1,commands_changes:{},imported:false,imported_from:'none',...fields});
  const notes=[note(301,'Counted twice, both rows match.'),
    note(302,'Supplier contract [contract.pdf](/uploads/'+privateSecret+'/contract.pdf)',{confidential:true,internal:true}),
    note(303,'changed milestone to %"Spring stocktake"',{system:true})];
  const timelog={id:'gid://gitlab/Timelog/31',spentAt:created as string|null,createdAt:created,timeSpent:5400,summary:'Recount',
    user:{id:'gid://gitlab/User/1',username:'planner',name:'Warehouse Planner',state:'active'}};
  const member=(user:typeof planner,access:number)=>({...user,access_level:access,created_at:created,created_by:planner,expires_at:null,membership_state:'active'});
  return {web,planner,auditor,project,milestone,iteration,closedIteration,iterations:[iteration],issue,parent,task,confidential,linkFields,notes,timelog,
    members:[member(planner,40),member(auditor,20)]};
}

type Data=ReturnType<typeof gitlabFixtureData>;
type Reply={status:number;body:unknown;headers?:Record<string,string>};
// https://docs.gitlab.com/api/personal_access_tokens/ answers only for personal, project and group tokens: null stands for an OAuth token.
export type GitLabFixtureState={status:number;requests:string[];issueQueries:URLSearchParams[];graphql:string[];
  issues:Record<string,unknown>[];data:Data;writes:{path:string;body:Record<string,unknown>}[];writeReply?:Reply;
  scopes:string[]|null;access:{project:number|null;group:number|null};archived:boolean;
  // Runs after a page of issues is served, to change the project between two page requests.
  afterIssuePage?:(page:number)=>void;
  // https://docs.gitlab.com/api/graphql/#limits and permission checks null one aliased work item and report it in errors with its path.
  hiddenWorkItems?:number[];
  // The task belongs to an issue of another project.
  foreignParent?:{id:number;iid:number;project:string}};

export async function gitlabProjectFixture(t:TestContext) {
  const state={status:200,requests:[],issueQueries:[],graphql:[],issues:[],data:undefined as unknown as Data,writes:[],
    scopes:['api'],access:{project:30,group:null},archived:false} as GitLabFixtureState;
  const base=await localSourceServer(t,(req,res)=>void serve(req,res,state));
  state.data=gitlabFixtureData(base);
  state.issues=[state.data.parent,state.data.task,state.data.confidential];
  return {base,state};
}

const issuePath=/^\/projects\/7\/issues\/(\d+)(?:\/(links|notes)(?:\/(\d+))?)?$/u;

async function serve(req:IncomingMessage,res:ServerResponse,state:GitLabFixtureState) {
  const url=new URL(req.url!,'http://fixture.invalid');
  res.setHeader('Date',new Date().toUTCString());
  state.requests.push(req.method+' '+url.pathname);
  if (state.status!==200) {
    res.writeHead(state.status,{'content-type':'application/json','Retry-After':'17'}).end(JSON.stringify({message:String(state.status)}));
    return;
  }
  if (req.headers.authorization!=='Bearer gitlab-read-api') {
    res.writeHead(401,{'content-type':'application/json'}).end(JSON.stringify({message:'401 Unauthorized'}));
    return;
  }
  if (url.pathname==='/api/graphql' && req.method==='POST') return graphql(JSON.parse(await text(req)) as GraphRequest,res,state);
  const path=url.pathname.slice('/api/v4'.length),{data}=state;
  if (req.method==='PUT') return edit(path,JSON.parse(await text(req)) as Record<string,unknown>,res,state);
  const page=(rows:unknown[])=>res.writeHead(200,{'content-type':'application/json','x-page':'1','x-per-page':url.searchParams.get('per_page')??'20',
    'x-next-page':'','x-prev-page':'','x-total':String(rows.length),'x-total-pages':'1'}).end(JSON.stringify(rows));
  const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
  const missing=()=>res.writeHead(404,{'content-type':'application/json'}).end(JSON.stringify({message:'404 Not found'}));
  if (path==='/projects') return page([data.project]);
  const level=(value:number|null)=>value===null?null:{access_level:value,notification_level:3};
  if (path==='/projects/7') return json({...data.project,visibility:'private',issues_enabled:true,archived:state.archived,
    permissions:{project_access:level(state.access.project),group_access:level(state.access.group)}});
  if (path==='/personal_access_tokens/self') return state.scopes===null?missing():json({id:4,name:'Taskcup transfer',revoked:false,
    created_at:created,description:null,scopes:state.scopes,user_id:1,last_used_at:created,active:true,expires_at:null});
  if (path==='/projects/7/milestones') return page([data.milestone]);
  if (path==='/projects/7/iterations') return page(data.iterations);
  if (path==='/projects/7/members/all') return page(data.members);
  if (path==='/projects/7/issues') {
    state.issueQueries.push(url.searchParams);
    const after=url.searchParams.get('updated_after'),createdAfter=url.searchParams.get('created_after');
    const rows=state.issues.filter(row=>(!after || Date.parse(String(row.updated_at))>=Date.parse(after)) &&
      (!createdAfter || Date.parse(String(row.created_at))>=Date.parse(createdAfter)))
      .sort((a,b)=>Date.parse(String(a.created_at))-Date.parse(String(b.created_at)) || Number(a.id)-Number(b.id));
    const size=Number(url.searchParams.get('per_page')??20),number=Number(url.searchParams.get('page')??1);
    const more=number*size<rows.length;
    res.writeHead(200,{'content-type':'application/json','x-page':String(number),'x-per-page':String(size),'x-next-page':more?String(number+1):'',
      'x-prev-page':number>1?String(number-1):'','x-total':String(rows.length),'x-total-pages':String(Math.max(1,Math.ceil(rows.length/size)))})
      .end(JSON.stringify(rows.slice((number-1)*size,number*size)));
    state.afterIssuePage?.(number);
    return;
  }
  if (path==='/projects/7/uploads/'+secret+'/scan.png')
    return res.writeHead(200,{'content-type':'image/png','content-length':image.length,'content-disposition':'inline; filename="scan.png"'}).end(image);
  if (path==='/projects/7/uploads/'+unsizedSecret+'/pallets.csv') return res.writeHead(200,{'content-type':'text/csv'}).end('pallet;weight');
  const match=issuePath.exec(path);
  const row=match && state.issues.find(entry=>String(entry.iid)===match[1]);
  if (!match || !row) return missing();
  if (!match[2]) return json(row);
  if (match[2]==='links') {
    if (row.id===data.parent.id) return json([data.linkFields(data.task,'blocks')]);
    if (row.id===data.task.id) return json([data.linkFields(data.parent,'is_blocked_by')]);
    return json([]);
  }
  const notes=row.id===data.parent.id?data.notes:[];
  if (!match[3]) return page(notes);
  const found=notes.find(note=>String(note.id)===match[3]);
  return found?json(found):missing();
}

// https://docs.gitlab.com/api/issues/#edit-an-issue returns the edited issue.
function edit(path:string,body:Record<string,unknown>,res:ServerResponse,state:GitLabFixtureState) {
  const iid=/^\/projects\/7\/issues\/(\d+)$/u.exec(path)?.[1];
  const row=iid===undefined?undefined:state.issues.find(entry=>String(entry.iid)===iid);
  if (!row) return res.writeHead(404,{'content-type':'application/json'}).end(JSON.stringify({message:'404 Not found'}));
  if (state.writeReply) {
    const {status,body:reply,headers}=state.writeReply;
    return res.writeHead(status,{'content-type':'application/json',...headers}).end(JSON.stringify(reply));
  }
  state.writes.push({path,body});
  for (const field of ['title','description','due_date'] as const) if (field in body) row[field]=body[field];
  row.updated_at=new Date().toISOString();
  return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(row));
}

type GraphRequest={query:string;variables:Record<string,string|null>};

function graphql(request:GraphRequest,res:ServerResponse,state:GitLabFixtureState) {
  state.graphql.push(request.query);
  const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
  if (request.query.includes('timelogs')) {
    const issue=request.variables.id===('gid://gitlab/Issue/'+String(state.data.parent.id))?
      {timelogs:{pageInfo:{hasNextPage:false,endCursor:'eyJpZCI6IjMxIn0'},nodes:[state.data.timelog]}}:
      state.issues.some(row=>request.variables.id==='gid://gitlab/Issue/'+String(row.id))?
        {timelogs:{pageInfo:{hasNextPage:false,endCursor:null},nodes:[]}}:null;
    return json({data:{issue}});
  }
  const hidden=Object.entries(request.variables).filter(([,id])=>state.hiddenWorkItems?.some(item=>id==='gid://gitlab/WorkItem/'+String(item)));
  const {foreignParent,data:{parent}}=state;
  const above=foreignParent??{id:parent.id,iid:parent.iid,project:'logistics/warehouse'};
  const items=Object.fromEntries(Object.entries(request.variables).map(([alias,id])=>[alias,
    hidden.some(([name])=>name===alias)?null:id==='gid://gitlab/WorkItem/'+String(state.data.task.id)?{widgets:[{},{parent:{id:'gid://gitlab/WorkItem/'+String(above.id),
      iid:String(above.iid),reference:above.project+'#'+String(above.iid)}},{}]}:{widgets:[{},{parent:null},{}]}]));
  return json({data:items,...hidden.length&&{errors:hidden.map(([alias])=>({message:'The resource that you are attempting to access does not exist or you don\'t have permission to perform this action',
    locations:[{line:1,column:30}],path:[alias]}))}});
}
