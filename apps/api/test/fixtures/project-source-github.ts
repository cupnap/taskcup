import type {ServerResponse} from 'node:http';
import type {TestContext} from 'node:test';
import {localSourceServer} from './project-source-jira';

// Response bodies follow the schemas at https://docs.github.com/en/rest/issues/issues, /issues/sub-issues,
// /issues/comments, /issues/milestones, /orgs/issue-types, /repos/repos and the GraphQL reference for Projects.
// Keys the documentation marks optional are left out unless a scenario needs them.
export const token='fixture-github-token';
export const served='Sat, 18 Jan 2025 15:30:45 GMT';
export const owner='acme',name='warehouse';
const stamp='2025-01-17T11:24:31Z';

export function user(login:string,id:number) {
  const url='https://api.github.example/users/'+login;
  return {login,id,node_id:'U_'+id,avatar_url:'https://avatars.github.example/u/'+id,gravatar_id:'',url,html_url:'https://github.example/'+login,
    followers_url:url+'/followers',following_url:url+'/following{/other_user}',gists_url:url+'/gists{/gist_id}',
    starred_url:url+'/starred{/owner}{/repo}',subscriptions_url:url+'/subscriptions',organizations_url:url+'/orgs',repos_url:url+'/repos',
    events_url:url+'/events{/privacy}',received_events_url:url+'/received_events',type:'User',site_admin:false,user_view_type:'public'};
}
export const planner=user('stock-planner',5101);
export const courier=user('night-courier',5102);
export const repository={id:9001,node_id:'R_9001',name,full_name:owner+'/'+name,owner:{...user(owner,5000),type:'Organization'},private:true,
  html_url:'https://github.example/'+owner+'/'+name,description:'Склад и доставка',fork:false,url:'https://api.github.example/repos/'+owner+'/'+name,
  archived:false,disabled:false,visibility:'private',has_issues:true,created_at:stamp,updated_at:stamp,pushed_at:stamp,
  permissions:{admin:false,maintain:false,push:true,triage:true,pull:true}};
export const project={id:String(repository.id),key:'WAREHOUSE',name:repository.full_name};
export const milestone={url:'https://api.github.example/repos/acme/warehouse/milestones/4',html_url:'https://github.example/acme/warehouse/milestone/4',
  labels_url:'https://api.github.example/repos/acme/warehouse/milestones/4/labels',id:640,node_id:'MI_640',number:4,state:'open',
  title:'Зимняя поставка',description:'Склад к сезону',creator:planner,open_issues:2,closed_issues:1,created_at:stamp,updated_at:stamp,
  closed_at:null,due_on:'2025-02-01T08:00:00Z'};
export const issueTypes=[
  {id:31,node_id:'IT_31',name:'Feature',description:null,color:'blue',created_at:stamp,updated_at:stamp,is_enabled:true},
  {id:32,node_id:'IT_32',name:'Task',description:'Work item',color:'yellow',created_at:stamp,updated_at:stamp,is_enabled:true},
];
const label={id:208045946,node_id:'LA_1',url:'https://api.github.example/repos/acme/warehouse/labels/stock',name:'stock',
  description:'Inventory',color:'f29513',default:false};

type Draft={number:number;title:string;body:string|null;state?:'open'|'closed';reason?:string|null;parent?:number;parentRepository?:string;children?:number;
  type?:typeof issueTypes[number];assignees?:ReturnType<typeof user>[];labels?:typeof label[];milestone?:typeof milestone;comments?:number;
  updated:string;pull?:boolean};
