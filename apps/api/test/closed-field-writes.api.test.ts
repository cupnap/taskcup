import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {CustomFieldDefinition,Issue} from '@taskcup/shared';
import {storeProjectFieldChanges,withdrawProjectFields} from '../src/modules/customfields';
import {closedFieldsFixture} from './fixtures/closed-fields';
import {until} from './fixtures/webhooks';
import {issueToolClient} from './mcp-issues-client';
import {response} from './issues-fixture';

test('every way to write a hidden field answers as for a field that does not exist and leaves its value alone',async t=>{
  const f=await closedFieldsFixture(t),{issue,seal}=f,unknown=randomUUID();
  const rules=await Promise.all([seal.id,unknown].map(async id=>{
    const steps=[{kind:'edit',fields:{description:'Правило дошло'}}];
    const rule=await f.create<{id:string}>(f.mainPath+'/automation/rules',{name:'Пломба '+id,trigger:{kind:'manual'},notifyOnError:false,steps});
    await f.db.pool.query(`UPDATE automation_rules SET steps=jsonb_set(steps,'{0,fields}',$2) WHERE id=$1`,[rule.id,{['customFields.'+id]:'НОВАЯ'}]);
    return [id,rule.id] as const;
  }));
  const runs=new Map(rules),tool=await issueToolClient(f,f.admin,['read','write'],false);
  await f.hide(seal.id);
  const said=async(reply:Response)=>{const {error}=await reply.json() as {error?:{code:string;message:string}};return [reply.status,error?.code,error?.message];};
  const ways:Record<string,(id:string,value:unknown)=>Promise<unknown>>={
    edit:async(id,value)=>said(await f.request(f.member,'/issues/'+issue.key,'PATCH',{extensions:{customFields:{[id]:value}}})),
    create:async(id,value)=>said(await f.request(f.member,f.list,'POST',{title:'Второй контейнер',extensions:{customFields:{[id]:value}}})),
    'public API':async(id,value)=>{
      const reply=await f.request(f.member,'/../rest/api/3/issue/'+issue.key,'PUT',{fields:{['customfield_'+id]:value}});
      return [reply.status,(await reply.text()).replaceAll(id,'id')];
    },
    bulk:async(id,value)=>{
      const reply=await f.request(f.member,'/bulk/tasks','POST',{selection:{issues:[issue.id]},operation:{kind:'edit',fields:{extensions:{customFields:{[id]:value}}}},notify:true});
      const body=await reply.json() as {id?:string};
      if (!body.id) return [reply.status,body];
      return until(async()=>{
        const task=await response<{state:string;failed:number;items?:unknown}>(await f.request(f.member,'/bulk/tasks/'+body.id),200);
        return ['completed','failed'].includes(task.state) ? [task.state,task.failed] : undefined;
      },'the bulk task did not finish');
    },
    MCP:(id,value)=>tool('editIssue',{issueKey:issue.key,fields:{extensions:{customFields:{[id]:value}}}},false).then(error=>JSON.stringify(error).replaceAll(id,'id')),
    automation:async id=>{
      await response(await f.request(f.admin,'/issues/'+issue.key+'/automation/rules/'+runs.get(id)+'/run','POST',{}),202);
      return until(async()=>(await f.db.pool.query("SELECT status,code FROM automation_runs WHERE rule_id=$1 AND status NOT IN ('queued','running','pending')",[runs.get(id)])).rows[0],'the rule did not run');
    },
  };
  for (const [way,write] of Object.entries(ways)) for (const value of ['НОВАЯ',null]) {
    const hidden=await write(seal.id,value);
    assert.deepEqual(hidden,await write(unknown,value),way+' '+value);
    assert.equal(await f.stored(seal.id),'ПЛОМБА-7741',way+' '+value);
  }
  await f.hide(seal.id,null);
  await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{extensions:{customFields:{[seal.id]:null}}}),200);
  assert.equal(await f.stored(seal.id),undefined);
});

