import assert from 'node:assert/strict';
import {test} from 'node:test';
import {response} from './issues-fixture';
import {until} from './fixtures/webhooks';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import type {SourceEnvironment} from '../src/modules/peer-sync/project-environment';

test('field identities, typed values, local edits and empty source values survive incremental passes',async t=>{
  let captionName='Размер',choiceReadable=true;
  const source=Object.assign(new PassSource(1),{
    capabilities:{changes:'cursor' as const,webhooks:false,writeBack:false,environment:['fields' as const]},
    environment:async():Promise<SourceEnvironment>=>({fields:[
      {id:'measure',name:'Размер',kind:'number',global:true},
      {id:'caption',name:captionName,kind:'text',global:false},
      {id:'approval',name:'Проверка',kind:'single',global:false,readable:choiceReadable},
    ]}),
    issue:(n:number)=>({...sourceIssue(n),environment:{fields:{measure:12.75,caption:'Малый',approval:{id:'3',name:'Готово'}}}}),
  });
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  const read=async()=> (await f.db.pool.query<{remote:string;value:unknown;field:string;number:number;options:{id:string;name:string}[]}>(
    `SELECT r.remote_id AS remote,v.value,v.number_value AS number,v.field_id AS field,d.options
    FROM peer_project_environment_refs r JOIN customfield_values v ON v.field_id=r.local_id
    JOIN customfield_definitions d ON d.id=r.local_id WHERE r.kind='field' ORDER BY r.remote_id`)).rows;
  const initial=await read();
  assert.equal(initial.length,3);
  assert.equal(new Set(initial.map(r=>r.field)).size,3);
  assert.equal(initial[0]!.options.find(o=>o.id===initial[0]!.value)?.name,'Готово');
  assert.equal(initial[1]!.value,'Малый');
  assert.equal(initial[2]!.number,12.75);
  await f.db.pool.query("UPDATE customfield_values SET value='100',number_value=100 WHERE field_id=$1",[initial[2]!.field]);
  captionName='Этикетка';
  source.changeItems=[{...sourceIssue(1),environment:{fields:{measure:44,caption:null,approval:{id:'3',name:'Проверено'}}}}];
  source.mode='offline';
  await f.wake();
  await until(async()=> (await f.passRow())?.last_problem==='retry'?true:undefined,'source retry');
  assert.equal((await read()).find(r=>r.remote==='caption')?.value,'Малый');
  source.mode='up';
  await f.wake();
  await until(async()=> (await read()).length===2?true:undefined,'remote clear was not imported');
  assert.equal((await read()).find(r=>r.remote==='measure')?.value,100);
  assert.equal((await f.db.pool.query('SELECT name FROM customfield_definitions WHERE id=$1',[initial[1]!.field])).rows[0].name,captionName);
  assert.equal((await read()).find(r=>r.remote==='approval')?.options[0]?.name,'Проверено');
  choiceReadable=false;
  await f.wake();
  await until(async()=> (await read()).length===1?true:undefined,'previously visible choice was not withdrawn');
  assert.equal((await read())[0]!.remote,'measure');
});

test('two projects from one tenant share the same global field while their project fields stay separate',async t=>{
  const source=Object.assign(new PassSource(0),{capabilities:{changes:'cursor' as const,webhooks:false,writeBack:false,environment:['fields' as const]},
    environment:async():Promise<SourceEnvironment>=>({fields:[{id:'mass',name:'Weight',global:true,kind:'number'},
      {id:'bins',name:'Bins',global:false,kind:'text'}]}),
    projects:async()=>({items:[{id:'417',key:'SHOP',name:'Shop'},{id:'419',key:'CARGO',name:'Cargo'}],next:null}),
  });
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  await response(await f.request(f.admin,f.path+'/start','POST',{remoteProject:'419',mapping:{statuses:{},types:{},priorities:{},people:{}}}),200);
  const read=()=>f.db.pool.query<{remote_id:string;entries:number;local:number}>(`SELECT remote_id,count(*)::int AS entries,
    count(DISTINCT local_id)::int AS local FROM peer_project_environment_refs WHERE kind='field' GROUP BY remote_id ORDER BY remote_id`);
  await until(async()=> (await read()).rows.every(r=>r.entries===2) && (await read()).rowCount===2?true:undefined,'second catalogue');
  assert.deepEqual((await read()).rows.map(r=>[r.remote_id,r.local]),[['bins',2],['mass',1]]);
});