export function issue(api:string,draft:Draft,repoName=name) {
  const repo=api+'/repos/'+owner+'/'+repoName,url=repo+'/issues/'+draft.number;
  const closed=draft.state==='closed';
  return {id:3_000_000+draft.number,node_id:'I_'+draft.number,url,repository_url:repo,labels_url:url+'/labels{/name}',
    comments_url:url+'/comments',events_url:url+'/events',html_url:'https://github.example/'+owner+'/'+repoName+'/issues/'+draft.number,
    number:draft.number,state:draft.state??'open',state_reason:draft.reason??null,title:draft.title,body:draft.body,user:planner,
    labels:draft.labels??[],assignees:draft.assignees??[],milestone:draft.milestone??null,locked:false,active_lock_reason:null,
    comments:draft.comments??0,closed_at:closed?draft.updated:null,created_at:stamp,updated_at:draft.updated,closed_by:closed?planner:null,
    author_association:'MEMBER',timeline_url:url+'/timeline',type:draft.type??null,
    sub_issues_summary:{total:draft.children??0,completed:0,percent_completed:0},
    parent_issue_url:draft.parent?(draft.parentRepository?api+'/repos/'+draft.parentRepository:repo)+'/issues/'+draft.parent:null,
    ...draft.pull&&{pull_request:{url:repo+'/pulls/'+draft.number,html_url:'https://github.example/'+owner+'/'+name+'/pull/'+draft.number,
      diff_url:'https://github.example/'+owner+'/'+name+'/pull/'+draft.number+'.diff',patch_url:'https://github.example/'+owner+'/'+name+'/pull/'+draft.number+'.patch',merged_at:null}}};
}
export function comment(api:string,issueNumber:number,id:number,body:string,author=courier,repoName=name) {
  return {id,node_id:'IC_'+id,url:api+'/repos/'+owner+'/'+repoName+'/issues/comments/'+id,
    html_url:'https://github.example/'+owner+'/'+name+'/issues/'+issueNumber+'#issuecomment-'+id,body,user:author,
    created_at:'2025-01-17T12:00:00Z',updated_at:'2025-01-17T12:00:00Z',issue_url:api+'/repos/'+owner+'/'+repoName+'/issues/'+issueNumber,
    author_association:'MEMBER',performed_via_github_app:null};
}

export function standardDrafts():Draft[] {
  return [
    {number:1,title:'Запуск зимнего склада',body:'## План\n\n- [ ] Принять паллеты\n- [x] Нанять смену',children:1,type:issueTypes[0],
      assignees:[planner,courier],labels:[label],milestone,updated:'2025-01-17T11:30:00Z'},
    {number:2,title:'Пересчитать остатки',body:'Сверить **накладные** с [таблицей](https://docs.github.com/en/rest).',parent:1,children:1,
      type:issueTypes[1],comments:2,milestone,updated:'2025-01-17T11:40:00Z'},
    {number:3,title:'Проверить ячейку C-14',body:null,parent:2,state:'closed',reason:'not_planned',updated:'2025-01-17T11:50:00Z'},
    {number:4,title:'Fix label printer',body:'PR',pull:true,updated:'2025-01-17T11:55:00Z'},
    {number:5,title:'Списать брак',body:'Готово',state:'closed',reason:'completed',updated:'2025-01-17T12:10:00Z'},
  ];
}

// https://docs.github.com/public/fpt/schema.docs.graphql: ProjectV2, ProjectV2FieldConfiguration and ProjectV2ItemFieldValue.
// A selected type answers with its own keys, any other member of the union with an empty object.
export type BoardField={id:string;name:string;dataType:string;isIssueField?:boolean;issueField?:{visibility?:string}|null;options?:{id:string;name:string}[];
  configuration?:{duration:number;startDay:number;iterations:BoardIteration[];completedIterations:BoardIteration[]}};
export type BoardIteration={id:string;title:string;startDate:string;duration:number};
// A project not linked to the repository holds its issues all the same: https://docs.github.com/en/graphql/reference/repos#repository
export type Board={id:string;number:number;title:string;closed:boolean;public:boolean;linked?:false;fields:BoardField[]};
// Without a project an item belongs to the board that declares its fields.
export type BoardItem={id:string;project?:string;values:Record<string,unknown>[]};
export const roadmap=():Board=>({id:'PVT_77',number:7,title:'Roadmap',closed:false,public:false,fields:[
  {id:'PVTF_title',name:'Title',dataType:'TITLE'},
  {id:'PVTSSF_status',name:'Status',dataType:'SINGLE_SELECT',options:[{id:'f75ad846',name:'Todo'},{id:'47fc9ee4',name:'In review'}]},
  {id:'PVTF_estimate',name:'Estimate',dataType:'NUMBER'},
]});
const standardItems=():Record<number,BoardItem[]>=>({2:[{id:'PVTI_2',values:[
  {text:'Пересчитать остатки',field:{id:'PVTF_title'}},
  {optionId:'47fc9ee4',name:'In review',field:{id:'PVTSSF_status'}},
  {number:3,field:{id:'PVTF_estimate'}},
  {},
]}]});

