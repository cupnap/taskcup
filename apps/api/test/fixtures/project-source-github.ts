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

type Draft={number:number;title:string;body:string|null;state?:'open'|'closed';reason?:string|null;parent?:number;children?:number;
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
    parent_issue_url:draft.parent?repo+'/issues/'+draft.parent:null,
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

const projectFields={repository:{projectsV2:{nodes:[{id:'PVT_77',title:'Roadmap',closed:false,fields:{nodes:[
  {id:'PVTF_title',name:'Title',dataType:'TITLE'},
  {id:'PVTSSF_status',name:'Status',dataType:'SINGLE_SELECT',options:[{id:'f75ad846',name:'Todo'},{id:'47fc9ee4',name:'In review'}]},
  {id:'PVTF_estimate',name:'Estimate',dataType:'NUMBER'},
]}}]}}};
export const projectValues:Record<number,unknown>={2:{projectItems:{nodes:[{fieldValues:{nodes:[
  {text:'Пересчитать остатки',field:{id:'PVTF_title'}},
  {optionId:'47fc9ee4',name:'In review',field:{id:'PVTSSF_status'}},
  {number:3,field:{id:'PVTF_estimate'}},
  {},
]}}]}}};

export type GitHubFixtureState={
  drafts:Draft[];reply?:{status:number;headers?:Record<string,string>;body?:unknown};graphqlErrors?:{type:string;message:string}[];
  requests:{path:string;query:URLSearchParams}[];pageSize:number;afterPage?:(page:number)=>void;
  comments:Map<number,ReturnType<typeof comment>[]>;hiddenRepository:boolean;
  // A renamed repository answers its old path with 301 to /repositories/{id}: https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#follow-redirects
  renamedTo?:string;
  // GraphQL answers what it can and lists the rest in errors with a path: https://docs.github.com/en/graphql/guides/forming-calls-with-graphql
  closedProject?:boolean;missingIssues?:number[];
  // Classic tokens list their scopes in X-OAuth-Scopes; fine-grained tokens send no such header.
  scopes?:string;permissions?:Partial<typeof repository.permissions>;writes:{method:string;path:string;body:unknown}[];
};

export async function githubFixture(t:TestContext) {
  const state:GitHubFixtureState={drafts:standardDrafts(),requests:[],pageSize:50,comments:new Map(),hiddenRepository:false,writes:[]};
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
        const {query}=JSON.parse(raw) as {query:string};
        if (query.includes('projectsV2(')) {
          if (!state.closedProject) return json(res,{data:projectFields});
          return json(res,{data:{repository:{projectsV2:{nodes:[...projectFields.repository.projectsV2.nodes,null]}}},errors:[{type:'FORBIDDEN',
            path:['repository','projectsV2','nodes',1],locations:[{line:1,column:80}],
            message:'Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.'}]});
        }
        const aliases=[...query.matchAll(/(i\d+):issue\(number:(\d+)\)/gu)];
        const missing=aliases.filter(([,,number])=>state.missingIssues?.includes(Number(number)));
        const issues=Object.fromEntries(aliases.map(([,alias,number])=>[alias,missing.some(row=>row[1]===alias)?null:projectValues[Number(number)]??{projectItems:{nodes:[]}}]));
        json(res,{data:{repository:issues},...missing.length&&{errors:missing.map(([,alias,number])=>({type:'NOT_FOUND',path:['repository',alias],
          locations:[{line:1,column:40}],message:'Could not resolve to an Issue with the number of '+number+'.'}))}});
      });
      return;
    }
    if (url.pathname==='/user/repos') return paged(res,url,[repository]);
    if ((url.pathname===repo || url.pathname==='/repositories/'+repository.id) && req.method==='GET')
      return json(res,{...renamed,permissions:{...repository.permissions,...state.permissions}});
    if (url.pathname==='/orgs/'+owner+'/issue-types') return json(res,issueTypes);
    if (state.hiddenRepository && url.pathname.startsWith(repo)) return res.writeHead(404,{'content-type':'application/json'})
      .end(JSON.stringify({message:'Not Found',documentation_url:'https://docs.github.com/rest',status:'404'}));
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
