import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {test,type TestContext} from 'node:test';
import {type Issue,type Page} from '@taskcup/shared';
import {subscribe,webhookReceiver,withWebhookEnv,until} from './fixtures/webhooks';
import {issueFixture,rejected,response} from './issues-fixture';

const localized=(ru:string,en:string)=>({ru,en});
const pluginKey='shipment-review';
const title=localized('Приёмка груза','Receiving shipment');
const moduleKey='receiving';
const view=[{kind:'badge',text:localized('Без значения','No value'),dataKey:'value',tone:'live'}];
const edit={label:localized('Код отправления','Shipment code'),
  description:localized('Код начинается с RU-.','The code starts with RU-.')};
const callData={values:{status:'На складе'},tables:{deliveries:[{place:'Севилья',packages:18}]}};
const fieldTypes=[
  {key:'code',title,kind:'text',view,edit,validation:{expression:{
    operator:'beginsWith',source:'value',operand:'RU-',message:localized('Укажите код с префиксом RU-.','Enter a code prefixed with RU-.'),
  }}},
  {key:'label-count',title:localized('Число меток','Label count'),kind:'number',
    valueExpression:{operator:'length',source:'issue.labels'}},
];
const manifest={schemaVersion:1,kind:'remote',key:pluginKey,version:'1.0.0',name:'Проверка отправления',
  author:'Склад',description:'Сверка полученных грузов',scopes:['read'],events:[]};

async function seedInstall(f:Awaited<ReturnType<typeof issueFixture>>,key:string,declarations:Record<string,unknown>) {
  const {rows:[account]}=await f.db.pool.query<{id:string}>(
    "INSERT INTO users(name,email,service_account) VALUES('Приёмка',$1,true) RETURNING id",[key+'@service.invalid']);
  const installation=randomUUID();
  await f.db.pool.query(
    'INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,project_ids) VALUES($1,$2,$3,true,$4,ARRAY[$5::uuid])',
    [installation,key,{...manifest,key,baseUrl:'https://test.example',modules:[],...declarations},account!.id,f.main.id]);
  return installation;
}

const originalField={key:'code',title,kind:'text'};

async function receiver(t:TestContext) {
  const calls:{path?:string;body:unknown;signed:boolean}[]=[];
  let unhealthy=false;
  const server=createServer(async (req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    calls.push({path:req.url,body,signed:typeof req.headers['x-taskcup-signature']==='string'});
    if (req.url?.startsWith('/lifecycle/')) return res.writeHead(204).end();
    if (unhealthy) return res.writeHead(503).end();
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(callData));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());}));
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return {calls,unavailable:()=>{unhealthy=true;},baseUrl:'http://127.0.0.1:'+address.port};
}