// https://docs.github.com/public/fpt/schema.docs.graphql: the members a server knows. Older servers lack the latest ones.
export const projectSchema=()=>({
  ProjectV2ItemFieldValue:['Date','Iteration','MultiSelect','Number','SingleSelect','Text'].map(kind=>'ProjectV2ItemField'+kind+'Value').concat('ProjectV2ItemIssueFieldValue'),
  ProjectV2IssueFieldValues:['Date','MultiSelect','Number','SingleSelect','Text'].map(kind=>'IssueField'+kind+'Value'),
  ProjectV2FieldCommon:['id','name','dataType','isIssueField'],
  ProjectV2Field:['id','name','dataType','isIssueField','issueField'],
  ProjectV2SingleSelectField:['id','name','dataType','isIssueField','issueField','options'],
  ProjectV2MultiSelectField:['id','name','dataType','isIssueField','issueField','multiSelectOptions'],
  IssueFieldCommon:['name','dataType','visibility'],
});
const projectTypes=['ProjectV2','ProjectV2Item','ProjectV2FieldCommon','ProjectV2Field','ProjectV2SingleSelectField','ProjectV2IterationField'];

// https://docs.github.com/en/graphql/guides/introspection-to-the-graphql-api: an unknown type is null.
function introspection(schema:Record<string,string[]>,query:string) {
  return Object.fromEntries([...query.matchAll(/(\w+):__type\(name:"(\w+)"\)\{(possibleTypes|fields)\{name\}\}/gu)]
    .map(([,alias,type,list])=>[alias,schema[type!]?{[list!]:schema[type!]!.map(name=>({name}))}:null]));
}

// A query that names an unknown type or field is refused as a whole, without data.
function undefinedName(schema:Record<string,string[]>,query:string) {
  const known=new Set([...projectTypes,...Object.keys(schema),...Object.values(schema).flat()]),fields=Object.values(schema).flat();
  return [...query.matchAll(/\.\.\. on (\w+)/gu)].map(match=>match[1]!).find(name=>!known.has(name))
    ??['isIssueField','issueField'].find(name=>new RegExp('\\b'+name+'\\b','u').test(query) && !fields.includes(name));
}

// https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api#node-limit: every connection asks for
// 1 to 100 elements, and a call for at most 500,000 nodes, counted as each connection times the ones around it.
export const nodeLimit=500_000;
export function requestedNodes(query:string) {
  const around=[1];
  let nodes=0,next:number|undefined;
  for (const [token,first] of query.matchAll(/\([^()]*first:(\d+)[^()]*\)|[{}]/gu)) {
    if (first!==undefined) {
      if (Number(first)<1 || Number(first)>100) throw new Error('first must be between 1 and 100');
      next=around.at(-1)!*Number(first);
      nodes+=next;
    } else if (token==='{') {
      around.push(next??around.at(-1)!);
      next=undefined;
    } else around.pop();
  }
  return nodes;
}

function selectionOf(query:string,type:string) {
  const start=query.indexOf('... on '+type+'{');
  if (start<0) return '';
  const from=query.indexOf('{',start)+1;
  for (let at=from,depth=1;at<query.length;at++) {
    depth+=query[at]==='{'?1:query[at]==='}'?-1:0;
    if (!depth) return query.slice(from,at);
  }
  return '';
}

// A value of an issue field answers with its type and the keys the query selects for that type, under their aliases.
function selectedValue(row:Record<string,unknown>,query:string,fields:BoardField[]) {
  if (!('issueFieldValue' in row)) return row;
  if (!query.includes('... on ProjectV2ItemIssueFieldValue{')) return {};
  if (!row.issueFieldValue) return row;
  const shown=fields.find(field=>field.id===(row.field as {id?:string}).id)?.issueField;
  const value:Record<string,unknown>={...row.issueFieldValue,field:shown};
  let selection=selectionOf(query,String(value.__typename));
  while (selection.includes('{')) selection=selection.replace(/\{[^{}]*\}/gu,' ');
  const keys=[...selection.matchAll(/(?:(\w+):)?(\w+)/gu)].map(([,alias,key])=>[alias??key!,value[key!]??null]);
  return {...row,issueFieldValue:{__typename:value.__typename,...Object.fromEntries(keys)}};
}

