import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {fieldIds,task} from './fixtures/project-source-clickup';
import {clickUpSetup,settled,transfer} from './fixtures/project-sync-clickup';
import {until} from './fixtures/webhooks';

const docs='https://developer.clickup.com/reference/getaccessiblecustomfields';
const code={id:'7d1e4b52-3c0f-4a86-9e57-2b6f8c9d0a13',name:'Warehouse code',type:'short_text',type_config:{}};
const seasons=Array.from({length:40},(_,index)=>({id:String(2000+index),name:'Season '+index}));

async function transferred(t:TestContext,state:Partial<Awaited<ReturnType<typeof clickUpSetup>>['remote']['state']>={}) {
  const setupResult=await clickUpSetup(t),{f,remote}=setupResult;
  Object.assign(remote.state,state);
  await transfer(setupResult);
  const {site_id:site}=await settled(setupResult);
  const stored=async(field:string,visible:boolean)=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v
    JOIN peer_project_environment_refs r ON r.local_id=v.field_id AND r.kind='field' JOIN customfield_definitions d ON d.id=v.field_id
    JOIN issues i ON i.id=v.issue_id WHERE r.site_id=$1 AND r.remote_id=$2 AND (NOT $3 OR customfield_visible(d,i.project_id,i.type_id))
    ORDER BY v.value::text`,[site,field,visible])).rows.map(row=>row.value);
  const values=(field:string)=>stored(field,false),shown=(field:string)=>stored(field,true);
  const absence=async(field:string)=>(await f.db.pool.query<{absence:string|null}>(
    "SELECT absence FROM peer_project_environment_refs WHERE site_id=$1 AND kind='field' AND remote_id=$2",[site,field])).rows[0]?.absence;
  const partial=async()=>(await f.db.pool.query<{partial:boolean}>("SELECT environment ? 'partial' AS partial FROM peer_project_passes WHERE site_id=$1",[site])).rows[0]!.partial;
  // Every reading of the list comes later than the time after which a field missing twice is closed.
  const listAgain=async()=>{
    await f.db.pool.query("UPDATE peer_project_environment_refs SET missing_since=missing_since-interval '1 hour' WHERE site_id=$1",[site]);
    const before=remote.state.requests.filter(path=>path.endsWith('/field')).length;
    // Without a changed task ClickUp is not asked for its lists.
    remote.state.updated=Date.now()-1000;
    await f.db.pool.query(`UPDATE peer_project_passes SET ready_at=clock_timestamp(),polling=polling||'{"due":true}' WHERE site_id=$1`,[site]);
    await until(()=>remote.state.requests.filter(path=>path.endsWith('/field')).length>before||undefined,'the list was not read again',20_000);
    await settled(setupResult);
  };
  return {f,state:remote.state,values,shown,absence,partial,listAgain};
}

test(docs+': a field only tasks name keeps its values however often the list is read without it',async t=>{
  const f=await transferred(t,{added:[task('86a1b2c3p',4000,{name:'Old stocktake',custom_fields:[{...code,value:'ARCHIVE-17'}]})]});
  assert.deepEqual(await f.values(code.id),['ARCHIVE-17']);
  for (let reading=0;reading<3;reading++) await f.listAgain();
  assert.deepEqual([await f.partial(),await f.absence(code.id),await f.values(code.id)],[false,null,['ARCHIVE-17']]);
});

test(docs+': a list read in part does not confirm that a field is closed, and a whole one does',async t=>{
  const f=await transferred(t),before=await f.values(fieldIds.points);
  assert.ok(before.length);
  f.state.closedFields.add(fieldIds.points);
  await f.listAgain();
  assert.equal(await f.absence(fieldIds.points),'missing');
  f.state.activeLists=seasons;
  for (let reading=0;reading<2;reading++) await f.listAgain();
  assert.deepEqual([await f.partial(),await f.absence(fieldIds.points),await f.values(fieldIds.points)],[true,'missing',before]);
  f.state.activeLists=[];
  await f.listAgain();
  assert.deepEqual([await f.partial(),await f.absence(fieldIds.points),await f.shown(fieldIds.points),await f.values(fieldIds.points)],[false,'hidden',[],before]);
});

test(docs+': a field that left the list while tasks still show it goes on taking their values',async t=>{
  const added=(value:string,updated?:object)=>[task('86a1b2c3p',4000,{name:'Old stocktake',custom_fields:[{...code,value}],...updated})];
  const f=await transferred(t,{archivedLists:[{id:'1502',name:'Winter'}],archivedFields:[code],added:added('ARCHIVE-17')});
  assert.deepEqual([await f.absence(code.id),await f.values(code.id)],[null,['ARCHIVE-17']]);
  f.state.archivedFields=[];
  f.state.added=added('ARCHIVE-18',{date_updated:String(Date.now()-500)});
  await f.listAgain();
  assert.deepEqual([await f.absence(code.id),await f.values(code.id)],['answered',['ARCHIVE-18']]);
  for (let reading=0;reading<3;reading++) await f.listAgain();
  assert.deepEqual([await f.absence(code.id),await f.values(code.id)],['answered',['ARCHIVE-18']]);
});
