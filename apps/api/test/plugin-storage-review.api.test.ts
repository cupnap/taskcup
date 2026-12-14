import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test,type TestContext} from 'node:test';
import {issueFixture,rejected,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';

type Operation={id:string;status:string;errorCode:string|null};
type RecordItem={key:string;value:Record<string,unknown>;revision:string};
type EntityPage={items:RecordItem[];nextCursor:string|null};

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  let credential:{installationId:string;apiToken:string}|undefined;
  const server=createServer(async (req,res)=>{
    const parts:Buffer[]=[];
    for await (const part of req as AsyncIterable<Buffer>) parts.push(part);
    const data=JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (data.apiToken) credential=data;
    res.writeHead(204).end();
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const baseUrl='http://127.0.0.1:'+address.port;
  function install(key:string,version:string,extensions:Record<string,unknown>,expectedVersion?:string) {
    return f.request(f.admin,'/admin/plugins','POST',{
      manifest:{schemaVersion:1,kind:'remote',key,name:'Учёт отгрузок',version,author:'Склад',description:'Накладные',
        scopes:['read'],events:[],modules:[],baseUrl,...extensions},
      consent:true,expectedVersion,
    });
  }
  async function activate(submission:Promise<Response>) {
    const operation=await response<Operation>(await submission,202);
    const result=await until(async()=>{
      const item=await response<Operation>(await f.request(f.admin,'/admin/plugins/operations/'+operation.id),200);
      return item.status==='pending'?undefined:item;
    },'plugin activated');
    assert.equal(result.status,'done',result.errorCode??'');
    assert.ok(credential);
    return credential;
  }
  function app(token:string,path:string,method:string,body?:unknown) {
    return fetch(f.base+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body)});
  }
  return {...f,install,activate,app};
}

const shipment=(attributes:Record<string,string>,indexes=[{key:'by-route',fields:['route','weight']}],migration?:unknown)=>({
  key:'shipment',attributes,indexes,...(migration?{migration}:{}),
});

test('evolves populated entities and removes fields only by an explicit release migration',async t=>{
  const f=await fixture(t);
  const fields={route:'string',weight:'float',note:'string'};
  const key='shipping-entity-migrations';
  const first=await f.activate(f.install(key,'1.0.0',{entities:[shipment(fields)]}));
  const route='/plugins/entities/shipment/waybill-42';
  const prior=await response<RecordItem>(await f.app(first.apiToken,route,'PUT',{value:{route:'Севилья — Вена',weight:12.5,note:'Срочный'}}),200);
  const added=await f.activate(f.install(key,'1.1.0',{entities:[shipment({...fields,carrier:'string'})]},'1.0.0'));
  assert.deepEqual(await response(await f.app(added.apiToken,route,'GET'),200),prior);
  const next=shipment({route:'string',weight:'float',carrier:'string'},[
    {key:'by-route',fields:['route','weight']},{key:'by-weight',fields:['weight']},
  ]);
  await rejected(await f.install(key,'1.2.0',{entities:[next]},'1.1.0'),409,'PLUGIN_ENTITY_SCHEMA_BUSY');
  const removed=await f.activate(f.install(key,'1.2.0',{entities:[{...next,migration:{fromVersion:'1.1.0',removeAttributes:['note']}}]},'1.1.0'));
  const current=await response<RecordItem>(await f.app(removed.apiToken,route,'GET'),200);
  assert.deepEqual(current.value,{route:'Севилья — Вена',weight:12.5});
  assert.notEqual(current.revision,prior.revision);
  const reindexed=await response<EntityPage>(await f.app(removed.apiToken,'/plugins/entities/shipment/query','POST',{
    index:'by-weight',where:{operator:'gt',value:10},
  }),200);
  assert.deepEqual(reindexed.items,[current]);
  await rejected(await f.app(removed.apiToken,route,'PUT',{value:current.value,revision:prior.revision}),409,'PLUGIN_ENTITY_CHANGED');
});

