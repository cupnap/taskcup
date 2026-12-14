import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {gzipSync} from 'node:zlib';
import {pluginQueryBodyBytes,type Issue,type Page} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';
import {seedPerfIssues} from '../src/seed-perf';

const pluginKey='delivery-insights';
const fieldType={
  key:'crate-count',title:{ru:'Количество ящиков',en:'Crate count'},kind:'number',
  validation:{min:0,max:4000},display:'badge',
};
const manifest={
  schemaVersion:1,key:pluginKey,version:'1.0.0',kind:'remote',baseUrl:'https://delivery.example.test',
  scopes:['read'],events:[],modules:[],name:'Сводка доставки',author:'Отдел снабжения',description:'',
  fieldTypes:[fieldType],queryFunctions:[{key:'route',arguments:['destination']}],
};
const fields=(id:string)=>'/projects/'+id+'/custom-fields';
const search=(q:string)=>'/query/search?'+new URLSearchParams({q});

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const account=await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Расчёт доставок'}),201);
  const token=await response<{id:string;secret:string}>(await f.request(f.admin,'/service-accounts/'+account.id+'/tokens','POST',
    {name:'Допуск к маршрутам',scopes:['read']}),201);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members','POST',{userId:account.id,role:'viewer'}),201);
  const installation=randomUUID();
  await f.db.pool.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id,project_ids)
    VALUES($1,$2,$3,true,$4,$5,ARRAY[$6::uuid])`,[installation,pluginKey,manifest,account.id,token.id,f.main.id]);
  const precomputation=(key:string,method='GET',body?:unknown)=>fetch(f.base+'/plugins/query-functions/'+key+'/precomputation',{
    method,headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},body:JSON.stringify(body),
  });
  return {...f,installation,token,precomputation,precompute:(key:string,body:unknown)=>precomputation(key,'PUT',body)};
}

test('precomputation parses JSON only after authentication and bounds the decoded app payload',async t=>{
  const f=await fixture(t);
  const path='/plugins/query-functions/route/precomputation';
  const put=(body:string|Uint8Array<ArrayBuffer>,headers:Record<string,string>={})=>fetch(f.base+path,{
    method:'PUT',headers:{'content-type':'application/json',...headers},body,
  });
  await rejected(await put('{'),403,'CSRF_REJECTED');
  await rejected(await put('{',{authorization:'Bearer invalid'}),401,'UNAUTHENTICATED');
  await rejected(await put('argument=route',{'content-type':'application/x-www-form-urlencoded',
    'content-encoding':'unknown'}),403,'CSRF_REJECTED');
  const authorized={authorization:'Bearer '+f.token.secret,'content-encoding':'gzip'};
  const input=JSON.stringify({arguments:['Груз из Перми'],issueIds:[]});
  await response(await put(Uint8Array.from(gzipSync(input)),authorized),204);
  await rejected(await put(Uint8Array.from(gzipSync(' '.repeat(pluginQueryBodyBytes)+input)),authorized),413,'PAYLOAD_TOO_LARGE');
});

test('precomputation quota treats hidden and unknown issue references identically',async t=>{
  const f=await fixture(t);
  const far=await f.project('FAR',f.outsider);
  const hidden=await response<Issue>(await f.request(f.outsider,'/projects/'+far.id+'/issues','POST',{title:'Закрытый маршрут'}),201);
  const seeded=await seedPerfIssues(f.db.pool,'LOAD',20000,{analyze:false});
  await f.db.pool.query(`UPDATE plugin_installations SET project_ids=array_append(project_ids,$2),
    manifest=jsonb_set(manifest,'{queryFunctions,0,precomputedOnly}','true') WHERE id=$1`,[f.installation,seeded.id]);
  await f.db.pool.query(`INSERT INTO plugin_query_precomputations
    (installation_id,manifest_version,function_key,argument_hash,arguments,issue_ids,expires_at)
    SELECT $1,'1.0.0','route',sha256(n::text::bytea),jsonb_build_array(n::text),a.ids,now()+interval '1 day'
    FROM generate_series(1,25) n CROSS JOIN
      (SELECT array_agg(id) AS ids FROM issues WHERE project_id=$2) a`,[f.installation,seeded.id]);
  const atCapacity=(id:string)=>f.precompute('route',{arguments:['У границы'],issueIds:[id]});
  const hiddenResult=await response(await atCapacity(hidden.id),413);
  assert.deepEqual(await response(await atCapacity(randomUUID()),413),hiddenResult);
});

test('app fields reuse issue validation, history and indexed sorting; a scoped type cannot escape its project',async t=>{
  const f=await fixture(t);
  const path=fields(f.main.id);
  const other=await f.project('CITY');
  const input={name:'Ящики в отправлении',kind:'number',pluginType:{pluginKey,key:fieldType.key}};
  await response(await f.request(f.admin,'/admin/plugins/preview','POST',{manifest}),201);
  await rejected(await f.request(f.admin,'/admin/plugins/preview','POST',{
    manifest:{...manifest,fieldTypes:[{...fieldType,validation:{min:5,max:3}}]},
  }),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,path+'/plugin-types'),403,'FORBIDDEN');
  const catalogue=await response<Page<typeof fieldType>>(await f.request(f.admin,path+'/plugin-types'),200);
  assert.deepEqual(catalogue.items,[{...fieldType,pluginKey}]);
  assert.deepEqual((await response<Page<unknown>>(await f.request(f.admin,fields(other.id)+'/plugin-types'),200)).items,[]);
  await rejected(await f.request(f.admin,fields(other.id),'POST',input),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,path,'POST',{...input,kind:'text'}),400,'INVALID_INPUT');
  const result=await response<{id:string;pluginType:unknown;pluginRevision:number}>(await f.request(f.admin,path,'POST',input),201);
  assert.deepEqual(result.pluginType,{...fieldType,pluginKey});
  assert.equal(result.pluginRevision,1);
  const changes=await Promise.all(['Включая возвраты','Без повреждённой тары'].map(description=>
    f.request(f.admin,path+'/'+result.id,'PATCH',{description,expectedRevision:result.pluginRevision})));
  assert.deepEqual(changes.map(item=>item.status).sort(),[200,409]);
  const issue=(value:number,title:string)=>f.request(f.member,f.list,'POST',{title,extensions:{customFields:{[result.id]:value}}});
  await rejected(await issue(4300,'Ящики из Твери'),400,'INVALID_INPUT');
  const first=await response<Issue>(await issue(130,'Ящики из Пскова'),201);
  const otherLot=await response<Issue>(await issue(57,'Ящики из Смоленска'),201);
  const field='cf['+result.id+']';
  const ordered=await response<Page<Issue>>(await f.request(f.viewer,search(field+' >= 0 AND NOT '+field+' = 998 ORDER BY '+field)),200);
  assert.deepEqual(ordered.items.map(({id})=>id),[otherLot.id,first.id]);
  const negative=search(field+' != 998 ORDER BY '+field)+'&limit=1';
  const start=await response<Page<Issue> & {count:number}>(await f.request(f.viewer,negative),200);
  assert.equal(start.count,2);
  assert.equal(start.items[0]?.id,otherLot.id);
  assert.ok(start.nextCursor);
  const next=await response<Page<Issue> & {count:number}>(await f.request(f.viewer,
    negative+'&cursor='+encodeURIComponent(start.nextCursor)),200);
  assert.equal(next.count,2);
  assert.deepEqual(next.items.map(({id})=>id),[first.id]);
  await f.db.pool.query('UPDATE plugin_installations SET enabled=false WHERE id=$1',[f.installation]);
  assert.deepEqual((await response<Issue>(await f.request(f.viewer,'/issues/'+first.key),200)).extensions?.customFields,{[result.id]:130});
  const after=await response<{items:unknown[]}>(await f.request(f.viewer,'/issues/'+first.key+'/history'),200);
  assert.ok(JSON.stringify(after.items).includes('130'));
});

test('sorted textarea exclusions page over exact long values and count only visible issues',async t=>{
  const f=await issueFixture(t);
  const {id:fieldId}=await response<{id:string}>(await f.request(f.admin,fields(f.main.id),'POST',{
    name:'Акт приёмки контейнера',kind:'textarea',renderer:'plain',
  }),201);
  const prefix='При получении сверили пломбы, осмотрели упаковку и проверили акт поставщика. '.repeat(11);
  async function create(title:string,suffix?:string) {
    return response<Issue>(await f.request(f.admin,f.list,'POST',{
      title,...(suffix===undefined?{}:{extensions:{customFields:{[fieldId]:prefix+suffix}}}),
    }),201);
  }
  const last=await create('Контейнер из Пскова','030');
  const tie1=await create('Первый контейнер из Твери','020');
  const tie2=await create('Второй контейнер из Твери','020');
  const returned=await create('Возврат поставщику','025');
  const missing=await create('Контейнер без акта');
  const hidden=await create('Закрытая поставка','010');
  const {id:levelId}=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Накладные для руководителей',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId}),204);
  await response(await f.request(f.viewer,'/issues/'+hidden.key),404);

  const field='cf['+fieldId+']';
  const q=`project = ${f.main.key} AND ${field} != ${JSON.stringify(prefix+'025')} ORDER BY ${field}`;
  const ascending=[...[tie1.id,tie2.id].sort(),last.id];
  for (const [direction,expected] of [['ASC',ascending],['DESC',[...ascending].reverse()]] as const) {
    let cursor:string|null=null;
    for (const [index,id] of expected.entries()) {
      const params=new URLSearchParams({q:q+' '+direction,limit:'1'});
      if (cursor) params.set('cursor',cursor);
      const path='/query/search?'+params;
      const page=await response<Page<Issue> & {count:number}>(await f.request(f.viewer,path),200);
      assert.equal(page.count,expected.length);
      assert.deepEqual(page.items.map(row=>row.id),[id]);
      assert.equal(Boolean(page.nextCursor),index+1<expected.length);
      cursor=page.nextCursor;
    }
  }
  const allowed=await response<Page<Issue> & {count:number}>(await f.request(f.admin,search(q)),200);
  assert.equal(allowed.count,4);
  assert.deepEqual(allowed.items.map(row=>row.id),[hidden.id,...ascending]);

  const wide=await create('Длинный акт приёмки',prefix.repeat(3)+'130');
  const {rows}=await f.db.pool.query<{id:string}>(`
    SELECT i.id FROM issues i JOIN customfield_values v ON v.issue_id=i.id
    WHERE i.project_id=$1 AND v.field_id=$2 AND i.id<>$3 ORDER BY v.text_value DESC,i.number::text`,
  [f.main.id,fieldId,hidden.id]);
  const descending=rows.map(({id})=>id);
  assert.equal(descending.length,5);
  assert.ok(descending.includes(wide.id));
  const withMissing=`(${field} != ${JSON.stringify(prefix+'025')} OR key = ${missing.key})`;
  const present=descending.filter(id=>id!==returned.id);
  for (const [predicate,nulls,expected] of [
    [`${field} IS NOT EMPTY`,'LAST',descending],
    [withMissing,'FIRST',[missing.id,...present]],
    [withMissing,'LAST',[...present,missing.id]],
  ] as const) {
    const sorting=`project = ${f.main.key} AND ${predicate} ORDER BY ${field} DESC NULLS ${nulls}, key`;
    let cursor:string|undefined;
    for (const [index,id] of expected.entries()) {
      const params=new URLSearchParams({q:sorting,limit:'1'});
      if (cursor) params.set('cursor',cursor);
      const page=await response<Page<Issue> & {count:number}>(await f.request(f.viewer,'/query/search?'+params),200);
      assert.equal(page.count,expected.length);
      assert.deepEqual(page.items.map(row=>row.id),[id],`NULLS ${nulls}, page ${index+1}`);
      assert.equal(Boolean(page.nextCursor),index+1<expected.length);
      cursor=page.nextCursor??undefined;
    }
  }
});

test('app function precomputations are argument-specific, scoped and rechecked after app disable',async t=>{
  const f=await fixture(t);
  const foreign=await f.project('FAR',f.outsider);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Фура в Санкт-Петербург'}),201);
  const distractor=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз в Москву'}),201);
  const far=await response<Issue>(await f.request(f.outsider,'/projects/'+foreign.id+'/issues','POST',{title:'Фура из закрытого проекта'}),201);
  const func='key IN '+pluginKey+'.route("Санкт-Петербург")';
  const input={arguments:['Санкт-Петербург'],issueIds:[issue.id]};
  await rejected(await f.request(f.admin,'/plugins/query-functions/route/precomputation','PUT',input),403,'FORBIDDEN');
  await rejected(await f.precompute('route',{...input,arguments:[]}),400,'INVALID_INPUT');
  await rejected(await f.precompute('bad.key',input),400,'INVALID_INPUT');
  await rejected(await f.precompute('route',{...input,issueIds:['мусор']}),400,'INVALID_INPUT');
  const missing=await response(await f.precompute('unknown',input),404);
  const hidden=await response(await f.precompute('route',{...input,issueIds:[far.id]}),404);
  assert.deepEqual(hidden,missing);
  await response(await f.precompute('route',input),204);
  await response(await f.precompute('route',{arguments:['Москва'],issueIds:[distractor.id]}),204);
  await rejected(await f.request(f.admin,'/plugins/query-functions/route/precomputation'),403,'FORBIDDEN');
  const readStored=async()=>response<Page<{arguments:string[];revision:string}>>(await f.precomputation('route'),200);
  const stored=await readStored();
  const initial=stored.items.find(entry=>entry.arguments[0]==='Москва');
  assert.ok(initial?.revision);
  assert.ok(!JSON.stringify(stored).includes(distractor.id));
  const changes=await Promise.all([[],[distractor.id]].map(issueIds=>f.precompute('route',{
    arguments:['Москва'],issueIds,expectedRevision:initial!.revision,
  })));
  assert.deepEqual(changes.map(item=>item.status).sort(),[204,409]);
  await rejected(await f.precomputation('route','DELETE',{arguments:['Москва'],expectedRevision:initial.revision}),409,'PLUGIN_QUERY_CHANGED');
  const current=(await readStored()).items.find(entry=>entry.arguments[0]==='Москва');
  assert.ok(current?.revision);
  await response(await f.precomputation('route','DELETE',{arguments:['Москва'],expectedRevision:current.revision}),204);
  assert.equal((await readStored()).items.length,1);
  await response(await f.precompute('route',{arguments:['Москва'],issueIds:[distractor.id]}),204);
  await rejected(await f.precomputation('route','DELETE',{arguments:['Москва'],expectedRevision:current.revision}),409,'PLUGIN_QUERY_CHANGED');
  const results=await response<Page<Issue>>(await f.request(f.viewer,search(func)),200);
  assert.deepEqual(results.items.map(({id})=>id),[issue.id]);
  const others=await response<Page<Issue>>(await f.request(f.admin,search(func.replace(' IN ',' NOT IN '))),200);
  assert.deepEqual(others.items.map(({id})=>id),[distractor.id]);
  const catalogue=await response<{visibleFunctionNames:{value:string}[]}>(await f.request(f.viewer,'/query/jql/autocompletedata'),200);
  assert.ok(catalogue.visibleFunctionNames.some(({value})=>value.startsWith(pluginKey+'.route(')));
  const completions=await response<{fields:{name:string;completionFunctions?:{template:string;operators:string[]}[]}[]}>(
    await f.request(f.viewer,'/query/suggestions'),200);
  assert.deepEqual(completions.fields.find(field=>field.name==='key')?.completionFunctions?.at(-1),
    {template:pluginKey+'.route("")',operators:['IN','NOT IN']});
  await response(await f.request(f.outsider,search(func)),400);
  await f.db.pool.query('UPDATE plugin_installations SET enabled=false WHERE id=$1',[f.installation]);
  await response(await f.request(f.viewer,search(func)),400);
  await response(await f.precompute('route',input),401);
});