// Connections return at most `first` elements and an opaque cursor for the rest.
function connection<T>(rows:T[],query:string,name:string,after:unknown) {
  const argument=new RegExp(name+'\\(first:(\\d+)(?:,after:(\\$\\w+))?','u').exec(query);
  if (!argument) throw new Error('The query does not read '+name);
  const first=Number(argument[1]);
  const start=argument[2] && typeof after==='string'?Number(Buffer.from(after,'base64').toString().slice('cursor:'.length)):0;
  const nodes=rows.slice(start,start+first),end=start+nodes.length;
  return {pageInfo:{hasNextPage:end<rows.length,endCursor:nodes.length?Buffer.from('cursor:'+end).toString('base64'):null},nodes};
}

// https://docs.github.com/en/issues/planning-and-tracking-with-projects/understanding-fields: custom, issue and built-in fields together.
const projectFieldLimit=50;

function graphqlReply(state:GitHubFixtureState,query:string,variables:Record<string,unknown>):GraphqlAnswer {
  if (query.includes('__type(')) return {data:introspection(state.schema,query)};
  const unknown=undefinedName(state.schema,query);
  if (unknown) return {errors:[{path:['query','repository'],extensions:{code:'undefinedType',typeName:unknown},locations:[{line:1,column:80}],
    message:'No such type '+unknown+", so it can't be a fragment condition"}]};
  if (requestedNodes(query)>nodeLimit) return {errors:[{type:'MAX_NODE_LIMIT_EXCEEDED',message:'This query requests too many nodes, which exceeds the maximum limit of 500,000.'}]};
  const oversized=state.boards.find(row=>row.fields.length>projectFieldLimit);
  if (oversized) throw new Error(oversized.title+' has more fields than a GitHub project can');
  const after=variables.after;
  const field=({issueField=null,isIssueField=false,...row}:BoardField)=>({...row,...query.includes('isIssueField')&&{isIssueField},
    ...query.includes('issueField{') && row.dataType!=='ITERATION'&&{issueField}});
  const board=({id,number,title,closed,public:open,fields}:Board,own?:unknown)=>({id,number,title,closed,public:open,
    ...query.includes('fields(')&&{fields:connection(fields.map(field),query,'fields',own)}});
  const item=({id,project,values}:BoardItem,own?:unknown)=>{
    const ids=new Set(values.map(row=>(row.field as {id?:string}|undefined)?.id));
    const holder=state.boards.find(row=>row.id===project)??state.boards.find(row=>row.fields.some(entry=>ids.has(entry.id)))??state.boards[0]!;
    return {id,project:{id:holder.id,number:holder.number,title:holder.title,public:holder.public},
      fieldValues:connection(values.map(row=>selectedValue(row,query,holder.fields)),query,'fieldValues',own)};
  };
  const asked=/repository\([^)]*\)\{visibility\b/u.test(query)?{visibility:state.visibility}:{};
  if (query.includes('node(')) {
    const project=state.boards.find(row=>row.id===variables.id),found=Object.values(state.items).flat().find(row=>row.id===variables.id);
    return {data:{node:project?{fields:board(project,after).fields}:found?{fieldValues:item(found,after).fieldValues}:null}};
  }
  if (query.includes('projectsV2(')) {
    const page=connection(state.boards.filter(row=>!state.projectsDenied && row.linked!==false),query,'projectsV2',after),projectsV2={...page,nodes:page.nodes.map(row=>board(row))};
    if (!state.closedProject) return {data:{repository:{...asked,projectsV2}}};
    return {data:{repository:{...asked,projectsV2:{...projectsV2,nodes:[...projectsV2.nodes,null]}}},errors:[{type:'FORBIDDEN',
      path:['repository','projectsV2','nodes',projectsV2.nodes.length],locations:[{line:1,column:80}],
      message:'Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.'}]};
  }
  const items=(number:number)=>{
    const page=connection(!state.projectsDenied && state.items[number]||[],query,'projectItems',after);
    return {projectItems:{...page,nodes:page.nodes.map(row=>item(row))}};
  };
  if (query.includes('issue(number:$number)')) return {data:{repository:{...asked,issue:items(Number(variables.number))}}};
  const aliases=[...query.matchAll(/(i\d+):issue\(number:(\d+)\)/gu)];
  const missing=aliases.filter(([,,number])=>state.missingIssues?.includes(Number(number)));
  const issues=Object.fromEntries(aliases.map(([,alias,number])=>[alias,missing.some(row=>row[1]===alias)?null:items(Number(number))]));
  return {data:{repository:{...asked,...issues}},...missing.length&&{errors:missing.map(([,alias,number])=>({type:'NOT_FOUND',path:['repository',alias],
    locations:[{line:1,column:40}],message:'Could not resolve to an Issue with the number of '+number+'.'}))}};
}