test('queries index prefixes and numeric ranges in ordered cursor pages',async t=>{
  const f=await fixture(t);
  const install=await f.activate(f.install('shipping-entity-indexes','1.0.0',{entities:[shipment({route:'string',weight:'float'})]}));
  const records=[['s1','Севилья — Вена',-12.5],['s2','Севилья — Вена',-3],['s3','Севилья — Вена',2],['s4','Севилья — Вена',10],
    ['s5','Севилья — Руан',10],['s6','Потсдам — Руан',2],['s7','Севилья — Вена',10]] as const;
  const base='/plugins/entities/shipment/';
  for(const [key,route,weight] of records)
    await response(await f.app(install.apiToken,base+key,'PUT',{value:{route,weight}}),200);
  const query=(body:unknown)=>f.app(install.apiToken,base+'query','POST',body);
  const exact=await response<EntityPage>(await query({index:'by-route',matches:['Севилья — Вена',10]}),200);
  assert.deepEqual(exact.items.map(record=>record.key),['s4','s7']);
  const prefix=await response<EntityPage>(await query({index:'by-route',where:{operator:'beginsWith',value:'Севилья — Р'}}),200);
  assert.deepEqual(prefix.items.map(record=>record.key),['s5']);
  const filter={index:'by-route',matches:['Севилья — Вена'],where:{operator:'between',lower:-3,upper:10},direction:'desc',limit:2};
  const page=await response<EntityPage>(await query(filter),200);
  assert.deepEqual(page.items.map(v=>v.key),['s7','s4']);
  const tail=await response<EntityPage>(await query({...filter,cursor:page.nextCursor}),200);
  assert.deepEqual(tail.items.map(v=>v.key),['s3','s2']);
  await response(await query({...filter,matches:['Потсдам — Руан'],cursor:page.nextCursor}),400);
  await response(await query({...filter,where:{operator:'beginsWith',value:'-3'}}),400);
  await response(await f.request(f.member,base+'query','POST',filter),403);
});

test('administrator quotas are revision checked and shared by KV, entities and objects',async t=>{
  const f=await fixture(t);
  const key='shipping-quotas';
  const install=await f.activate(f.install(key,'1.0.0',{entities:[shipment({route:'string',weight:'float'})],
    objectStore:{key:'waybills',storageClass:'standard'}}));
  const path='/admin/plugins/'+key+'/storage-quota';
  await response(await f.request(f.member,path),403);
  const quota=await response<{revision:number;bytes:number;sqlBytes:number}>(await f.request(f.admin,path),200);
  const setting={bytes:300,sqlBytes:quota.sqlBytes,revision:quota.revision};
  const adjusted=await response<typeof quota>(await f.request(f.admin,path,'PUT',setting),200);
  assert.equal(adjusted.bytes,300);
  await rejected(await f.request(f.admin,path,'PUT',setting),409,'PLUGIN_STORAGE_CHANGED');
  const kv='/plugins/storage/window';
  await response(await f.app(install.apiToken,kv,'PUT',{value:'Окно доставки: '+'ж'.repeat(60)}),204);
  const entity='/plugins/entities/shipment/x-2';
  await rejected(await f.app(install.apiToken,entity,'PUT',{value:{route:'Линия '+ 'я'.repeat(90),weight:2}}),413,'PLUGIN_STORAGE_QUOTA');
  await response(await f.app(install.apiToken,kv,'DELETE'),204);
  await response(await f.app(install.apiToken,entity,'PUT',{value:{route:'Линия '+'я'.repeat(90),weight:2}}),200);
  const object=new FormData();
  object.set('file',new Blob(['Сохранённая транспортная накладная: '+'Ж'.repeat(80)]),'waybill.txt');
  const upload=()=>fetch(f.base+'/plugins/objects/waybill.txt',{method:'PUT',body:object,
    headers:{authorization:'Bearer '+install.apiToken,'if-none-match':'*'}});
  await rejected(await upload(),413,'PLUGIN_STORAGE_QUOTA');
  await response(await f.request(f.admin,path,'PUT',{...adjusted,bytes:2*1024*1024}),200);
  await response(await upload(),200);
  for (const key of ['invoice.zip','packing-list.zip']) {
    const file=new FormData();
    file.set('file',new Blob([new Uint8Array(600*1024)]),key);
    await response(await fetch(f.base+'/plugins/objects/'+key,{method:'PUT',body:file,
      headers:{authorization:'Bearer '+install.apiToken,'if-none-match':'*'}}),200);
  }
});

