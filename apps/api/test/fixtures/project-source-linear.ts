import type {IncomingMessage} from 'node:http';
import type {TestContext} from 'node:test';
import {text} from 'node:stream/consumers';
import {linearEndpoints} from '../../src/modules/peer-sync/providers/linear-http';
import {localSourceServer} from './project-source-jira';

// Response shapes follow https://linear.app/developers/graphql and the public schema
// https://github.com/linear/linear/blob/master/packages/sdk/src/schema.graphql: only the selected fields are returned.
export const team={id:'0f3c4a8e-team-dock',key:'DOCK',name:'Docking'};
export const served='Mon, 06 Jan 2025 09:15:00 GMT';
export const created='2025-01-02T08:00:00.000Z';
export const updated='2025-01-03T10:30:00.000Z';
export const token='lin_api_fixture';
export const states=[
  {id:'state-backlog',name:'Backlog',type:'backlog'},
  {id:'state-progress',name:'In Progress',type:'started'},
  {id:'state-done',name:'Done',type:'completed'},
];
const cycle={id:'cycle-7',number:7,name:null,description:'Dock rollout',startsAt:'2025-01-01T00:00:00.000Z',endsAt:'2025-01-15T00:00:00.000Z',
  completedAt:null,isActive:true,isPast:false};
const milestone={id:'milestone-beta',name:'Beta',description:null,targetDate:'2025-02-01',status:'next'};
const roadmap={id:'project-gates',name:'Gates',description:'Gate automation',archivedAt:null};
const page=<T>(nodes:T[],endCursor:string|null=nodes.length?'cursor-end':null,hasNextPage=false)=>({nodes,pageInfo:{hasNextPage,endCursor}});

export type Person={id:string;name:string;email:string;active:boolean};
type Node={id:string;identifier:string;title:string;description:string|null;priority:number;estimate:number|null;dueDate:string|null;
  createdAt:string;updatedAt:string;trashed:boolean|null;stateId:string;parent:string|null;cycle:boolean;labels:string[];
  relations:{id:string;type:string;other:string}[];comments:Comment[];attachments:Attachment[];teamId?:string;assignee?:Person};
type Comment={id:string;body:string;createdAt:string;updatedAt:string};
type Attachment={id:string;title:string;subtitle:string|null;url:string;createdAt:string;updatedAt:string};

export const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');