type GraphqlAnswer={status?:number;data?:unknown;errors?:readonly Record<string,unknown>[]};
export type GitHubFixtureState={
  visibility:'PRIVATE'|'PUBLIC'|'INTERNAL';
  // Answers a query in place of the fixture, given what the fixture would say.
  answer?:(query:string,variables:Record<string,unknown>,reply:()=>GraphqlAnswer)=>GraphqlAnswer|undefined;
  drafts:Draft[];reply?:{status:number;headers?:Record<string,string>;body?:unknown};graphqlErrors?:{type:string;message:string}[];
  requests:{path:string;query:URLSearchParams}[];pageSize:number;afterPage?:(page:number)=>void;
  comments:Map<number,ReturnType<typeof comment>[]>;hiddenRepository:boolean;
  // The token reads the repository but none of its projects.
  projectsDenied?:boolean;
  // A renamed repository answers its old path with 301 to /repositories/{id}: https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#follow-redirects
  renamedTo?:string;
  // GraphQL answers what it can and lists the rest in errors with a path: https://docs.github.com/en/graphql/guides/forming-calls-with-graphql
  closedProject?:boolean;missingIssues?:number[];boards:Board[];items:Record<number,BoardItem[]>;graphql:string[];schema:Record<string,string[]>;
  // Classic tokens list their scopes in X-OAuth-Scopes; fine-grained tokens send no such header.
  scopes?:string;permissions?:Partial<typeof repository.permissions>;writes:{method:string;path:string;body:unknown}[];
};