const create={version:1,steps:[{operation:'createTable',table:'delivery',primaryKey:'ref',
  columns:{ref:'text',weight:'number'}}]};
const extend={version:2,steps:[{operation:'addColumn',table:'delivery',column:'carrier',type:'text'}]};

test('plugin SQL migrations and queries stay private to each installation',async t=>{
  const f=await fixture(t);
  const sql='/plugins/sql/query';
  const sqlStore={migrations:[create]};
  const a=await f.activate(f.install('warehouse-north','1.0.0',{sqlStore}));
  const b=await f.activate(f.install('warehouse-south','1.0.0',{sqlStore}));
  const {rows:schemas}=await f.db.pool.query<{name:string}>(`
    SELECT stored.name FROM plugin_sql_namespaces stored JOIN pg_namespace n ON n.nspname=stored.name
    WHERE stored.installation_id=ANY($1::uuid[]) AND n.nspowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)`,
  [[a.installationId,b.installationId]]);
  assert.equal(new Set(schemas.map(schema=>schema.name)).size,2);
  const run=(token:string,input:{operation:string;[key:string]:unknown})=>
    f.app(token,input.operation==='select'?sql:'/plugins/sql/mutations','POST',input);
  const insert={operation:'insert',table:'delivery',row:{ref:'Паллет №642',weight:12.5}};
  const select={operation:'select',table:'delivery',where:{weight:{operator:'gte',value:1}}};
  await response(await run(a.apiToken,insert),200);
  assert.deepEqual((await response<{rows:unknown[]}>(await run(a.apiToken,select),200)).rows,[insert.row]);
  assert.deepEqual((await response<{rows:unknown[]}>(await run(b.apiToken,select),200)).rows,[]);
  await response(await run(b.apiToken,{...select,table:'public.users'}),400);
  await response(await run(b.apiToken,{...select,table:'users'}),404);
  await response(await f.app(b.apiToken,sql,'POST',{query:'RESET ROLE; SELECT * FROM users'}),400);
  await response(await f.request(f.admin,sql,'POST',select),403);
  const updated=await f.activate(f.install('warehouse-north','1.1.0',{sqlStore:{migrations:[create,extend]}},'1.0.0'));
  const values=await response<{rows:unknown[]}>(await run(updated.apiToken,select),200);
  assert.deepEqual(values.rows,[{...insert.row,carrier:null}]);
  await response(await run(a.apiToken,select),401);
  const settingPath='/admin/plugins/warehouse-north/storage-quota';
  const quota=await response<{revision:number;bytes:number;sqlBytes:number}>(await f.request(f.admin,settingPath),200);
  await response(await f.request(f.admin,settingPath,'PUT',{...quota,sqlBytes:0}),200);
  await rejected(await run(updated.apiToken,{...insert,row:{...insert.row,ref:'Паллет №643'}}),413,'PLUGIN_SQL_QUOTA');
  assert.deepEqual(await response(await run(updated.apiToken,select),200),values);
  for (const key of ['warehouse-north','warehouse-south'])
    await response(await f.request(f.admin,'/admin/plugins/'+key,'DELETE',{confirm:true}),202);
  await until(async()=>(await f.db.pool.query('SELECT 1 FROM pg_namespace WHERE nspname=ANY($1::text[])',
    [schemas.map(schema=>schema.name)])).rowCount===0?true:undefined,'installation schemas dropped');
});
