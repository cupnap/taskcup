import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {issueFixture,rejected,response} from './issues-fixture';

const path='/plugins/objects';
const bytes=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0,0xff]),Buffer.from('Транспортная накладная №642')]);
const digest=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
type ObjectInfo={key:string;sha256:string;size:number;revision:string};

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  async function plugin(key:string,storage=true) {
    const account=await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Хранилище '+key}),201);
    const token=await response<{secret:string;id:string}>(await f.request(f.admin,'/service-accounts/'+account.id+'/tokens','POST',
      {name:'Ключ '+key,scopes:['read']}),201);
    const id=randomUUID();
    const manifest={schemaVersion:1,key,name:key,version:'1.2.0',author:'Служба доставки',description:'',
      kind:'remote',baseUrl:'https://warehouse.example.test',modules:[],events:[],scopes:['read'],
      ...(storage && {objectStore:{key:'waybills',storageClass:'standard'}})};
    await f.db.pool.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id,project_ids)
      VALUES($1,$2,$3,true,$4,$5,ARRAY[$6::uuid])`,[id,key,manifest,account.id,token.id,f.main.id]);
    function request(route:string,method='GET',body?:BodyInit,options:Record<string,string>={}) {
      return fetch(f.base+route,{method,headers:{authorization:'Bearer '+token.secret,...options},body});
    }
    function upload(key:string,content=bytes,rule:Record<string,string>={'if-none-match':'*'}) {
      const body=new FormData();
      body.set('file',new Blob([new Uint8Array(content)],{type:'text/html'}),'накладная.html');
      return request(path+'/'+key,'PUT',body,rule);
    }
    return {id,key,request,upload,token};
  }
  return {...f,plugin};
}

test('plugin object storage preserves binary data, requires the declared capability and isolates installations',async t=>{
  const f=await fixture(t);
  const first=await f.plugin('waybills-north'), second=await f.plugin('waybills-south'), legacy=await f.plugin('legacy-waybills',false);
  const key='dispatch-642.bin';
  const item=path+'/'+key;
  await response(await f.request(f.admin,item),403);
  await response(await legacy.upload(key),404);
  await response(await first.upload('..invalid'),400);
  await rejected(await first.upload(key,bytes,{'if-none-match':'*','x-taskcup-sha256':'0'.repeat(64)}),400,'PLUGIN_OBJECT_CHECKSUM');
  await response(await first.upload(key,bytes,{}),400);
  const verified=await first.upload(key,bytes,{'if-none-match':'*','x-taskcup-sha256':digest(bytes)});
  const created=await response<ObjectInfo>(verified,200);
  assert.equal(verified.headers.get('etag'),'"'+created.revision+'"');
  assert.deepEqual({key:created.key,sha256:created.sha256,size:created.size},{key,sha256:digest(bytes),size:bytes.length});
  const download=await first.request(item);
  assert.equal(download.status,200);
  assert.equal(download.headers.get('content-type'),'application/octet-stream');
  assert.match(download.headers.get('content-disposition')??'',/^attachment;/);
  assert.equal(download.headers.get('x-content-type-options'),'nosniff');
  assert.equal(download.headers.get('cache-control'),'no-store');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),bytes);
  const isolated=await response(await second.request(item),404);
  const missing=await response(await second.request(path+'/unknown.bin'),404);
  assert.deepEqual(isolated,missing);
  const other='stock-001.bin';
  await response(await first.upload(other,Buffer.from('Принято 42 места')),200);
  const list=await response<{items:ObjectInfo[];nextCursor:string}>(await first.request(path+'?limit=1'),200);
  assert.deepEqual(list.items.map(object=>object.key),[key]);
  assert.ok(list.nextCursor);
  const next=await response<{items:ObjectInfo[]}>(await first.request(path+'?limit=1&cursor='+encodeURIComponent(list.nextCursor)),200);
  assert.deepEqual(next.items.map(object=>object.key),[other]);
  assert.ok(!(JSON.stringify(list).includes('Транспортная накладная')));
});

test('concurrent writes compare revisions and KV accounts for object bytes across retries, revocation and removal',async t=>{
  const f=await fixture(t);
  const plugin=await f.plugin('shipping-labels');
  const key='parcel-label.png';
  const route=path+'/'+key;
  const state=await response<ObjectInfo>(await plugin.upload(key),200);
  const writes=await Promise.all(['Окно доставки: 8:30','Окно доставки: 12:00'].map(text=>
    plugin.upload(key,Buffer.from(text),{'if-match':'"'+state.revision+'"'})));
  assert.deepEqual(writes.map(item=>item.status).sort(),[200,409]);
  const next=await response<ObjectInfo>(writes.find(item=>item.ok)!,200);
  await rejected(await plugin.request(route,'DELETE',undefined,{'if-match':'"'+state.revision+'"'}),409,'PLUGIN_OBJECT_CHANGED');
  await response(await plugin.request(route,'DELETE',undefined,{'if-match':'"'+next.revision+'"'}),204);
  const recreated=await response<ObjectInfo>(await plugin.upload(key,Buffer.alloc(1010000,0x41)),200);
  const writeLegacy=()=>plugin.request('/plugins/storage/receipt','PUT',JSON.stringify({value:'Ж'.repeat(30000)}),
    {'content-type':'application/json'});
  await rejected(await writeLegacy(),413,'PLUGIN_STORAGE_QUOTA');
  await rejected(await plugin.upload(key,bytes,{'if-match':'"'+state.revision+'"'}),409,'PLUGIN_OBJECT_CHANGED');
  await response(await plugin.upload('too-large',Buffer.alloc(1048577)),413);
  await response(await plugin.request(route,'DELETE',undefined,{'if-match':'"'+recreated.revision+'"'}),204);
  await response(await writeLegacy(),204);
  await response(await plugin.upload(key),200);
  await f.db.pool.query('UPDATE api_tokens SET revoked_at=clock_timestamp() WHERE id=$1',[plugin.token.id]);
  await response(await plugin.upload(key,bytes,{'if-match':'"'+recreated.revision+'"'}),401);
  await f.db.pool.query('DELETE FROM plugin_installations WHERE id=$1',[plugin.id]);
  assert.equal((await f.db.pool.query('SELECT FROM plugin_objects WHERE installation_id=$1',[plugin.id])).rowCount,0);
});