export async function githubFixture(t:TestContext) {
  const state:GitHubFixtureState={drafts:standardDrafts(),requests:[],pageSize:50,comments:new Map(),hiddenRepository:false,writes:[],
    boards:[roadmap()],items:standardItems(),graphql:[],visibility:'PRIVATE',schema:projectSchema()};
  let api='';
  const json=(res:ServerResponse,value:unknown,headers:Record<string,string>={})=>
    res.writeHead(200,{'content-type':'application/json; charset=utf-8',...headers}).end(JSON.stringify(value));
  const paged=(res:ServerResponse,url:URL,rows:unknown[])=>{
    const size=Math.min(Number(url.searchParams.get('per_page')??30),state.pageSize),page=Number(url.searchParams.get('page')??1);
    const slice=rows.slice((page-1)*size,page*size);
    const next=new URL(url.href);
    next.searchParams.set('page',String(page+1));
    json(res,slice,page*size<rows.length?{link:'<'+api+next.pathname+next.search+'>; rel="next"'}:{});
    return page;
  };
  api=await localSourceServer(t,(req,res)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    state.requests.push({path:url.pathname,query:url.searchParams});
    res.setHeader('Date',served);
    if (state.scopes!==undefined) res.setHeader('X-OAuth-Scopes',state.scopes);
    if (req.headers.authorization!=='Bearer '+token) return res.writeHead(401,{'content-type':'application/json'})
      .end(JSON.stringify({message:'Bad credentials',documentation_url:'https://docs.github.com/rest',status:'401'}));
    if (state.reply) return res.writeHead(state.reply.status,{'content-type':'application/json',...state.reply.headers})
      .end(JSON.stringify(state.reply.body??{message:'Forbidden'}));
    const current=state.renamedTo??name,repo='/repos/'+owner+'/'+current;
    const moved=state.renamedTo!==undefined && (url.pathname==='/repos/'+owner+'/'+name || url.pathname.startsWith('/repos/'+owner+'/'+name+'/'));
    if (moved) return res.writeHead(301,{'content-type':'application/json',location:api+'/repositories/'+repository.id+url.pathname.slice(('/repos/'+owner+'/'+name).length)+url.search})
      .end(JSON.stringify({message:'Moved Permanently',url:api+'/repositories/'+repository.id,documentation_url:'https://docs.github.com/v3/#http-redirects'}));
    const renamed={...repository,name:current,full_name:owner+'/'+current,url:api+repo,html_url:'https://github.example/'+owner+'/'+current};
    if (url.pathname==='/graphql' && req.method==='POST') {
      let raw='';
      req.on('data',chunk=>{raw+=String(chunk);});
      req.on('end',()=>{
        if (state.graphqlErrors) return json(res,{data:null,errors:state.graphqlErrors});
        const {query,variables}=JSON.parse(raw) as {query:string;variables:Record<string,unknown>};
        state.graphql.push(query);
        const reply=()=>graphqlReply(state,query,variables);
        const {status=200,...answer}=state.answer?.(query,variables,reply)??reply();
        res.writeHead(status,{'content-type':'application/json; charset=utf-8'}).end(JSON.stringify(answer));
      });
      return;
    }
    if (url.pathname==='/user/repos') return paged(res,url,[repository]);
    const gone=()=>res.writeHead(404,{'content-type':'application/json'}).end(JSON.stringify({message:'Not Found',documentation_url:'https://docs.github.com/rest',status:'404'}));
    if (state.hiddenRepository && (url.pathname.startsWith(repo) || url.pathname==='/repositories/'+repository.id)) return gone();
    if ((url.pathname===repo || url.pathname==='/repositories/'+repository.id) && req.method==='GET')
      return json(res,{...renamed,permissions:{...repository.permissions,...state.permissions}});
    if (url.pathname==='/orgs/'+owner+'/issue-types') return json(res,issueTypes);
    if (url.pathname===repo+'/milestones') return paged(res,url,[milestone]);
    if (url.pathname===repo+'/assignees') return paged(res,url,[planner,courier]);
    if (url.pathname===repo+'/issues') {
      const since=url.searchParams.get('since');
      const rows=state.drafts.filter(d=>!since || Date.parse(d.updated)>=Date.parse(since))
        .sort((a,b)=>Date.parse(a.updated)-Date.parse(b.updated) || a.number-b.number).map(d=>issue(api,d,current));
      const page=paged(res,url,rows);
      state.afterPage?.(page);
      return;
    }
    const single=new RegExp('^'+repo+'/issues/(\\d+)$','u').exec(url.pathname);
    if (single && req.method==='PATCH') {
      let raw='';
      req.on('data',chunk=>{raw+=String(chunk);});
      req.on('end',()=>{
        const body=JSON.parse(raw) as {title?:string;body?:string|null};
        state.writes.push({method:req.method!,path:url.pathname,body});
        const draft=state.drafts.find(d=>d.number===Number(single[1]));
        if (!draft) return res.writeHead(404).end(JSON.stringify({message:'Not Found'}));
        if (body.title!==undefined) draft.title=body.title;
        if (body.body!==undefined) draft.body=body.body;
        draft.updated=new Date().toISOString().replace(/\.\d{3}Z$/u,'Z');
        json(res,issue(api,draft,current));
      });
      return;
    }
    if (single) {
      const draft=state.drafts.find(d=>d.number===Number(single[1]));
      return draft?json(res,issue(api,draft,current)):res.writeHead(404).end(JSON.stringify({message:'Not Found'}));
    }
    const comments=new RegExp('^'+repo+'/issues/(\\d+)/comments$','u').exec(url.pathname);
    const located=(row:ReturnType<typeof comment>)=>({...row,issue_url:row.issue_url.replace('/repos/'+owner+'/'+name+'/','/repos/'+owner+'/'+current+'/')});
    if (comments) return paged(res,url,(state.comments.get(Number(comments[1]))??[]).map(located));
    const oneComment=new RegExp('^'+repo+'/issues/comments/(\\d+)$','u').exec(url.pathname);
    if (oneComment) {
      const found=[...state.comments.values()].flat().find(row=>row.id===Number(oneComment[1]));
      return found?json(res,located(found)):res.writeHead(404).end(JSON.stringify({message:'Not Found'}));
    }
    res.writeHead(404).end(JSON.stringify({message:'Not Found'}));
  });
  state.comments.set(2,[comment(api,2,7001,'Пересчитали **12** паллет'),comment(api,2,7002,'Нашли расхождение в ячейке C-14',planner)]);
  return {api,state};
}