test('an issue that moves on takes its own values of hidden fields along, not those of the source',async t=>{
  const f=await closedFieldsFixture(t),depot=await f.project('DEPOT');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer') ON CONFLICT DO NOTHING",[depot.id,f.outsider.id]);
  const [origin,ward]=await Promise.all(['Код поставщика','Склад хранения'].map(name=>f.create<CustomFieldDefinition>('/custom-fields',{name,kind:'text'})));
  const {issue}=f,edit=(id:string,value:string)=>f.request(f.admin,'/issues/'+issue.key,'PATCH',{extensions:{customFields:{[id]:value}}}).then(reply=>response(reply,200));
  const bring=(field:CustomFieldDefinition,value:string)=>storeProjectFieldChanges(f.db.pool,[{issueId:issue.id,field,previous:null,value}]);
  await edit(origin!.id,'МЕСТНЫЙ-1');
  await bring(origin!,'ИСТОЧНИК-1');
  await edit(origin!.id,'МЕСТНЫЙ-2');
  await bring(origin!,'ИСТОЧНИК-2');
  await bring(ward!,'ИСТОЧНИК-3');
  await edit(ward!.id,'МЕСТНЫЙ-3');
  await f.db.transaction(tx=>withdrawProjectFields(tx,f.main.id,[origin!,ward!].map(({id})=>({id,hidden:true}))));
  const {types}=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,'/projects/'+depot.id+'/issue-options'),200);
  const moved=await response<Issue>(await f.request(f.admin,'/issues/'+issue.key+'/move','POST',{projectId:depot.id,typeId:types.find(type=>!type.subtask)!.id}),200);
  assert.deepEqual([await f.stored(origin!.id),await f.stored(ward!.id)],[undefined,'МЕСТНЫЙ-3']);
  const card=await (await f.request(f.outsider,'/issues/'+moved.key)).text(),history=await (await f.request(f.outsider,'/issues/'+moved.key+'/history')).text();
  assert.doesNotMatch(card+history,/ИСТОЧНИК/u);
  for (const value of ['МЕСТНЫЙ-1','МЕСТНЫЙ-2','МЕСТНЫЙ-3']) assert.ok(history.includes(value),value);
  assert.ok(card.includes('МЕСТНЫЙ-3'));
});

// An issue that leaves a project where a field is hidden for one where it is in sight takes along no doubt about its value.
test('an issue that moves where a field is in sight has the value it holds there, and stays unknown where the field is hidden too',async t=>{
  const f=await closedFieldsFixture(t),depot=await f.project('DEPOT');
  const [origin,ward]=await Promise.all(['Код поставщика','Склад хранения'].map(name=>f.create<CustomFieldDefinition>('/custom-fields',{name,kind:'text'})));
  const taken=await f.create<Issue>(f.list,{title:'Принять паллету',extensions:{customFields:{[origin!.id]:'ИСТОЧНИК-1'}}});
  await f.db.transaction(tx=>withdrawProjectFields(tx,f.main.id,[origin!,ward!].map(({id})=>({id,hidden:true}))));
  await f.db.transaction(tx=>withdrawProjectFields(tx,depot.id,[{id:ward!.id,hidden:true}]));
  await f.takeAway(origin!.id,taken.id);
  const arrived=await f.create<Issue>(f.list,{title:'Принять контейнер с юга'});
  const known=async(issue:Issue,project:string)=>Promise.all([origin!,ward!].map(async({id})=>
    (await f.db.pool.query<{known:boolean}>('SELECT customfield_value_known($1,$2,$3) AS known',[id,issue.id,project])).rows[0]!.known));
  assert.deepEqual([await known(taken,f.main.id),await known(arrived,f.main.id)],[[false,true],[false,false]]);
  const {types}=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,'/projects/'+depot.id+'/issue-options'),200);
  for (const {key} of [taken,arrived])
    await response(await f.request(f.admin,'/issues/'+key+'/move','POST',{projectId:depot.id,typeId:types.find(type=>!type.subtask)!.id}),200);
  assert.deepEqual([await known(taken,depot.id),await known(arrived,depot.id)],[[true,false],[true,false]]);
});

test('deleting a hidden field leaves neither its name nor its values in the history, and one deleted in sight leaves both',async t=>{
  const f=await closedFieldsFixture(t),{issue,seal,ramp}=f;
  await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{extensions:{customFields:{[seal.id]:'ПЛОМБА-8800'}}}),200);
  await f.hide(seal.id);
  const read=async()=>(await f.request(f.member,'/issues/'+issue.key+'/history')).text();
  assert.doesNotMatch(await read(),/пломб/iu);
  for (const id of [seal.id,ramp.id]) {
    assert.ok((await f.request(f.admin,f.mainPath+'/custom-fields/'+id+'?confirm=true','DELETE')).ok);
    await until(async()=>!(await f.db.pool.query('SELECT FROM customfield_definitions WHERE id=$1',[id])).rowCount||undefined,'the field was not deleted');
  }
  const history=await read();
  assert.doesNotMatch(history,/пломб/iu);
  assert.match(history,/Рампа/u);
  const {rows}=await f.db.pool.query<{text:string}>("SELECT old_value::text||new_value::text AS text FROM issue_history WHERE field=$1 ORDER BY created_at DESC,id DESC LIMIT 1",['customFields.'+seal.id]);
  assert.doesNotMatch(rows[0]!.text,/пломб/iu,'the record of the deletion holds neither');
  for (const path of ['/query/export?'+new URLSearchParams({q:'key = '+issue.key,format:'json',fields:'all'}),'/export/issues/'+issue.key+'?format=xml'])
    assert.doesNotMatch(await (await f.request(f.member,path)).text(),/ПЛОМБА|Номер пломбы/u,path);
});
