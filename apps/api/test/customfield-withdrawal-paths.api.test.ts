import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board,CustomFieldDefinition,Dashboard,FormTemplate,Issue,IssueForm,Plan,WebhookDelivery,Page} from '@taskcup/shared';
import {withdrawProjectFields} from '../src/modules/customfields';
import {until,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';
import {issueToolClient} from './mcp-issues-client';
import {issueFixture,response} from './issues-fixture';

const seal='ПЛОМБА-7741',tag='Холодный ряд',name='Номер пломбы',group='Ряд хранения',day=new Date(Date.now()-3*86_400_000).toISOString().slice(0,10);

// Wherever Taskcup shows the value, the name or the options of a field, or finds and counts issues by it.
test('a withdrawn field is out of sight on every path that reads fields, and back on all of them when it returns',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t),receiver=await webhookReceiver(t,({reply})=>reply.writeHead(204).end()),main='/projects/'+f.main.id;
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const create=<T>(path:string,body:object)=>f.request(f.admin,path,'POST',body).then(reply=>response<T>(reply,201));
  const field=(body:object)=>create<CustomFieldDefinition>(main+'/custom-fields',body);
  const text=await field({name,kind:'text'}),rows=await field({name:group,kind:'multiselect',options:[tag,'Тёплый ряд']}),date=await field({name:'Срок годности',kind:'date'});
  const hook=await create<{item:{id:string}}>(main+'/webhooks',{name:'Учёт пломб',url:receiver.url,events:['issue.updated']});
  const issue=await create<Issue>(f.list,{title:'Принять контейнер',assigneeId:f.member.id,extensions:{customFields:{[text.id]:'ПЛОМБА-0001',[rows.id]:[rows.options[0]!.id],[date.id]:day}}});
  await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{extensions:{customFields:{[text.id]:seal}}}),200);

  const board=await create<Board>(main+'/boards',{name:'Приёмка',kind:'kanban'}),cards='/boards/'+board.id;
  await response(await f.request(f.admin,cards,'PATCH',{name:board.name,version:board.version,swimlanes:'none',
    columns:board.columns.map(column=>({...column,backlog:false})),
    presentation:{cardLayout:{board:[text.id],backlog:[]},detail:{fields:[text.id],tabs:['description']}}}),200);
  const plan=await create<Plan>('/plans',{name:'Хранение',sources:[{kind:'project',id:f.main.id}],access:'authenticated'});
  const dashboard=await create<Dashboard>('/dashboards',{name:'Сроки',share:{kind:'all'},widgets:[
    {kind:'timeSince',days:14,interval:'day',dateField:'cf['+date.id+']'},{kind:'distribution',chart:'bar',field:'cf['+rows.id+']'}]
    .map(widget=>({id:randomUUID(),column:0,source:{kind:'tql',q:'project = '+f.main.key},...widget}))});
  const answer=randomUUID(),form=await create<FormTemplate>(main+'/forms',{name:'Осмотр',typeId:issue.typeId,fields:[
    {id:randomUUID(),label:'Тема',kind:'text',mapping:'title',required:true},{id:answer,label:'Пломба',kind:'text',mapping:{customFieldId:text.id}}]});
  await create<IssueForm>('/issues/'+issue.key+'/forms',{templateId:form.id,version:form.version});
  const rule=await create<{id:string}>(main+'/automation/rules',{name:'Отметка о пломбе',trigger:{kind:'manual'},notifyOnError:false,
    steps:[{kind:'comment',body:'Итог: {{issue.customFields.'+text.id+'}}.'}]});
  const tool=await issueToolClient(f,f.admin,['read'],false);

  const read=async(path:string)=>(await f.request(f.admin,path)).text();
  const query=(q:string,more:object={})=>'?'+new URLSearchParams({q:'project = '+f.main.key+' AND '+q,...more});
  const everything=(format:string)=>read('/query/export'+query('key = '+issue.key,{format,fields:'all'}));
  const counted=(path:string)=>read(path).then(body=>/"count":1\b/u.test(body)?seal:body);
  const rest='/../rest/api/3';
  const found=(body:string)=>body.includes(issue.key)?seal:'';
  const paths:Record<string,()=>Promise<string>>={
    card:()=>read('/issues/'+issue.key),
    'board card':()=>read(cards+'/cards'),
    'board card details':()=>read(cards+'/cards/'+issue.id+'/detail'),
    'issue list':()=>read('/query/search'+query('key = '+issue.key,{columns:'key,cf['+text.id+']'})),
    'search by value':()=>read('/query/search'+query('cf['+text.id+'] ~ "ПЛОМБА"')).then(found),
    'search by absence':()=>read('/query/search'+query('cf['+text.id+'] IS NOT EMPTY')).then(found),
    'change search':()=>read('/query/search'+query('cf['+rows.id+'] = "'+tag+'"')).then(found),
    history:()=>read('/issues/'+issue.key+'/history'),
    catalogue:()=>read(main+'/custom-fields'),
    suggestions:()=>read('/query/suggestions?'+new URLSearchParams({prefix:'Номер'})),
    'value suggestions':()=>read('/query/suggestions?'+new URLSearchParams({field:'cf['+rows.id+']',prefix:''})),
    ...Object.fromEntries(['json','csv','excel-csv','xml','html','print-details'].map(format=>['export '+format,()=>everything(format)])),
    'public API issue':()=>read(rest+'/issue/'+issue.key+'?expand=names'),
    MCP:async()=>JSON.stringify(await tool('getIssue',{issueKey:issue.key})),
    'webhook journal':async()=>{
      const base=main+'/webhooks/'+hook.item.id+'/deliveries',page=JSON.parse(await read(base)) as Page<WebhookDelivery>;
      return (await Promise.all(page.items.map(row=>read(base+'/'+row.id)))).join('\n');
    },
    notifications:async()=>(await f.request(f.member,'/notifications')).text(),
    'form answers':()=>read('/issues/'+issue.key+'/forms'),
    'plan grouping':()=>read('/plans/'+plan.id+'/grouping-fields'),
    'plan items':()=>read('/plans/'+plan.id+'/items?'+new URLSearchParams({groupBy:'cf['+rows.id+']'})),
    'dashboard by date':()=>counted('/dashboards/'+dashboard.id+'/widgets/'+dashboard.widgets[0]!.id),
    'dashboard by value':()=>read('/dashboards/'+dashboard.id+'/widgets/'+dashboard.widgets[1]!.id),
    report:()=>counted(cards+'/reports?'+new URLSearchParams({kind:'timeSince',from:day,to:day,dateField:'cf['+date.id+']'})),
    automation:async()=>{
      await response(await f.request(f.admin,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
      const comments='/issues/'+issue.key+'/comments',written=await until(async()=>
        (JSON.parse(await read(comments)) as Page<{id:string;body:string}>).items[0],'the rule did not run');
      // Text a person or a rule wrote stays what it is, also where it repeats a value.
      await response(await f.request(f.admin,comments+'/'+written.id,'DELETE'),204);
      return written.body;
    },
  };
  await until(()=>receiver.requests.some(({body})=>JSON.stringify(body).includes(seal)),'the event was not delivered');
  const visible=async()=>{
    const open:string[]=[];
    for (const [path,body] of Object.entries(paths)) {
      const content=await body();
      if ([seal,tag,name,group].some(part=>content.includes(part))) open.push(path);
    }
    return open;
  };
  const withdraw=(fields:{id:string;hidden:boolean|null}[])=>f.db.transaction(tx=>withdrawProjectFields(tx,f.main.id,fields));
  assert.deepEqual(await visible(),Object.keys(paths));
  await withdraw([text,rows,date].map(({id})=>({id,hidden:true})));
  assert.deepEqual(await visible(),[]);
  await withdraw([]);
  assert.deepEqual(await visible(),[],'another connection of the project does not know the field');
  await withdraw([text,rows,date].map(({id})=>({id,hidden:null})));
  assert.deepEqual(await visible(),Object.keys(paths));
});