test('declarative plugin UI loads a table and submits a form scoped to a visible issue',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  const upstream=await receiver(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверить груз в Севильи'}),201);
  const module={key:moduleKey,slot:'issue.panel',title,uiData:'/receiving/data',
      uiActions:{approve:'/receiving/approve'},ui:[
        {kind:'heading',text:title,dataKey:'status'},
        {kind:'table',key:'deliveries',caption:title,columns:[{key:'place',label:localized('Город','City')},
          {key:'packages',label:localized('Места','Packages')}]},
        {kind:'form',key:'review',action:'approve',submit:localized('Принять груз','Accept shipment'),
          inputs:[{key:'comment',kind:'textarea',label:localized('Комментарий','Comment'),required:true}]},
      ]};
  const deployed={...manifest,baseUrl:upstream.baseUrl,modules:[{key:moduleKey,slot:module.slot,title,ui:[{kind:'heading',text:title}]}]};
  const installed=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{
    manifest:deployed,
    projectIds:[f.main.id],consent:true,
  }),202);
  const operation=await until(async()=>{
    const current=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+installed.id),200);
    return current.status==='pending'?undefined:current;
  },'Plugin installation did not finish',10000);
  assert.equal(operation.status,'done');
  await f.db.pool.query("UPDATE plugin_installations SET manifest=jsonb_set(manifest,'{modules}',$2) WHERE key=$1",
    [pluginKey,JSON.stringify([module])]);
  const context={projectId:f.main.id,issueId:issue.id,slot:'issue.panel'};
  const list=await response<Page<{installationId:string;version:string}>>(await f.request(f.member,
    '/plugins/modules?'+new URLSearchParams(context)),200);
  const item=list.items[0]!;
  const restricted=await response<Page<{uiCanInvoke?:false}>>(await f.request(f.viewer,
    '/plugins/modules?'+new URLSearchParams(context)),200);
  assert.equal(restricted.items[0]?.uiCanInvoke,false);
  const path='/plugins/ui/'+item.installationId+'/'+moduleKey;
  const body={context,version:item.version,kind:'data'};
  assert.deepEqual(await response(await f.request(f.member,path,'POST',body),200),callData);
  const action={...body,kind:'action',action:'approve',values:{comment:'Пломбы целы, 18 мест'}};
  await rejected(await f.request(f.viewer,path,'POST',action),403,'FORBIDDEN');
  assert.deepEqual(await response(await f.request(f.member,path,'POST',action),200),callData);
  const delivered=upstream.calls.at(-1);
  assert.equal(delivered?.path,'/receiving/approve');
  assert.equal(delivered.signed,true);
  assert.deepEqual(delivered.body,{kind:'action',installationId:item.installationId,moduleKey,
    version:item.version,context:{...context,accountId:f.member.id},action:'approve',values:action.values});
  await rejected(await f.request(f.member,path,'POST',{...action,values:{unexpected:'мусор'}}),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,path.replace(item.installationId,'garbage'),'POST',body),400,'INVALID_INPUT');
  const hidden=await response(await f.request(f.outsider,path,'POST',body),404);
  assert.deepEqual(hidden,await response(await f.request(f.outsider,path,'POST',{
    ...body,context:{...context,issueId:randomUUID()},
  }),404));
  assert.deepEqual(hidden,await response(await f.request(f.member,path,'POST',{...body,version:'0.9.9'}),404));
  upstream.unavailable();
  await rejected(await f.request(f.member,path,'POST',body),424,'PLUGIN_UI_UNAVAILABLE');
  await response(await f.request(f.admin,'/admin/plugins/preview','POST',{manifest:{...deployed,modules:[module]}}),201);
  const outboundBeforeDisable=upstream.calls.length;
  await f.db.pool.query('UPDATE plugin_installations SET enabled=false WHERE id=$1',[item.installationId]);
  assert.deepEqual(hidden,await response(await f.request(f.member,path,'POST',body),404));
  assert.equal(upstream.calls.length,outboundBeforeDisable);
});

