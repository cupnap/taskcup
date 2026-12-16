import assert from 'node:assert/strict';
import {test} from 'node:test';
import {jiraAgileEnvironment,jiraSprints,jiraSprintValues} from '../src/modules/peer-sync/providers/jira-environment-sprints';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import type {SourceEnvironment} from '../src/modules/peer-sync/project-environment';

const sprint={id:37,name:'Первый цикл',state:'closed',startDate:'2015-04-11T15:22:00.000+10:00',
  endDate:'2015-04-20T01:22:00.000+10:00',completeDate:'2015-04-20T11:04:00.000+10:00',goal:'Сверка'};
const env:SourceEnvironment={fields:[{id:'customfield_51',name:'Цикл',kind:'unknown',service:'sprint',global:true},
  {id:'customfield_64',name:'Ordre',kind:'text',service:'rank',global:true}]};
const page=(startAt:number,values:unknown[],isLast=true)=>({startAt,values,isLast,maxResults:50});

test('https://developer.atlassian.com/cloud/jira/software/rest/api-group-board/ discovers paginated visible sprints once per board',async()=>{
  const paths:string[]=[];
  const readAgilePage=async(path:string)=>{
    const u=new URL(path,'https://source.example');
    paths.push(u.pathname);
    const start=Number(u.searchParams.get('startAt'));
    const p=u.pathname==='/board'?page(start,[{id:5,type:'scrum',location:{projectId:13}}]):
      start? page(start,[{id:72,name:'Planning',state:'future'}]):page(0,[sprint],false);
    return {status:200,headers:{},body:Buffer.from(JSON.stringify(p))};
  };
  const rows=await jiraSprints({readAgilePage} as unknown as PeerTransport,{id:'13',key:'SHOP',name:'Store'});
  assert.deepEqual(rows,[{...sprint,id:'37'},{id:'72',name:'Planning',state:'future'}]);
  assert.deepEqual(paths,['/board','/board/5/sprint','/board/5/sprint']);
});

test('https://developer.atlassian.com/cloud/jira/software/rest/intro/ reads typed sprint and rank through field identities; missing fields remain absent',()=>{
  const raw={customfield_51:[sprint],customfield_64:'0|i00000:',Rank:'private',Sprint:[{id:86}]};
  const item=jiraSprintValues(raw,env);
  assert.deepEqual(item.sprints,['37']);
  assert.equal(item.rank,'0|i00000:');
  assert.deepEqual(jiraSprintValues({Rank:'private'},env),{});
  assert.deepEqual(jiraSprintValues({customfield_51:null},env).sprints,[]);
});

test('https://developer.atlassian.com/cloud/jira/software/rest/api-group-board/ retains Retry-After and accepts old grants with visible inline sprints',async()=>{
  const project={id:'13',key:'SHOP',name:'Store'};
  const source=(status:number)=>({readAgilePage:async()=>({status,headers:{'retry-after':'120'},body:Buffer.alloc(0)})}) as unknown as PeerTransport;
  await assert.rejects(jiraSprints(source(429),project),{reason:'retry',retryAfterMs:120000});
  await assert.rejects(jiraSprints(source(401),project),{reason:'authorization'});
  assert.deepEqual(await jiraSprints(source(403),project),[]);
  assert.deepEqual(jiraSprintValues({customfield_51:[sprint]},env).sprintDefinitions,[{...sprint,id:'37'}]);
  assert.deepEqual(jiraSprintValues({customfield_51:[{name:'removed'}]},env),{});
});

test('https://developer.atlassian.com/cloud/jira/software/rest/api-group-board/#api-rest-agile-1-0-board-boardid-configuration-get identifies legacy point estimates from the board field ID',async()=>{
  const paths:string[]=[];
  const project={id:'13',key:'SHOP',name:'Store'};
  const transport={readAgilePage:async(path:string)=>{
    const {pathname}=new URL(path,'https://source.example');
    paths.push(pathname);
    const data=pathname.endsWith('/configuration')?{estimation:{type:'field',field:{fieldId:'customfield_8',displayName:'Plan'}}}:
      page(0,pathname==='/board'?[{id:5,type:'scrum'}]:[]);
    return {status:200,headers:{},body:Buffer.from(JSON.stringify(data))};
  }} as unknown as PeerTransport;
  const fields:NonNullable<SourceEnvironment['fields']>=[{id:'customfield_7',name:'Story points',kind:'number',global:true},
    {id:'customfield_8',name:'План',kind:'number',global:true}];
  const result=await jiraAgileEnvironment(transport,project,fields);
  assert.deepEqual(result.fields.map(f=>f.service),[undefined,'estimate']);
  assert.equal(paths.filter(p=>p.endsWith('configuration')).length,1);
});
