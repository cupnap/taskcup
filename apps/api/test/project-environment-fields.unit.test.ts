import assert from 'node:assert/strict';
import {test} from 'node:test';
import {jiraFieldValues,jiraFields} from '../src/modules/peer-sync/providers/jira-environment-fields';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import type {SourceField} from '../src/modules/peer-sync/project-environment';

const docs='https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/';
const native='com.atlassian.jira.plugin.system.customfieldtypes:';
const service='com.pyxis.greenhopper.jira:';
const project={id:'10000',key:'SHOP',name:'Warehouse'};
const context={baseUrl:'https://warehouse.example',projectKey:'SHOP'};

test(docs+'#api-rest-api-3-field-search-get maps native, managed and app schemas across pages',async()=>{
  const keys=['textfield','textarea','float','datepicker','datetime','select','multiselect','cascadingselect',
    'multicheckboxes','radiobuttons','userpicker','multiuserpicker','grouppicker','multigrouppicker','labels','url','version','multiversion','project'];
  const values=keys.map((type,i)=>({id:'customfield_'+(10000+i),name:'Одно имя',schema:{custom:native+type,customId:10000+i,
    type:type.startsWith('multi')?'array':'string'}}));
  const managed=['gh-sprint','gh-epic-link','gh-lexo-rank'].map((type,i)=>({id:'customfield_'+(20000+i),name:'Campo',
    schema:{custom:service+type,customId:20000+i,type:'any'}}));
  const pages=[values,[...managed,{id:'customfield_30000',name:'Cargo',schema:{type:'string',custom:'vendor:multiselect'}}]];
  let read=0;
  const transport={readPage:async(path:string)=>{
    const query=new URL(path,context.baseUrl).searchParams;
    assert.equal(query.get('projectIds'),project.id);
    assert.equal(query.get('startAt'),read===0?'0':String(values.length));
    return {status:200,headers:{},body:Buffer.from(JSON.stringify({startAt:read===0?0:values.length,
      isLast:read===1,values:pages[read++]}))};
  }} as PeerTransport;
  const result=await jiraFields(transport,project);
  assert.deepEqual(result.map(f=>f.kind).slice(0,keys.length),['text','paragraph','number','date','datetime','single','multiple',
    'cascade','checkboxes','radio','people','people','groups','groups','labels','url','versions','versions','project']);
  assert.deepEqual(result.slice(keys.length,-1).map(f=>f.service),['sprint','epic','rank']);
  assert.equal(result.at(-1)?.kind,'unknown');
  assert.equal(read,2);
});

test(docs+' keeps disabled user names, ADF, cascading identities and explicit null; omits withheld fields',()=>{
  const fields:SourceField[]=[
    {id:'body',name:'Body',kind:'paragraph',global:true},{id:'choice',name:'Choice',kind:'cascade',global:false},
    {id:'reviewer',name:'Reviewer',kind:'people',global:true},{id:'hidden',name:'Hidden',kind:'text',global:false,readable:false},
    {id:'missing',name:'Missing',kind:'text',global:false},{id:'empty',name:'Empty',kind:'date',global:false},
    {id:'app',name:'Cargo',kind:'unknown',global:true}];
  const result=jiraFieldValues({body:{type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'Партия'}]}]},
    choice:{id:'10',value:'Цвет',child:{id:'11',value:'Белый'}},reviewer:{accountId:'archived',displayName:'Former planner',active:false},
    hidden:'never copy',empty:null,app:{value:'Stored text',internal:'private details'}},{fields},context).fields;
  assert.ok(result);
  assert.equal((result.body as {text:string}).text,'Партия');
  assert.deepEqual(result.choice,[{id:'10',name:'Цвет'},{id:'11',name:'Белый'}]);
  assert.deepEqual(result.reviewer,{id:'archived',name:'Former planner',active:false});
  assert.equal(result.empty,null);
  assert.equal(result.app,'Stored text');
  assert.ok(!Object.hasOwn(result,'hidden')&&!Object.hasOwn(result,'missing'));
});

test('https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/ preserves the documented scalar and picker values',()=>{
  const option={id:'124',value:'Шёлк'};
  const version={id:'20001',name:'Winter',archived:true};
  const group={groupId:'g-5',name:'Reviewers'};
  const user={accountId:'712020:archived',displayName:'Former planner',active:false};
  const person={id:user.accountId,name:user.displayName,active:false};
  const samples:[SourceField['kind'],unknown,unknown][]=[
    ['text','零','零'],['number',0,0],['date','2025-03-16','2025-03-16'],
    ['datetime','2025-03-16T00:15:30.000+0300','2025-03-15T21:15:30.000Z'],
    ['single',option,{id:'124',name:'Шёлк'}],['multiple',[option],[{id:'124',name:'Шёлк'}]],
    ['checkboxes',[option],[{id:'124',name:'Шёлк'}]],['radio',option,{id:'124',name:'Шёлк'}],
    ['people',[user],[person]],['groups',[group],[{id:'g-5',name:'Reviewers'}]],
    ['labels',['срочно','W27'],['срочно','W27']],['url','https://docs.example/item','https://docs.example/item'],
    ['versions',[version],[{id:'20001',name:'Winter'}]],['project',project,{id:project.id,name:project.name}],
    ['unknown',{internal:'withheld'},undefined],
  ];
  const fields=samples.map(([kind],i)=>({id:String(i),name:'Campo',global:false,kind}));
  const raw=Object.fromEntries(samples.map(([,input],i)=>[String(i),input]));
  const result=jiraFieldValues(raw,{fields},context).fields!;
  for (const [i,[kind,,expected]] of samples.entries()) assert.deepEqual(result[String(i)],expected,kind);
});
