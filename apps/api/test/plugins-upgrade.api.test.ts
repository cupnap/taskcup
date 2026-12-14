import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {seed} from '../src/seed';
import {configureSeedPasswords,createTestServer} from './harness';
import {response} from './issues-fixture';

async function snapshot(pool:Pool) {
  const issues=await pool.query(`SELECT p.key,p.name,i.id,i.title,i.type_id,i.status_id,i.priority_id,i.author_id
    FROM projects p LEFT JOIN issues i ON i.project_id=p.id ORDER BY p.key,i.id`);
  const plugins=await pool.query(`SELECT id,key,manifest,enabled,account_id,token_id,project_ids,storage_bytes
    FROM plugin_installations ORDER BY id`);
  const kv=await pool.query('SELECT installation_id,key,encoded_value,bytes FROM plugin_storage ORDER BY installation_id,key');
  return {issues:issues.rows,plugins:plugins.rows,kv:kv.rows};
}

test('preserves both seeded projects, issue status and legacy plugin installation storage during upgrade',async t=>{
  configureSeedPasswords(t);
  const credential='trk_'+randomBytes(32).toString('base64url');
  const oldValue={name:'Реестры площадок',settings:['Севилья',null,5]};
  let prior:Awaited<ReturnType<typeof snapshot>>;
  const server=await createTestServer(async ()=>{
    const legacy=new Pool({connectionString:process.env.DATABASE_URL});
    try {
      assert.equal((await legacy.query("SELECT to_regclass('plugin_objects') AS relation")).rows[0]?.relation,null);
      await seed(legacy);
      await legacy.query(`INSERT INTO issues (project_id,number,title,type_id,status_id,priority_id,author_id)
        SELECT p.id,1,'Проверить статус отгрузки',t.id,s.id,r.id,p.lead_id FROM projects p
        JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.category='in_progress'
        JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='OPS'`);
      const {rows:[account]}=await legacy.query<{id:string}>(`INSERT INTO users(name,email,service_account)
        VALUES('Реестры площадок','legacy-app@service.invalid',true) RETURNING id`);
      const {rows:[token]}=await legacy.query<{id:string}>(`INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
        VALUES($1,'Старый ключ',ARRAY['read'],clock_timestamp()+interval '1 day',$2) RETURNING id`,
      [account!.id,tokenHash(credential)]);
      const id=randomUUID();
      const manifest={schemaVersion:1,kind:'remote',key:'legacy-warehouses',name:'Реестры площадок',version:'1.5.1',
        author:'Складская служба',description:'Справочные данные двух площадок',scopes:['read'],events:[],modules:[],
        baseUrl:'https://warehouse.example.test'};
      await legacy.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id)
        VALUES($1,$2,$3,true,$4,$5)`,[id,manifest.key,manifest,account!.id,token!.id]);
      const {rows:[stored]}=await legacy.query<{bytes:number}>(`INSERT INTO plugin_storage(installation_id,key,encoded_value)
        VALUES($1,'primary', $2) RETURNING bytes`,[id,JSON.stringify(oldValue)]);
      await legacy.query('UPDATE plugin_installations SET storage_bytes=$2 WHERE id=$1',[id,stored!.bytes]);
      prior=await snapshot(legacy);
      assert.deepEqual(prior.issues.map(item=>item.key),['MOB','OPS']);
    } finally {
      await legacy.end();
    }
    return createApp();
  },undefined,'4100');
  t.after(server.close);
  assert.equal((await server.db.pool.query("SELECT to_regclass('plugin_objects')::text AS relation")).rows[0]?.relation,'plugin_objects');
  assert.deepEqual(await snapshot(server.db.pool),prior!);
  const read=await fetch(server.base+'/plugins/storage/primary',{headers:{authorization:'Bearer '+credential}});
  assert.deepEqual(await response(read,200),{value:oldValue});
});

test('upgrades prior plugin entity indexes without losing keys, values or revisions',async t=>{
  const credential='trk_'+randomBytes(32).toString('base64url');
  const appId=randomUUID();
  const revision=randomUUID();
  const value={route:'Севилья — Вена',weight:-3.5};
  const server=await createTestServer(async ()=>{
    const legacy=new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const {rows:[account]}=await legacy.query<{id:string}>(`INSERT INTO users(name,email,service_account)
        VALUES('Доставка','entity-upgrade@service.invalid',true) RETURNING id`);
      const {rows:[token]}=await legacy.query<{id:string}>(`INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
        VALUES($1,'Прежний ключ',ARRAY['read'],clock_timestamp()+interval '1 day',$2) RETURNING id`,
      [account!.id,tokenHash(credential)]);
      const manifest={schemaVersion:1,kind:'remote',key:'legacy-shipment-index',name:'Склады',version:'1.0.0',author:'Доставка',
        description:'',scopes:['read'],events:[],modules:[],baseUrl:'https://warehouse.example.test',entities:[{
          key:'shipment',attributes:{route:'string',weight:'float'},indexes:[{key:'by-route',fields:['route','weight']}],
        }]};
      await legacy.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id)
        VALUES($1,$2,$3,true,$4,$5)`,[appId,manifest.key,manifest,account!.id,token!.id]);
      await legacy.query(`INSERT INTO plugin_entities(installation_id,entity,key,encoded_value,revision)
        VALUES($1,'shipment','s-31',$2,$3)`,[appId,JSON.stringify(value),revision]);
      await legacy.query(`INSERT INTO plugin_entity_indexes(installation_id,entity,index_name,indexed_values,key)
        VALUES($1,'shipment','by-route',$2,'s-31')`,[appId,[value.route,String(value.weight)]]);
    } finally {await legacy.end();}
    return createApp();
  },undefined,'4131');
  t.after(server.close);
  const headers={authorization:'Bearer '+credential,'content-type':'application/json'};
  const result=await response<{items:unknown[],nextCursor:null}>(await fetch(server.base+'/plugins/entities/shipment/query',{
    method:'POST',headers,body:JSON.stringify({index:'by-route',matches:[value.route],where:{operator:'between',lower:-4,upper:0}}),
  }),200);
  assert.deepEqual(result,{items:[{key:'s-31',revision,value}],nextCursor:null});
});