test('app field descriptor, expression validation and computed values persist through core edits and TQL',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const installation=await seedInstall(f,pluginKey,{fieldTypes:[originalField]});
  const path='/projects/'+f.main.id+'/custom-fields';
  const create=(key:string,kind:string,name:string)=>f.request(f.admin,path,'POST',{
    name,kind,pluginType:{pluginKey,key},...(kind==='text' && {renderer:'plain'}),
  });
  const code=await response<{id:string}>(await create('code','text','Код отправления'),201);
  await f.db.pool.query('UPDATE customfield_definitions SET plugin_type=$2 WHERE id=$1',[code.id,{...fieldTypes[0],pluginKey}]);
  const shipment=(value:string)=>f.request(f.member,f.list,'POST',{title:'Проверить контейнеры',labels:['склад','отправлено'],
    extensions:{customFields:{[code.id]:value}}});
  await rejected(await shipment('EN-76354'),400,'PLUGIN_FIELD_INVALID');
  await f.db.pool.query("UPDATE plugin_installations SET manifest=jsonb_set(manifest,'{fieldTypes}',$2) WHERE id=$1",
    [installation,JSON.stringify(fieldTypes)]);
  const catalogue=await response<Page<{key:string;view?:unknown;edit?:unknown}>>(await f.request(f.admin,path+'/plugin-types'),200);
  const descriptor=catalogue.items.find(item=>item.key==='code');
  assert.deepEqual(descriptor?.view,view);
  assert.deepEqual(descriptor?.edit,edit);
  const prior=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сохранить прежнюю накладную',
    labels:['склад','отправлено','архив'],extensions:{customFields:{[code.id]:'RU-14000'}}}),201);
  const hook=await webhookReceiver(t,({reply})=>reply.writeHead(204).end());
  await subscribe(f,hook.url,{events:['customfields.values.backfilled']});
  const derived=await response<{id:string}>(await create('label-count','number','Счётчик меток'),201);
  await until(async()=>{
    const row=await response<Issue>(await f.request(f.viewer,'/issues/'+prior.key),200);
    const values=row.extensions?.customFields as Record<string,unknown>|undefined;
    return values?.[derived.id]===3 ? true : undefined;
  },'backfill calculated the existing issue',10000);
  const backfill=await until(()=>hook.requests.find(({body})=>body.event==='customfields.values.backfilled'),'bulk calculation webhook',10000);
  assert.deepEqual(backfill.body.objects,[{
    kind:'custom-field-definition',id:derived.id,projectId:f.main.id,operation:'backfilled',
  }]);
  const issue=await response<Issue>(await shipment('RU-76354'),201);
  assert.deepEqual(issue.extensions?.customFields,{[derived.id]:2,[code.id]:'RU-76354'});
  const patch='/issues/'+issue.key;
  await rejected(await f.request(f.member,patch,'PATCH',{extensions:{customFields:{[derived.id]:15}}}),400,'PLUGIN_FIELD_READ_ONLY');
  const edited=await response<Issue>(await f.request(f.member,patch,'PATCH',{labels:['склад']}),200);
  assert.deepEqual(edited.extensions?.customFields,{[derived.id]:1,[code.id]:'RU-76354'});
  const q=`cf[${derived.id}] = 1 ORDER BY cf[${derived.id}]`;
  const result=await response<Page<Issue>>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),200);
  assert.deepEqual(result.items.map(item=>item.id),[issue.id]);
});

test('issue form changes affect an app’s own field on edit and transition',async t=>{
  const f=await issueFixture(t);
  const installation=await seedInstall(f,pluginKey,{fieldTypes:[originalField]});
  const path='/projects/'+f.main.id+'/custom-fields';
  const code=await response<{id:string}>(await f.request(f.admin,path,'POST',{
    name:'Код отправления',kind:'text',pluginType:{pluginKey,key:'code'},
  }),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверить контейнеры'}),201);
  const rule={key:'lock-code',views:['create','edit','transition'],field:code.id,
    when:{field:'title',value:'Проверить контейнеры'},label:localized('Накладная','Consignment note'),readOnly:true};
  await f.db.pool.query("UPDATE plugin_installations SET manifest=manifest||jsonb_build_object('uiModifications',$2::jsonb) WHERE id=$1",
    [installation,JSON.stringify([rule])]);
  await seedInstall(f,'receiving-foreign',{uiModifications:[{...rule,key:'foreign-modification'}]});
  const query=new URLSearchParams({view:'edit',projectId:f.main.id,issueTypeId:issue.typeId,issueId:issue.id});
  assert.deepEqual(await response(await f.request(f.member,'/plugins/ui-modifications?'+query),200),[rule]);
  query.set('view','transition');
  assert.deepEqual(await response(await f.request(f.member,'/plugins/ui-modifications?'+query),200),[rule]);
  await response(await f.request(f.outsider,'/plugins/ui-modifications?'+query),404);
});