export async function linearFixture(t:TestContext) {
  const state={
    budget:undefined as number|undefined,
    mode:'ok' as 'ok'|'ratelimited'|'unauthorized'|'authentication-error'|'forbidden',
    writes:[] as {id:unknown;input:Record<string,unknown>}[],
    authorization:[] as (string|undefined)[],uploadAuthorization:[] as (string|undefined)[],
    operations:[] as string[],issueFilters:[] as unknown[],
    alice:{id:'user-alice',name:'Alice Rowe',email:'alice@example.test',active:true} as Person,
    bob:{id:'user-bob',name:'Bob Stone',email:'bob@example.test',active:false} as Person,
    nodes:new Map<string,Node>(),estimation:'fibonacci' as 'fibonacci'|'notUsed',
  };
  const uploads=await localSourceServer(t,(req,res)=>{
    state.uploadAuthorization.push(req.headers.authorization);
    if (req.headers.authorization!==token) {res.writeHead(401).end();return;}
    // https://linear.app/developers/file-storage-authentication: uploads answer with their own content type.
    if (req.url?.endsWith('.png')) {res.writeHead(200,{'content-type':'image/png','content-length':pixel.length}).end(pixel);return;}
    res.writeHead(200,{'content-type':'text/plain; charset=utf-8','content-length':5}).end('cargo');
  });
  const fileUrl=uploads+'/acme/6f1d/manifest.txt';
  const issues:Node[]=[
    {id:'issue-1',identifier:'DOCK-1',title:'Automate dock gates',description:'Check **gate** sensors before [DOCK-3](https://linear.app/acme/issue/DOCK-3/align-schedules).',
      priority:2,estimate:3,dueDate:'2025-01-20',createdAt:created,updatedAt:updated,trashed:null,stateId:'state-progress',parent:null,cycle:true,
      labels:['gates','hardware'],relations:[{id:'relation-1',type:'blocks',other:'issue-3'}],
      comments:[{id:'comment-1',body:'Sensors arrive on *Monday*.',createdAt:created,updatedAt:created}],
      attachments:[{id:'attachment-file',title:'manifest.txt',subtitle:null,url:fileUrl,createdAt:created,updatedAt:created},
        {id:'attachment-link',title:'Pull request #42',subtitle:'Open by Alice Rowe',url:'https://github.com/acme/docks/pull/42',createdAt:created,updatedAt:created}]},
    {id:'issue-2',identifier:'DOCK-2',title:'Wire gate sensors',description:null,priority:0,estimate:null,dueDate:null,createdAt:created,updatedAt:updated,
      trashed:null,stateId:'state-backlog',parent:'issue-1',cycle:false,labels:[],relations:[],comments:[],attachments:[]},
    {id:'issue-3',identifier:'DOCK-3',title:'Align schedules',description:'',priority:4,estimate:1,dueDate:null,createdAt:created,updatedAt:updated,
      trashed:null,stateId:'state-done',parent:null,cycle:false,labels:[],relations:[],comments:[],attachments:[]},
    {id:'issue-4',identifier:'DOCK-4',title:'Calibrate north gate',description:'Nested sub-issue',priority:1,estimate:null,dueDate:null,createdAt:created,
      updatedAt:updated,trashed:null,stateId:'state-backlog',parent:'issue-2',cycle:false,labels:[],relations:[],comments:[],attachments:[]},
  ];
  for (const issue of issues) state.nodes.set(issue.id,issue);

  const person=(p:Person|null)=>p&&{id:p.id,name:p.name,email:p.email,active:p.active};
  const reference=(id:string)=>{
    const node=state.nodes.get(id)!;
    return {id:node.id,identifier:node.identifier};
  };
  const ancestor=(id:string|null,depth:number):unknown=>{
    if (!id) return null;
    const node=state.nodes.get(id)!;
    if (!depth) return {id:node.id};
    return {id:node.id,identifier:node.identifier,trashed:node.trashed,team:{id:node.teamId??team.id},parent:ancestor(node.parent,depth-1)};
  };
  const issueNode=(node:Node)=>{
    const status=states.find(s=>s.id===node.stateId)!;
    const inverse=[...state.nodes.values()].flatMap(other=>other.relations.filter(r=>r.other===node.id).map(r=>({id:r.id,type:r.type,issue:reference(other.id)})));
    return {id:node.id,identifier:node.identifier,title:node.title,description:node.description,priority:node.priority,estimate:node.estimate,
      dueDate:node.dueDate,createdAt:node.createdAt,updatedAt:node.updatedAt,trashed:node.trashed,team:{id:node.teamId??team.id},
      state:status,creator:person(state.alice),assignee:person(node.assignee??(node.id==='issue-1'?state.bob:null)),parent:ancestor(node.parent,4),
      cycle:node.cycle?{id:cycle.id}:null,project:node.id==='issue-1'?{id:roadmap.id}:null,projectMilestone:node.id==='issue-1'?{id:milestone.id}:null,
      labels:page(node.labels.map((name,index)=>({id:'label-'+index,name}))),
      relations:page(node.relations.map(r=>({id:r.id,type:r.type,relatedIssue:reference(r.other)}))),
      inverseRelations:page(inverse),
      comments:page(node.comments.map(c=>({id:c.id,body:c.body}))),attachments:page(node.attachments.map(a=>({id:a.id})))};
  };

  const answer=(operation:string,query:string,variables:Record<string,unknown>):unknown=>{
    const node=typeof variables.id==='string'?state.nodes.get(variables.id):undefined;
    switch (operation) {
      case 'LinearTeams': return {teams:page([team])};
      case 'LinearMembers': return {team:{members:page([person(state.alice),person(state.bob)])}};
      case 'LinearEnvironment': return {team:{id:team.id,cyclesEnabled:true,issueEstimationType:state.estimation,states:page(states),cycles:page([cycle]),
        projects:page([{...roadmap,projectMilestones:page([milestone])}])}};
      case 'LinearStates': return {team:{id:team.id,states:page(states)}};
      case 'LinearIssueIds': return {issues:page([...state.nodes.values()].map(n=>({id:n.id,trashed:n.trashed,team:{id:n.teamId??team.id}})))};
      case 'LinearIssues': {
        state.issueFilters.push(variables.filter);
        const changes=JSON.stringify(variables.filter).includes('updatedAt');
        const all=[...state.nodes.values()].filter(n=>!changes || Date.parse(n.updatedAt)>Date.parse(updated));
        if (changes) return {issues:page(all.map(issueNode))};
        // The first page is short, so that a small team has two of them.
        const number=variables.after===null?0:Number(/\d+$/u.exec(variables.after as string)![0]),size=Number(/issues\(first: (\d+)/u.exec(query)![1]);
        const start=number?2+(number-1)*size:0,end=number?start+size:2;
        return {issues:page(all.slice(start,end).map(issueNode),'cursor-page-'+(number+1),end<all.length)};
      }
      case 'LinearIssue': return {issue:node?issueNode(node):null};
      case 'LinearAncestors': return {issue:node?ancestor(node.id,5):null};
      case 'LinearIssueUpdate': {
        if (!node) return {issueUpdate:null};
        const input=variables.input as Record<string,unknown>;
        state.writes.push({id:variables.id,input});
        for (const field of ['title','description','dueDate'] as const) if (field in input) Object.assign(node,{[field]:input[field]});
        node.updatedAt=new Date().toISOString();
        return {issueUpdate:{success:true,issue:{id:node.id,title:node.title,description:node.description}}};
      }
      case 'LinearIssueDetails': {
        if (!node) return {issue:null};
        const owner={id:node.id,trashed:node.trashed,team:{id:node.teamId??team.id}};
        if (query.includes('comments(')) return {issue:{...owner,comments:page(node.comments.map(c=>({...c,user:person(state.alice)})))}};
        return {issue:{...owner,attachments:page(node.attachments.map(a=>({...a,creator:person(state.alice)})))}};
      }
      case 'LinearIssueTexts': {
        if (!node) return {issue:null};
        return {issue:{id:node.id,trashed:node.trashed,team:{id:node.teamId??team.id},description:node.description,createdAt:node.createdAt,
          creator:person(state.alice),comments:page(node.comments.map(c=>({id:c.id,body:c.body,createdAt:c.createdAt,user:person(state.alice)})))}};
      }
      case 'LinearAttachment': {
        const owner=[...state.nodes.values()].find(n=>n.attachments.some(a=>a.id===variables.id));
        const file=owner?.attachments.find(a=>a.id===variables.id);
        return {attachment:owner&&file?{id:file.id,url:file.url,issue:{id:owner.id,trashed:owner.trashed,team:{id:owner.teamId??team.id}}}:null};
      }
    }
    throw new Error('Unexpected operation '+operation);
  };

  const api=await localSourceServer(t,(req:IncomingMessage,res)=>{
    void (async()=>{
      state.authorization.push(req.headers.authorization);
      res.setHeader('Date',served);
      const json=(status:number,value:unknown,headers:Record<string,string>={})=>
        res.writeHead(status,{'content-type':'application/json; charset=utf-8',...headers}).end(JSON.stringify(value));
      if (req.method!=='POST' || req.url!=='/graphql') {json(404,{errors:[{message:'Not found'}]});return;}
      const body=JSON.parse(await text(req)) as {query:string;variables:Record<string,unknown>};
      const operation=/^\s*(?:query|mutation)\s+(\w+)/u.exec(body.query)?.[1]??'';
      state.operations.push(operation);
      // https://linear.app/developers/rate-limiting
      if (state.mode==='ratelimited' || state.budget!==undefined && state.budget--<=0) {
        json(429,{errors:[{message:'Rate limit exceeded',extensions:{code:'RATELIMITED'}}]},
          {'Retry-After':'17','X-RateLimit-Requests-Limit':'1500','X-RateLimit-Requests-Remaining':'0','X-RateLimit-Requests-Reset':String(Date.parse(served)+60_000)});
        return;
      }
      if (state.mode==='unauthorized' || req.headers.authorization!==token) {
        json(401,{errors:[{message:'Authentication required, not authenticated',extensions:{code:'AUTHENTICATION_ERROR',type:'authentication error',userPresentableMessage:'You need to authenticate.'}}]});
        return;
      }
      if (state.mode==='authentication-error') {
        json(400,{errors:[{message:'Authentication required, not authenticated',extensions:{type:'authentication error',userPresentableMessage:'You need to authenticate.'}}]});
        return;
      }
      if (state.mode==='forbidden') {
        json(400,{errors:[{message:'Forbidden',extensions:{code:'FORBIDDEN',type:'forbidden',userPresentableMessage:'You don\'t have permission to update this issue.'}}]});
        return;
      }
      const data=answer(operation,body.query,body.variables??{});
      if (data && typeof data==='object' && Object.values(data).every(v=>v===null)) {
        json(200,{data:null,errors:[{message:'Entity not found: Issue',extensions:{type:'invalid input',userPresentableMessage:'Could not find referenced Issue.'}}]});
        return;
      }
      json(200,{data});
    })().catch(error=>{res.destroy(error as Error);});
  });
  t.mock.method(linearEndpoints,'api',()=>api+'/graphql');
  t.mock.method(linearEndpoints,'uploads',()=>[uploads]);
  return {state,api,uploads,fileUrl,cycle,milestone,roadmap,pixel};
}