for (const by of ['name','id'] as const) test('a board, a filter and a gadget whose query has a hidden field by '+by+' stay open and find nothing by it',async t=>{
  const f=await issueFixture(t),main='/projects/'+f.main.id;
  const create=<T>(path:string,body:object)=>f.request(f.admin,path,'POST',body).then(reply=>response<T>(reply,201));
  const field=await create<CustomFieldDefinition>(main+'/custom-fields',{name,kind:'text'}),used=by==='name'?JSON.stringify(name):'cf['+field.id+']';
  const issue=await create<Issue>(f.list,{title:'Принять контейнер',extensions:{customFields:{[field.id]:seal}}});
  const filter=await create<{id:string;q:string}>('/query/filters',{name:'Пломбы',q:`project = ${f.main.key} AND ${used} = "${seal}" ORDER BY ${used}`,share:{kind:'all'}});
  const board=await create<Board>(main+'/boards',{name:'Пломбы',kind:'kanban',filterId:filter.id});
  const dashboard=await create<Dashboard>('/dashboards',{name:'Пломбы',share:{kind:'all'},
    widgets:[{id:randomUUID(),column:0,kind:'distribution',chart:'bar',field:'status',source:{kind:'filter',id:filter.id}}]});
  const paths=['/boards/'+board.id+'/cards','/query/search?'+new URLSearchParams({q:filter.q}),'/query/export?'+new URLSearchParams({filterId:filter.id,format:'json'}),'/dashboards/'+dashboard.id+'/widgets/'+dashboard.widgets[0]!.id];
  const found=async()=>Promise.all(paths.map(async path=>{
    const reply=await f.request(f.member,path),body=await reply.text();
    return [reply.status,/"count":[1-9]/u.test(body) || body.includes(issue.key)];
  }));
  const hide=(hidden:boolean|null)=>f.db.transaction(tx=>withdrawProjectFields(tx,f.main.id,[{id:field.id,hidden}]));
  assert.deepEqual(await found(),paths.map(()=>[200,true]));
  await hide(true);
  assert.deepEqual(await found(),paths.map(()=>[200,false]));
  const offered=await (await f.request(f.member,'/query/suggestions?prefix=')).text()+await (await f.request(f.member,'/../rest/api/3/jql/autocompletedata')).text();
  assert.ok(!offered.includes(name),'nothing offers the name');
  await hide(null);
  assert.deepEqual(await found(),paths.map(()=>[200,true]));
});