test('preview offers a compatible mapping to an administrator without global field creation rights',async t=>{
  const source=Object.assign(new PassSource(0),{capabilities:{changes:'cursor' as const,webhooks:false,writeBack:false,environment:['fields' as const]},
    environment:async():Promise<SourceEnvironment>=>({fields:[{id:'mass',name:'Weight',global:true,kind:'number'}]})});
  const f=await passFixture(t,source);
  const local=await response<{id:string}>(await f.request(f.admin,'/custom-fields','POST',{name:'Measured mass',kind:'number'}),201);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  const preview=await response<{fields:{id:string;action:string;reason:string;compatible:string[]}[]}>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  assert.deepEqual(preview.fields.map(({id,action,reason,compatible})=>[id,action,reason,compatible.includes(local.id)]),[['mass','skip','permission',true]]);
  assert.equal((await f.db.pool.query("SELECT FROM customfield_definitions WHERE name='Weight'")).rowCount,0);
});

test('rejecting an incompatible mapping rolls back project and global definitions created earlier in that transaction',async t=>{
  const source=Object.assign(new PassSource(0),{capabilities:{changes:'cursor' as const,webhooks:false,writeBack:false,environment:['fields' as const]},
    environment:async():Promise<SourceEnvironment>=>({fields:[{id:'first',name:'First external field',global:true,kind:'number'},
      {id:'second',name:'Second external field',global:true,kind:'number'}]})});
  const f=await passFixture(t,source);
  const local=await response<{id:string}>(await f.request(f.admin,'/custom-fields','POST',{name:'Destination caption',kind:'text'}),201);
  await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,mapping:{types:{},statuses:{},priorities:{},people:{},fields:{second:local.id}}}),400);
  assert.equal((await f.db.pool.query("SELECT FROM projects WHERE key='SHOP'")).rowCount,0);
  assert.equal((await f.db.pool.query("SELECT FROM customfield_definitions WHERE name='First external field'")).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM peer_source_global_fields')).rowCount,0);
});

test('remapping to a project field and then skipping it preserves the former local edits',async t=>{
  let latest='Исходное';
  const source=Object.assign(new PassSource(1),{capabilities:{changes:'cursor' as const,webhooks:false,writeBack:false,environment:['fields' as const]},
    environment:async():Promise<SourceEnvironment>=>({fields:[{id:'caption',name:'Caption',kind:'text',global:false}]}),
    issue:(n:number)=>({...sourceIssue(n),environment:{fields:{caption:latest}}})});
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  const pass=(await f.status())!;
  const dest=await response<{id:string}>(await f.request(f.admin,'/projects/'+pass.projectId+'/custom-fields','POST',{name:'My caption',kind:'text'}),201);
  const old=(await f.db.pool.query("SELECT local_id FROM peer_project_environment_refs WHERE remote_id='caption' AND kind='field'")).rows[0].local_id as string;
  const read=async(id:string)=>(await f.db.pool.query<{value:string}>('SELECT value FROM customfield_values WHERE field_id=$1',[id])).rows[0]?.value;
  await f.db.pool.query('UPDATE customfield_values SET value=to_jsonb($2::text),text_value=$2 WHERE field_id=$1',[old,'Местное']);
  const remap=async(to:string)=>{
    const preview=await response<{mappingRevision:string;fields:{id:string;compatible:string[]}[]}>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
    assert.ok(preview.fields[0]?.compatible.includes(dest.id));
    const {rows:[current]}=await f.db.pool.query('SELECT mapping FROM peer_project_passes WHERE source_site_id=$1',[f.site.id]);
    await response(await f.request(f.admin,f.path+'/mapping','POST',{...f.selection,revision:preview.mappingRevision,mapping:{...current.mapping,fields:{caption:to}}}),200);
  };
  latest='Вторая версия';
  await remap(dest.id);
  await until(async()=> (await read(dest.id))===latest?true:undefined,'mapped value');
  assert.equal(await read(old),'Местное');
  latest='Третья версия';
  await remap('skip');
  await until(async()=> (await f.db.pool.query("SELECT FROM peer_project_environment_refs WHERE remote_id='caption' AND kind='field'")).rowCount===0?true:undefined,'link removal');
  assert.equal(await read(old),'Местное');
  assert.equal(await read(dest.id),'Вторая версия');
});

test('the transfer report counts an unrecognized plugin field once and preserves its display value',async t=>{
  const source=Object.assign(new PassSource(1),{environment:async()=>({fields:[
    {id:'indicator',name:'Dock indicator',global:false,kind:'unknown' as const}]}),
    issue:(n:number)=>({...sourceIssue(n),environment:{fields:{indicator:'Ready for loading'}}})});
  const f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  assert.deepEqual((await f.status())?.problems.filter(p=>p.reason==='unsupported-field'),[{reason:'unsupported-field',count:1}]);
  const {rows}=await f.db.pool.query(`SELECT text_value FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id
    WHERE d.name='Dock indicator'`);
  assert.deepEqual(rows,[{text_value:'Ready for loading'}]);
});
